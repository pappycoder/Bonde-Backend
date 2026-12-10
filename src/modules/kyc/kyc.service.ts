import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service.js';

/** Banking identity status is owned by the verified Flutterwave onboarding flow. */
@Injectable()
export class KycService {
  constructor(private readonly prisma: PrismaService) {}
  async status(userId: string) {
    const [customer, verification] = await Promise.all([
      this.prisma.financeCustomer.findUnique({ where: { userId } }),
      this.prisma.kycVerification.findUnique({ where: { userId } }),
    ]);
    const ref = verification?.providerRef as { bankIdentityId?: unknown } | null;
    const verified =
      customer?.bankingProvider === 'flutterwave' &&
      customer.bankStatus === 'READY' &&
      verification?.provider === 'flutterwave' &&
      verification.status === 'VERIFIED' &&
      ref?.bankIdentityId === customer.identityRef;
    return {
      status: verified ? 'VERIFIED' : 'PENDING',
      identityVerified: verified,
      bvnVerified: verified && !!verification.bvnHash && !!verification.bvnVerifiedAt,
      ninVerified: false,
      bvnVerifiedAt: verified ? (verification?.bvnVerifiedAt ?? null) : null,
      ninVerifiedAt: null,
    };
  }
}
