import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { cardProgrammes, selectCardProgramme } from './card-programmes.js';
import type { FinanceConfig } from './finance.config.js';
import { FinanceService } from './finance.service.js';
import { FinanceCapabilities } from './finance-capabilities.service.js';
import { FinanceWorker } from './finance-worker.service.js';
import { fingerprint } from './finance.types.js';

const programmes = [
  {
    brand: 'Verve',
    issueFee: '2.50',
    fundingSourceId: 'verve-source',
    settlementId: 'verve-account',
  },
  {
    brand: 'MasterCard',
    issueFee: '5.00',
    fundingSourceId: 'mc-source',
    settlementId: 'mc-account',
  },
];
const config = {
  ngnIssueFee: '2.50',
  usdIssueFee: '5.00',
  ngnFundingSourceId: 'verve-source',
  ngnSettlementId: 'verve-account',
  usdFundingSourceId: 'mc-source',
  usdSettlementId: 'mc-account',
} as FinanceConfig;

describe('fixed card programmes', () => {
  it('offers only NGN Verve for new issuance', () => {
    expect(cardProgrammes(config, 'NGN')).toEqual([programmes[0]]);
    expect(cardProgrammes(config, 'USD')).toEqual([]);
    expect(selectCardProgramme(config, 'NGN').brand).toBe('Verve');
    expect(() => selectCardProgramme(config, 'USD')).toThrow('not available');
    expect(() => selectCardProgramme(config, 'USD', 'Visa')).toThrow('not available');
  });
  it('rejects unsupported brand/currency pairs without accepting stale configuration overrides', () => {
    const stale = { ...config, ngnBrand: 'Visa', ngnCardProgrammes: programmes };
    for (const [currency, brand] of [
      ['NGN', 'Visa'],
      ['NGN', 'MasterCard'],
      ['NGN', 'AfriGo'],
      ['USD', 'Verve'],
      ['USD', 'AfriGo'],
      ['EUR', 'Visa'],
    ])
      expect(() => selectCardProgramme(stale, currency, brand)).toThrow('not available');
    expect(cardProgrammes(config, 'EUR')).toEqual([]);
  });
  it('checks the selected fee and binds the brand into passcode proofs', () => {
    const service = new FinanceService(
      {} as never,
      {} as never,
      { assertCurrency: vi.fn() } as never,
      {} as never,
      { get: () => config } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const command = {
      kind: 'ISSUE' as const,
      currency: 'NGN' as const,
      brand: 'Verve' as const,
      amount: '0.00',
      fee: '2.50',
    };
    expect(() => service.validate(command)).not.toThrow();
    expect(() => service.validate({ ...command, fee: '5.00' })).toThrow('Fees changed');
    expect(() => service.validate({ ...command, brand: 'MasterCard' })).toThrow('not available');
    expect(() => service.validate({ ...command, kind: 'PAUSE', fee: '0.00' })).toThrow(
      'only be selected',
    );
    expect(fingerprint(command)).not.toBe(fingerprint({ ...command, brand: 'MasterCard' }));
  });
  it('publishes enabled choices without exposing settlement routing', () => {
    const c = {
      ...config,
      enabled: true,
      environment: 'sandbox',
      ngnEnabled: true,
      sudoBaseUrl: 'https://api.sandbox.sudo.cards',
      flutterwaveSecretKey: 'FLWSECK_TEST-fixture-X',
      flutterwavePreferredBank: '090567',
      sudoKey: 'key',
      sudoBusinessId: 'business',
      sudoWebhookToken: 'token',
      jobToken: 'jobs',
      feesVerified: true,
      treasuryVerified: true,
    };
    const capabilities = new FinanceCapabilities({ get: () => c } as never);
    expect(capabilities.view().currencies.NGN.programmes).toEqual([
      { brand: 'Verve', issueFee: '2.50' },
    ]);
    expect(capabilities.view().currencies.USD.enabled).toBe(false);
    expect(capabilities.view().currencies.USD.programmes).toEqual([]);
    c.ngnEnabled = false;
    expect(capabilities.view().currencies.NGN.programmes).toEqual([]);
  });
  it('uses accepted routing even after the configured programme changes', async () => {
    const sudo = {
      call: vi.fn(async (path: string) => {
        if (path === '/fundingsources/verve-source')
          return {
            type: 'gateway',
            status: 'active',
            jitGateway: {
              authorizeByDefault: false,
              url: 'https://bonde.test/api/finance/webhooks/sudo',
            },
          };
        throw new Error('simulated lost provider response');
      }),
    };
    const worker = new FinanceWorker(
      {
        financeCustomer: { findUniqueOrThrow: vi.fn(async () => ({ sudoId: 'customer' })) },
      } as never,
      {} as never,
      sudo as never,
      {} as never,
      {
        get: (key: string) =>
          key === 'publicUrl'
            ? 'https://bonde.test'
            : {
                ...config,
                ngnSettlementId: 'changed-account',
                ngnFundingSourceId: 'changed-source',
              },
      } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const issue = worker as unknown as { issue(op: unknown): Promise<void> };
    await expect(
      issue.issue({
        id: 'operation',
        fee: new Prisma.Decimal('2.50'),
        currency: 'NGN',
        userId: 'owner',
        request: { brand: 'Verve', issuanceProgramme: programmes[0] },
      }),
    ).rejects.toThrow();
    expect(sudo.call).toHaveBeenCalledWith(
      '/cards',
      'POST',
      expect.objectContaining({
        brand: 'Verve',
        fundingSourceId: 'verve-source',
        debitAccountId: 'verve-account',
        spendingControls: {
          allowedCategories: [],
          blockedCategories: [],
          spendingLimits: [],
          channels: { atm: false, pos: false, web: true, mobile: true },
        },
      }),
    );
  });
});
