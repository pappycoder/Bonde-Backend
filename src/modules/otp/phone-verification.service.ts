import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { OtpChannel } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service.js';
import type { AuthPrincipal } from '../auth/principal/auth-principal.js';
import {
  FlutterwaveOtpClient,
  PHONE_OTP_LENGTH,
  PHONE_OTP_TTL_MS,
} from './flutterwave-otp.client.js';
import { OtpSendError } from './otp-sender.interface.js';

export function normalizeVerificationPhone(value: string): string {
  let phone = value.trim().replace(/[\s()-]/g, '');
  if (/^0[789][01]\d{8}$/.test(phone)) phone = '+234' + phone.slice(1);
  else if (/^234[789][01]\d{8}$/.test(phone)) phone = '+' + phone;
  if (!/^\+[1-9]\d{6,14}$/.test(phone))
    throw new BadRequestException('Enter a valid international phone number');
  return phone;
}

/** Provider-issued phone challenges. Email codes remain local hashed codes. */
@Injectable()
export class PhoneVerificationService {
  private readonly logger = new Logger(PhoneVerificationService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly flutterwave: FlutterwaveOtpClient,
  ) {}

  async send(principal: AuthPrincipal, target: string): Promise<void> {
    const phone = normalizeVerificationPhone(target);
    const profile = await this.prisma.profile.findUniqueOrThrow({
      where: { id: principal.userId },
      select: { email: true, fullName: true },
    });
    const id = randomUUID();
    const expiresAt = new Date(Date.now() + PHONE_OTP_TTL_MS);
    // Reserve a generation before contacting the provider. A failed or superseded
    // send cannot leave an earlier code usable, including concurrent resends.
    await this.prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe(
        'SELECT id FROM profiles WHERE id = $1::uuid FOR UPDATE',
        principal.userId,
      );
      await tx.otpCode.updateMany({
        where: { userId: principal.userId, channel: OtpChannel.PHONE, used: false },
        data: { used: true },
      });
      await tx.otpCode.create({
        data: {
          id,
          userId: principal.userId,
          channel: OtpChannel.PHONE,
          code: null,
          target: phone,
          expiresAt,
        },
      });
    });
    try {
      const challenge = await this.flutterwave.create({
        name: profile.fullName?.trim() || 'Bonde user',
        email: profile.email,
        phone,
      });
      const bound = await this.prisma.otpCode.updateMany({
        where: { id, userId: principal.userId, used: false, expiresAt: { gt: new Date() } },
        data: {
          providerReference: challenge.reference,
          expiresAt: new Date(Math.min(expiresAt.getTime(), challenge.expiresAt.getTime())),
        },
      });
      if (bound.count !== 1)
        throw new ConflictException(
          'A newer verification code was requested. Use the latest code.',
        );
    } catch (error) {
      await this.prisma.otpCode.updateMany({
        where: { id, userId: principal.userId },
        data: { used: true },
      });
      if (error instanceof OtpSendError) {
        this.logger.warn(error.message);
        throw new ServiceUnavailableException('Unable to send verification code');
      }
      throw error;
    }
  }

  async verify(principal: AuthPrincipal, target: string, code: string): Promise<void> {
    const phone = normalizeVerificationPhone(target);
    if (!new RegExp('^[0-9]{' + PHONE_OTP_LENGTH + '}$').test(code))
      throw new BadRequestException('Enter the six-digit verification code');
    const challenge = await this.prisma.otpCode.findFirst({
      where: {
        userId: principal.userId,
        channel: OtpChannel.PHONE,
        target: phone,
        providerReference: { not: null },
        used: false,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!challenge?.providerReference)
      throw new BadRequestException('Invalid or expired verification code. Request a new code.');
    const attempted = await this.prisma.otpCode.updateMany({
      where: {
        id: challenge.id,
        userId: principal.userId,
        used: false,
        attempts: { lt: 5 },
        expiresAt: { gt: new Date() },
      },
      data: { attempts: { increment: 1 } },
    });
    if (attempted.count !== 1)
      throw new BadRequestException(
        'Verification code expired or attempt limit reached. Request a new code.',
      );
    let accepted: boolean;
    try {
      accepted = await this.flutterwave.validate(challenge.providerReference, code);
    } catch (error) {
      if (error instanceof OtpSendError)
        throw new ServiceUnavailableException(
          'Phone verification is temporarily unavailable. Please retry.',
        );
      throw error;
    }
    if (!accepted) throw new BadRequestException('Invalid verification code');
    await this.prisma.$transaction(async (tx) => {
      const consumed = await tx.otpCode.updateMany({
        where: {
          id: challenge.id,
          userId: principal.userId,
          target: phone,
          used: false,
          expiresAt: { gt: new Date() },
        },
        data: { used: true },
      });
      if (consumed.count !== 1)
        throw new BadRequestException('Verification code expired or was already used.');
      const marked = await tx.profile.updateMany({
        where: { id: principal.userId, phone },
        data: { phoneVerified: true },
      });
      if (marked.count !== 1)
        throw new BadRequestException('Your phone number changed. Request a new code.');
    });
  }
}
