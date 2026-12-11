import {
  BadRequestException,
  ConflictException,
  Injectable,
  Optional,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/configuration.js';
import { StorageService } from '../../common/storage/storage.service.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { AiCreditsService, CreditsRequiredException } from '../billing/ai-credits.service.js';
import { QueueJobs } from '../../common/jobs/queue-jobs.service.js';
import { AiUsageService } from '../ai-monitoring/ai-usage.service.js';

const formats: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'application/pdf': 'pdf',
  'audio/mp4': 'm4a',
};
export const chatFileView = { id: true, name: true, contentType: true, size: true } as const;
export function validFileHeader(type: string, bytes: Buffer) {
  if (type === 'application/pdf') return bytes.subarray(0, 5).toString() === '%PDF-';
  if (type === 'image/jpeg') return bytes.subarray(0, 3).equals(Buffer.from([255, 216, 255]));
  if (type === 'image/png')
    return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (type === 'image/webp')
    return (
      bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP'
    );
  return type === 'audio/mp4' && bytes.subarray(4, 8).toString() === 'ftyp';
}
@Injectable()
export class ChatMedia {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly credits: AiCreditsService,
    @Optional() private readonly jobs?: QueueJobs,
    @Optional() private readonly meter?: AiUsageService,
  ) {}
  private async chat(userId: string, chatId: string) {
    if (!(await this.prisma.chat.findFirst({ where: { id: chatId, userId } })))
      throw new NotFoundException('Chat not found');
  }
  private async file(userId: string, chatId: string, id: string) {
    const file = await this.prisma.chatFile.findFirst({ where: { id, chatId, chat: { userId } } });
    if (!file) throw new NotFoundException('File not found');
    return file;
  }
  async upload(
    userId: string,
    chatId: string,
    input: { name: string; size: number; contentType: string },
  ) {
    await this.chat(userId, chatId);
    const ext = formats[input.contentType];
    const limit = input.contentType === 'audio/mp4' ? 1024 * 1024 : 5 * 1024 * 1024;
    if (!ext || !Number.isInteger(input.size) || input.size < 1 || input.size > limit)
      throw new BadRequestException(
        'Choose an image or PDF up to 5 MB, or a voice recording up to 1 MB.',
      );
    const id = randomUUID(),
      path = `u-${userId}/chat-${chatId}/${id}.${ext}`;
    const signed = await this.storage.signUploadUrl('bonde-chat-files', path, {
      contentType: input.contentType,
      size: input.size,
    });
    await this.prisma.$transaction(async (tx) => {
      await this.credits.lock(tx, userId);
      if ((await tx.chatFile.count({ where: { chat: { userId }, messageId: null } })) >= 6)
        throw new ConflictException('Send or remove your existing draft files first.');
      await tx.chatFile.create({
        data: {
          id,
          chatId,
          path,
          name: input.name.replace(/[\x00-\x1f/\\]/g, '_').slice(0, 128),
          size: input.size,
          contentType: input.contentType,
        },
      });
      if (this.jobs?.enabled) await this.jobs.schedule('chat', new Date(Date.now() + 24 * 3600000));
    });
    return { id, ...signed };
  }
  async complete(userId: string, chatId: string, id: string) {
    const file = await this.file(userId, chatId, id);
    if (!file.ready) {
      const bytes = await this.storage.readBounded('bonde-chat-files', file.path, file.size);
      if (bytes.length !== file.size || !validFileHeader(file.contentType, bytes))
        throw new BadRequestException(
          'The uploaded file does not match its declared format or size.',
        );
      await this.prisma.chatFile.update({ where: { id }, data: { ready: true } });
    }
    return { id, name: file.name, contentType: file.contentType, size: file.size };
  }
  async download(userId: string, chatId: string, id: string) {
    const file = await this.file(userId, chatId, id);
    if (!file.ready) throw new ConflictException('Upload is not complete');
    return this.storage.signDownloadUrl('bonde-chat-files', file.path);
  }
  async remove(userId: string, chatId: string, id: string) {
    return this.prisma.$transaction(
      async (tx) => {
        await this.credits.lock(tx, userId);
        const file = await tx.chatFile.findFirst({ where: { id, chatId, chat: { userId } } });
        if (!file) throw new NotFoundException('File not found');
        if (file.messageId)
          throw new ConflictException('Sent attachments remain part of the conversation.');
        await this.removeObject(file.path);
        await tx.chatFile.delete({ where: { id } });
        return { removed: true };
      },
      { timeout: 20000 },
    );
  }
  async transcribe(userId: string, chatId: string, id: string) {
    const file = await this.file(userId, chatId, id);
    const c = this.config.get('shopping', { infer: true });
    if (!c.aiEnabled || !c.openaiKey)
      throw new ServiceUnavailableException('Voice transcription is not configured.');
    if (!file.ready || file.contentType !== 'audio/mp4')
      throw new BadRequestException('Complete a voice upload first');
    if (file.transcript !== null) return { text: file.transcript };
    await this.prisma.$transaction(async (tx) => {
      await this.credits.lock(tx, userId);
      await this.credits.initialize(tx, userId);
      if (!(await this.credits.project(tx, userId)).canChat) throw new CreditsRequiredException();
    });
    const started = new Date();
    const claim = await this.prisma.chatFile.updateMany({
      where: {
        id,
        transcript: null,
        OR: [
          { transcriptionStartedAt: null },
          { transcriptionStartedAt: { lt: new Date(Date.now() - 60000) } },
        ],
      },
      data: { transcriptionStartedAt: started },
    });
    if (!claim.count)
      throw new ConflictException('This voice recording is already being transcribed.');
    try {
      const bytes = await this.storage.readBounded('bonde-chat-files', file.path, 1024 * 1024);
      const body = new FormData();
      body.append('file', new Blob([new Uint8Array(bytes)], { type: 'audio/mp4' }), 'voice.m4a');
      body.append('model', c.transcriptionModel);
      let text: string;
      try {
        const request: RequestInit = {
          method: 'POST',
          headers: { Authorization: `Bearer ${c.openaiKey}` },
          body,
          signal: AbortSignal.timeout(30_000),
        };
        const endpoint = 'https://api.openai.com/v1/audio/transcriptions';
        const response = this.meter
          ? await this.meter.fetch(
              'OPENAI',
              { userId, chatId, model: c.transcriptionModel },
              endpoint,
              request,
            )
          : await fetch(endpoint, request);
        const result = (await response.json()) as { text?: unknown };
        if (!response.ok || typeof result.text !== 'string' || result.text.length > 4000)
          throw new Error('Invalid transcript');
        text = result.text.trim();
      } catch {
        throw new ServiceUnavailableException(
          'Voice transcription failed. You can retry or type your message.',
        );
      }
      await this.prisma.chatFile.updateMany({
        where: { id, transcriptionStartedAt: started },
        data: { transcript: text },
      });
      return { text };
    } finally {
      await this.prisma.chatFile.updateMany({
        where: { id, transcriptionStartedAt: started },
        data: { transcriptionStartedAt: null },
      });
    }
  }
  private async removeObject(path: string) {
    try {
      await this.storage.remove('bonde-chat-files', path);
    } catch (error) {
      if (!(error instanceof NotFoundException)) throw error;
    }
  }
  async cleanup() {
    const abandoned = await this.prisma.chatFile.findMany({
      where: { messageId: null, createdAt: { lte: new Date(Date.now() - 24 * 3600000) } },
      take: 50,
    });
    for (const file of abandoned) {
      await this.prisma.$transaction(
        async (tx) => {
          const chat = await tx.chat.findUnique({ where: { id: file.chatId } });
          if (!chat) return;
          await this.credits.lock(tx, chat.userId);
          const current = await tx.chatFile.findFirst({ where: { id: file.id, messageId: null } });
          if (!current) return;
          await this.removeObject(current.path);
          await tx.chatFile.delete({ where: { id: current.id } });
        },
        { timeout: 20000 },
      );
    }
  }
  async removeChat(userId: string, chatId: string) {
    return this.prisma.$transaction(
      async (tx) => {
        await this.credits.lock(tx, userId);
        if (!(await tx.chat.findFirst({ where: { id: chatId, userId } })))
          throw new NotFoundException('Chat not found');
        // A deleted conversation cannot complete its assistant reply. Release
        // its pending credits under the same owner lock used by completion.
        const turns = await tx.aiChatTurn.findMany({
          where: { userId, chatId, status: { in: ['RESERVED', 'RUNNING'] } },
        });
        for (const turn of turns) {
          if (turn.grantId)
            await this.credits.finish(
              tx,
              userId,
              turn.grantId,
              `${turn.id}:${turn.attempt}`,
              false,
            );
          await tx.aiChatTurn.update({
            where: { id: turn.id },
            data: { status: 'FAILED', failureCode: 'CHAT_DELETED', leaseUntil: null },
          });
        }
        const files = await tx.chatFile.findMany({ where: { chatId } });
        for (let i = 0; i < files.length; i += 4)
          await Promise.all(files.slice(i, i + 4).map((file) => this.removeObject(file.path)));
        await tx.chat.delete({ where: { id: chatId } });
        return { deleted: true as const, id: chatId };
      },
      { timeout: 240000 },
    );
  }
  async modelFiles(userId: string, chatId: string, messageIds: string[]) {
    const files = await this.prisma.chatFile.findMany({
      where: {
        chatId,
        messageId: { in: messageIds },
        ready: true,
        chat: { userId },
        contentType: { not: 'audio/mp4' },
      },
      take: 3,
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(
      files.map(async (file) => ({
        messageId: file.messageId!,
        contentType: file.contentType,
        url: (await this.storage.signDownloadUrl('bonde-chat-files', file.path)).signedUrl,
      })),
    );
  }
}
