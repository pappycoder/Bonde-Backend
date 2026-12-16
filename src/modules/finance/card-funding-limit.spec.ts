import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { FinanceService } from './finance.service.js';
import type { FinanceCommandDto } from './finance.dto.js';

const dec = (value: string) => new Prisma.Decimal(value);
const userId = '11111111-1111-4111-8111-111111111111';
function fixture(limit: string | null, balance = '40.00', held = '0.00') {
  const reachedCardChecks = new Error('passed funding ceiling');
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    financeOperation: { findUnique: vi.fn().mockResolvedValue(null) },
    financeProof: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    account: { findUnique: vi.fn().mockResolvedValue({ id: 'account', isActive: true }) },
    profile: {
      findUniqueOrThrow: vi
        .fn()
        .mockResolvedValue({ cardFundingLimit: limit === null ? null : dec(limit) }),
    },
    financeAccount: { findUnique: vi.fn().mockResolvedValue({ balance: dec(balance) }) },
    financeAuthorization: {
      findMany: vi
        .fn()
        .mockResolvedValue([{ amount: dec(held).add(5), settled: dec('3'), released: dec('2') }]),
    },
    card: { findFirst: vi.fn().mockRejectedValue(reachedCardChecks) },
    financeCustomer: { findUnique: vi.fn().mockRejectedValue(reachedCardChecks) },
  };
  const ledger = { post: vi.fn() };
  const service = new FinanceService(
    { $transaction: (fn: (client: typeof tx) => unknown) => fn(tx) } as never,
    ledger as never,
    { assertCurrency: vi.fn() } as never,
    {} as never,
    { get: () => ({ ngnIssueFee: '0.00' }) } as never,
    {} as never,
    { ensureDue: vi.fn() } as never,
    {} as never,
  );
  const command: FinanceCommandDto = {
    kind: 'ALLOCATE',
    currency: 'NGN',
    amount: '10.00',
    fee: '0.00',
    cardId: 'card',
  };
  return { service, command, tx, ledger, reachedCardChecks };
}

describe('general card balance limit', () => {
  it.each([
    ['50.00', '40.00', '10.00', '0.00', false],
    ['50.00', '40.00', '10.01', '0.00', true],
    ['50.00', '40.00', '10.00', '0.01', true],
    ['20.00', '40.00', '0.01', '0.00', true],
    ['60.00', '40.00', '20.00', '0.00', false],
    ['0.00', '0.00', '0.01', '0.00', true],
    [null, '40.00', '100.00', '0.00', false],
  ] as const)(
    'limit=%s balance=%s funding=%s held=%s rejects=%s',
    async (limit, balance, amount, held, rejected) => {
      const f = fixture(limit, balance, held);
      const result = f.service.execute(
        userId,
        { ...f.command, amount },
        'proof',
        'funding-limit-unit-key',
      );
      await expect(result).rejects.toThrow(
        rejected ? 'card balance limit' : f.reachedCardChecks.message,
      );
      expect(f.ledger.post).not.toHaveBeenCalled();
      expect(f.tx.profile.findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: userId } });
    },
  );
  it('enforces the limit on initial issuance funding before reserving money', async () => {
    const f = fixture('10.00');
    await expect(
      f.service.execute(
        userId,
        { ...f.command, kind: 'ISSUE', cardId: undefined, amount: '10.01' },
        'proof',
        'funding-limit-issue-unit',
      ),
    ).rejects.toThrow('card balance limit');
    expect(f.ledger.post).not.toHaveBeenCalled();
  });
  it.each(['-1', '1.001', 'NaN', '1000000000000'])(
    'rejects an invalid setting %s before proof',
    (value) => {
      const f = fixture(null);
      expect(() =>
        f.service.validate({
          kind: 'FUNDING_LIMIT',
          currency: 'NGN',
          amount: '0.00',
          fee: '0.00',
          fundingLimit: value,
        }),
      ).toThrow('Invalid amount');
    },
  );
  it('requires a general setting with an explicit value and no card target', () => {
    const f = fixture(null);
    const command: FinanceCommandDto = {
      kind: 'FUNDING_LIMIT',
      currency: 'NGN',
      amount: '0.00',
      fee: '0.00',
    };
    expect(() => f.service.validate(command)).toThrow('funding limit is required');
    expect(() => f.service.validate({ ...command, fundingLimit: '50.00', cardId: 'card' })).toThrow(
      'applies to all cards',
    );
    expect(() => f.service.validate({ ...command, fundingLimit: '0.00' })).not.toThrow();
  });
});
