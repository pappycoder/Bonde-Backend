import {
  BadRequestException,
  ConflictException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac } from 'node:crypto';
import type { AppConfig } from '../../config/configuration.js';
import { PrismaService } from '../../prisma/prisma.service.js';
import { FinanceCapabilities } from './finance-capabilities.service.js';
import { FlutterwaveBanking } from './flutterwave-banking.service.js';
import { SudoClient, object, string, ProviderError } from './providers.js';
import type { FinanceIdentityDto } from './finance.dto.js';

@Injectable()
export class FinanceIdentityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly flutterwave: FlutterwaveBanking,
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
    if (!p.emailVerified || !p.phone || !/^\+[1-9]\d{7,14}$/.test(p.phone))
      throw new BadRequestException(
        'Verify your email and add your international phone number first',
      );
    return p;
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
    const flutterwaveVerified =
      customer.bankingProvider === 'flutterwave' &&
      !!this.flutterwave &&
      kyc?.provider === 'flutterwave' &&
      kyc.status === 'VERIFIED' &&
      dto.identityType === 'BVN' &&
      kyc.bvnHash === this.digest('BVN', dto.identityNumber) &&
      object(kyc.providerRef).bankIdentityId === customer.identityRef &&
      customer.identityHash === this.flutterwave.proof(dto, profile);
    if (!customer.bankAccountId || customer.bankStatus !== 'READY' || !flutterwaveVerified)
      throw new BadRequestException(
        'Complete bank identity verification with these same legal details before card setup',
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
