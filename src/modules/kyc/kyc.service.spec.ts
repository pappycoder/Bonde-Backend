import { describe, expect, it } from 'vitest';
import { KycService } from './kyc.service.js';
describe('Flutterwave identity status', () => {
  const setup = (bankStatus: string, provider = 'flutterwave') =>
    new KycService({
      financeCustomer: {
        findUnique: async () => ({
          bankStatus,
          bankingProvider: 'flutterwave',
          identityRef: 'current-challenge',
        }),
      },
      kycVerification: {
        findUnique: async () => ({
          provider,
          status: 'VERIFIED',
          providerRef: { bankIdentityId: 'current-challenge' },
          bvnHash: 'current-identity',
          bvnVerifiedAt: new Date(),
          ninHash: 'old-other-identity',
          ninVerifiedAt: new Date(),
        }),
      },
    } as never);
  it('does not import legacy verification as current banking verification', async () => {
    expect(await setup('PENDING', 'historical-provider').status('owner')).toMatchObject({
      identityVerified: false,
      bvnVerified: false,
      ninVerified: false,
    });
  });
  it('exposes the provider-confirmed banking identity without leaking its digest', async () => {
    const status = await setup('READY').status('owner');
    expect(status).toMatchObject({
      status: 'VERIFIED',
      identityVerified: true,
      bvnVerified: true,
      ninVerified: false,
    });
    expect(status).not.toHaveProperty('bvnHash');
  });
});
