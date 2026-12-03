import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID } from 'node:crypto';
import type { AppConfig } from '../../config/configuration.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { FinanceCapabilities } from './finance-capabilities.service.js';
import { SafeHavenClient, SudoClient, object, string, ProviderError } from './providers.js';
import type {
  FinanceBankCompleteDto,
  FinanceBankIdentityDto,
  FinanceIdentityDto,
} from './finance.dto.js';

@Injectable()
export class FinanceIdentityService {
  private readonly logger = new Logger(FinanceIdentityService.name);
  constructor(
    private readonly prisma: PrismaService,
    private readonly safe: SafeHavenClient,
    private readonly sudo: SudoClient,
    private readonly capabilities: FinanceCapabilities,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}
  private digest(type: string, number: string) {
    return createHmac('sha256', this.config.get('kyc').hashSecret)
      .update(`${type}:${number}`)
      .digest('hex');
  }
  private async profile(userId: string) {
    this.capabilities.assertCurrency('NGN');
    const p = await this.prisma.profile.findUniqueOrThrow({ where: { id: userId } });
    if (!p.emailVerified) throw new BadRequestException('Verify your email first');
    if (!p.phone || !/^\+[1-9]\d{7,14}$/.test(p.phone))
      throw new BadRequestException(
        'Add your phone number in international format before banking verification',
      );
    return p;
  }
  async initiate(userId: string, dto: FinanceBankIdentityDto) {
    const profile = await this.profile(userId);
    const existing = await this.prisma.financeCustomer.upsert({
      where: { userId },
      create: { userId },
      update: {},
    });
    if (existing?.bankStatus === 'READY' || existing?.bankStatus === 'PROCESSING')
      throw new ConflictException('Bank setup is already complete or processing');
    let identityId: string;
    try {
      const data = object(
        await this.safe.call('/identity/v2', 'POST', {
          type: dto.identityType,
          number: dto.identityNumber,
          debitAccountNumber: this.config.get('finance').treasuryAccountNumber,
          async: false,
        }),
      );
      identityId = string(data._id);
    } catch (error) {
      if (!(error instanceof ProviderError)) throw error;
      // Never log the identity number, OTP, provider payload or credentials.
      this.logger.warn({ operation: 'bank-identity-initiate', providerStatus: error.status });
      if ([400, 422].includes(error.status)) {
        throw new BadRequestException(
          'Safe Haven could not start identity verification. Check your BVN or NIN details and try again. If they are correct, contact support.',
        );
      }
      if (error.status === 402) {
        throw new ServiceUnavailableException(
          'Banking verification is temporarily unavailable. Please contact support to check the verification account funding.',
        );
      }
      if ([401, 403].includes(error.status)) {
        throw new ServiceUnavailableException(
          'Banking verification is temporarily unavailable. Please contact support to check provider access.',
        );
      }
      throw new ServiceUnavailableException(
        'Safe Haven verification is temporarily unavailable. Please try again later.',
      );
    }
    const saved = await this.prisma.financeCustomer.updateMany({
      where: { userId, bankStatus: 'PENDING', identityRef: existing.identityRef },
      data: { identityRef: identityId, identityHash: this.bankChallenge(dto, profile) },
    });
    if (!saved.count)
      throw new ConflictException('Bank verification changed. Refresh before retrying.');
    return { identityId };
  }
  private bankChallenge(
    dto: FinanceBankIdentityDto,
    profile: { email: string; phone: string | null },
  ) {
    return this.digest(
      'bank-v2',
      JSON.stringify([dto.identityType, dto.identityNumber, profile.email, profile.phone]),
    );
  }
  private identityProof(
    kyc: {
      provider: string;
      status: string;
      bvnHash: string | null;
      ninHash: string | null;
      providerRef: unknown;
    } | null,
    identityId: string | null,
    dto: FinanceBankIdentityDto,
  ) {
    const ref = kyc?.providerRef as { bankIdentityId?: unknown; bankIdentityType?: unknown } | null;
    const verifiedType =
      ref?.bankIdentityType ??
      (kyc?.bvnHash && !kyc.ninHash ? 'BVN' : kyc?.ninHash && !kyc.bvnHash ? 'NIN' : null);
    return (
      !!kyc &&
      kyc.provider === 'safe-haven' &&
      kyc.status === 'VERIFIED' &&
      ref?.bankIdentityId === identityId &&
      verifiedType === dto.identityType &&
      (dto.identityType === 'BVN' ? kyc.bvnHash : kyc.ninHash) ===
        this.digest(dto.identityType, dto.identityNumber)
    );
  }
  async completeBank(userId: string, dto: FinanceBankCompleteDto) {
    const profile = await this.profile(userId);
    const customer = await this.prisma.financeCustomer.findUnique({ where: { userId } });
    if (customer?.bankAccountId && customer.bankStatus === 'READY') return { completed: true };
    if (
      !customer ||
      customer.identityRef !== dto.identityId ||
      customer.identityHash !== this.bankChallenge(dto, profile)
    )
      throw new BadRequestException(
        'Restart identity verification with your current contact details',
      );
    const claim = await this.prisma.financeCustomer.updateMany({
      where: {
        userId,
        bankStatus: 'PENDING',
        identityRef: dto.identityId,
        identityHash: customer.identityHash,
      },
      data: { bankStatus: 'PROCESSING' },
    });
    if (!claim.count)
      throw new ConflictException(
        'Bank setup is already processing; refresh its status before retrying',
      );
    let provisioning = false;
    try {
      const previous = await this.prisma.kycVerification.findUnique({ where: { userId } });
      if (!this.identityProof(previous, dto.identityId, dto)) {
        // Only the authenticated provider may accept the OTP. Never mark the
        // profile phone verified: this challenge proves the bank identity.
        await this.safe.call('/identity/v2/validate', 'POST', {
          identityId: dto.identityId,
          type: dto.identityType,
          otp: dto.otp,
        });
      }
      await this.prisma.$transaction(async (tx) => {
        const current = await tx.profile.findUniqueOrThrow({ where: { id: userId } });
        if (!current.emailVerified || this.bankChallenge(dto, current) !== customer.identityHash)
          throw new BadRequestException(
            'Your contact details changed. Restart identity verification.',
          );
        const identity =
          dto.identityType === 'BVN'
            ? {
                bvnHash: this.digest(dto.identityType, dto.identityNumber),
                bvnVerifiedAt: new Date(),
              }
            : {
                ninHash: this.digest(dto.identityType, dto.identityNumber),
                ninVerifiedAt: new Date(),
              };
        // Save validation before provisioning, so an uncertain creation can be
        // reconciled by externalReference without repeating its POST or OTP.
        await tx.kycVerification.upsert({
          where: { userId },
          create: {
            id: randomUUID(),
            userId,
            provider: 'safe-haven',
            status: 'VERIFIED',
            ...identity,
            providerRef: { bankIdentityId: dto.identityId, bankIdentityType: dto.identityType },
          },
          update: {
            provider: 'safe-haven',
            status: 'VERIFIED',
            ...identity,
            providerRef: { bankIdentityId: dto.identityId, bankIdentityType: dto.identityType },
          },
        });
      });
      provisioning = true;
      const bank = object(
        await this.safe.call('/accounts/v2/subaccount', 'POST', {
          phoneNumber: profile.phone,
          emailAddress: profile.email,
          externalReference: `bonde:${userId}`,
          identityType: dto.identityType,
          identityNumber: dto.identityNumber,
          identityId: dto.identityId,
          autoSweep: false,
        }),
      );
      const bankId = string(bank._id),
        accountNumber = string(bank.accountNumber),
        accountName = string(bank.accountName);
      if (
        !/^\d{10}$/.test(accountNumber) ||
        (bank.externalReference !== undefined && bank.externalReference !== `bonde:${userId}`)
      )
        throw new ProviderError(false, 502);
      await this.prisma.financeCustomer.update({
        where: { userId },
        data: {
          bankAccountId: bankId,
          bankAccountNumber: accountNumber,
          bankAccountName: accountName,
          bankCode: this.config.get('finance').safeHavenBankCode,
          bankStatus: 'READY',
          status: customer.sudoId ? 'READY' : 'PENDING',
        },
      });
      return { completed: true };
    } catch (error) {
      if (!provisioning || (error instanceof ProviderError && error.definitive))
        await this.prisma.financeCustomer.update({
          where: { userId },
          data: { bankStatus: 'PENDING' },
        });
      if (error instanceof BadRequestException) throw error;
      if (!provisioning && error instanceof ProviderError && error.definitive)
        throw new BadRequestException(
          'Safe Haven could not validate that code. Check the code or restart verification.',
        );
      throw new ServiceUnavailableException(
        provisioning
          ? 'Bank setup could not be confirmed. Refresh its status before retrying.'
          : 'Safe Haven verification is temporarily unavailable. Try again.',
      );
    }
  }
  async cardholder(userId: string, dto: FinanceIdentityDto) {
    const profile = await this.profile(userId);
    const customer = await this.prisma.financeCustomer.upsert({
      where: { userId },
      create: { userId },
      update: {},
    });
    if (customer.sudoId) return { completed: true };
    const kyc = await this.prisma.kycVerification.findUnique({ where: { userId } });
    if (
      !customer.bankAccountId ||
      customer.bankStatus !== 'READY' ||
      !this.identityProof(kyc, customer.identityRef, dto) ||
      (!profile.phoneVerified && customer.identityHash !== this.bankChallenge(dto, profile))
    )
      throw new BadRequestException(
        'Complete Safe Haven bank identity verification with these details before card setup',
      );
    if (
      !dto.firstName.trim() ||
      !dto.lastName.trim() ||
      !Number.isFinite(Date.parse(dto.dob)) ||
      new Date(dto.dob) >= new Date()
    )
      throw new BadRequestException('Valid legal identity details are required');
    const claim = await this.prisma.financeCustomer.updateMany({
      where: { userId, sudoStatus: 'PENDING' },
      data: { sudoStatus: 'PROCESSING' },
    });
    if (!claim.count)
      throw new ConflictException(
        'Cardholder setup is already processing; support can reconcile an uncertain result',
      );
    try {
      const result = object(
        await this.sudo.call('/customers', 'POST', {
          type: 'individual',
          name: `${dto.firstName} ${dto.lastName}`,
          phoneNumber: profile.phone,
          emailAddress: profile.email,
          status: 'active',
          billingAddress: {
            line1: dto.line1,
            city: dto.city,
            state: dto.state,
            postalCode: dto.postalCode,
            country: 'NG',
          },
          individual: {
            firstName: dto.firstName,
            lastName: dto.lastName,
            dob: dto.dob,
            identity: { type: dto.identityType, number: dto.identityNumber },
          },
          metadata: { bondeUserId: userId },
        }),
      );
      await this.prisma.financeCustomer.update({
        where: { userId },
        data: {
          sudoId: string(result._id),
          sudoStatus: 'READY',
          status: customer.bankAccountId ? 'READY' : 'PENDING',
        },
      });
      return { completed: true };
    } catch (error) {
      if (error instanceof ProviderError && error.definitive)
        await this.prisma.financeCustomer.update({
          where: { userId },
          data: { sudoStatus: 'PENDING' },
        });
      throw new ServiceUnavailableException(
        'Cardholder setup could not be confirmed. Refresh before retrying.',
      );
    }
  }
}
