import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { IsIn, IsInt, IsString, MaxLength, Min, MinLength } from 'class-validator';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../auth/decorators/current-user.decorator.js';
import type { AuthPrincipal } from '../auth/principal/auth-principal.js';
import { StrictThrottle } from '../../common/throttling/strict-throttle.decorator.js';
import { ChatMedia } from './chat-media.service.js';
class UploadChatFileDto {
  @IsString() @MinLength(1) @MaxLength(128) name!: string;
  @IsInt() @Min(1) size!: number;
  @IsIn(['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'audio/mp4'])
  contentType!: string;
}
@Controller('chats/:chatId/files')
@ApiBearerAuth()
@ApiTags('chats')
export class ChatMediaController {
  constructor(private readonly media: ChatMedia) {}
  @Post('upload-url')
  @StrictThrottle()
  upload(
    @CurrentUser() u: AuthPrincipal,
    @Param('chatId', ParseUUIDPipe) chat: string,
    @Body() body: UploadChatFileDto,
  ) {
    return this.media.upload(u.userId, chat, body);
  }
  @Post(':id/complete')
  @StrictThrottle()
  complete(
    @CurrentUser() u: AuthPrincipal,
    @Param('chatId', ParseUUIDPipe) chat: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.media.complete(u.userId, chat, id);
  }
  @Get(':id/download-url')
  download(
    @CurrentUser() u: AuthPrincipal,
    @Param('chatId', ParseUUIDPipe) chat: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.media.download(u.userId, chat, id);
  }
  @Post(':id/transcribe')
  @StrictThrottle()
  transcribe(
    @CurrentUser() u: AuthPrincipal,
    @Param('chatId', ParseUUIDPipe) chat: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.media.transcribe(u.userId, chat, id);
  }
  @Delete(':id')
  @StrictThrottle()
  remove(
    @CurrentUser() u: AuthPrincipal,
    @Param('chatId', ParseUUIDPipe) chat: string,
    @Param('id', ParseUUIDPipe) id: string,
  ) {
    return this.media.remove(u.userId, chat, id);
  }
}
