import { describe, expect, it, vi } from 'vitest';
import { FlutterwaveBanking } from './flutterwave-banking.service.js';
const userId = '11111111-1111-4111-8111-111111111111';
const topupId = '22222222-2222-4222-8222-222222222222';
function fixture(
  reference: string,
  overrides = {},
  environment = 'production',
  identityRef: string | null = null,
) {
  let credited = false;
  const post = vi.fn(async () => {
    credited = true;
  });
  const tx = {
    $queryRaw: vi.fn(),
    financeJournal: { findUnique: vi.fn(async () => (credited ? {} : null)) },
    account: { findUniqueOrThrow: vi.fn(async () => ({ id: 'account' })) },
    wallet: { findFirstOrThrow: vi.fn(async () => ({ id: 'wallet' })) },
    transaction: { create: vi.fn(), findFirst: vi.fn(async () => null) },
    notification: { create: vi.fn() },
    financeInbox: { upsert: vi.fn() },
  };
  const db = {
    financeJournal: tx.financeJournal,
    financeCustomer: {
      findUnique: vi.fn(async () => ({
        userId,
        bankingProvider: 'flutterwave',
        bankStatus: 'READY',
        identityRef,
      })),
    },
    profile: { findUniqueOrThrow: vi.fn(async () => ({ email: 'owner@example.test' })) },
    $transaction: async (run: (value: typeof tx) => unknown) => run(tx),
  };
  const client = {
    domain: 'test',
    call: vi.fn(async () => ({
      id: 123,
      tx_ref: reference,
      currency: 'NGN',
      status: 'successful',
      payment_type: 'bank_transfer',
      amount: 25000,
      app_fee: 500,
      amount_settled: 24462.5,
      merchant_fee: 0,
      flw_ref: 'provider-reference',
      customer: { email: 'owner@example.test' },
      ...overrides,
    })),
  };
  const service = new FlutterwaveBanking(
    db as never,
    client as never,
    { get: () => ({ flutterwaveDepositFeeBearer: 'business', environment }) } as never,
    { post } as never,
    {} as never,
  );
  return { service, post, db };
}
describe('Flutterwave wallet deposit references', () => {
  it.each([`bonde-wallet-${userId}`, `bonde-wallet-${userId}-${topupId}`])(
    'credits verified static or unique top-up once: %s',
    async (reference) => {
      const f = fixture(reference);
      await f.service.deposit('123');
      await f.service.deposit('123');
      expect(f.post).toHaveBeenCalledTimes(1);
      expect(f.db.financeCustomer.findUnique).toHaveBeenCalledWith({ where: { userId } });
      const lines = f.post.mock.calls[0] as unknown as [
        unknown,
        string,
        string,
        Array<{ amount: { toFixed: (n: number) => string }; kind: string }>,
      ];
      expect(lines[3].find((x) => x.kind === 'WALLET')?.amount.toFixed(2)).toBe('23982.84');
    },
  );
  it('accepts mock customer aliases only for explicit sandbox fixtures', async () => {
    const overrides = { customer: { email: 'ravesb_123abc_merchant@example.test' } };
    const ref = `bonde-wallet-${userId}-${topupId}`;
    const sandbox = fixture(ref, overrides, 'sandbox', 'sandbox-fixture-v1:attempt');
    await sandbox.service.deposit('123');
    expect(sandbox.post).toHaveBeenCalledTimes(1);
    for (const f of [
      fixture(ref, overrides, 'production', 'sandbox-fixture-v1:attempt'),
      fixture(ref, overrides, 'sandbox'),
    ]) {
      await expect(f.service.deposit('123')).rejects.toThrow();
      expect(f.post).not.toHaveBeenCalled();
    }
  });
  it.each([
    [`bonde-billing-${userId}`, {}],
    [`bonde-wallet-${userId}-invalid`, {}],
    [`bonde-wallet-${userId}-${topupId}`, { customer: { email: 'other@example.test' } }],
    [`bonde-wallet-${userId}-${topupId}`, { status: 'failed' }],
    [`bonde-wallet-${userId}-${topupId}`, { payment_type: 'card' }],
  ])('rejects unverified, foreign or malformed deposits', async (reference, overrides) => {
    const f = fixture(reference as string, overrides);
    await expect(f.service.deposit('123')).rejects.toThrow();
    expect(f.post).not.toHaveBeenCalled();
  });
});
