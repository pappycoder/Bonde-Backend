import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { FinanceEvents, sudoTransactionAmount } from './finance-events.service.js';
import { FinanceWorker } from './finance-worker.service.js';
const decimal = (value: string) => new Prisma.Decimal(value);
describe('duplicate webhook insert races', () => {
  function setup(error: Error, winner: unknown) {
    const inbox = {
      upsert: vi.fn().mockRejectedValue(error),
      findUnique: vi.fn().mockResolvedValue(winner),
    };
    const post = vi.fn();
    const events = new FinanceEvents(
      { financeInbox: inbox } as never,
      { post } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    return { events, inbox, post };
  }
  const duplicate = () =>
    new Prisma.PrismaClientKnownRequestError('duplicate delivery', {
      code: 'P2002',
      clientVersion: 'test',
    });
  it('acknowledges the exact winning processed delivery without posting again', async () => {
    const { events, inbox, post } = setup(duplicate(), { id: 'winner', status: 'PROCESSED' });
    await expect(
      events.receive('flutterwave', 'charge.completed', '9001', {}, true),
    ).resolves.toEqual({ received: true });
    expect(inbox.findUnique).toHaveBeenCalledWith({
      where: {
        provider_reference: { provider: 'flutterwave', reference: 'charge.completed:9001::' },
      },
    });
    expect(post).not.toHaveBeenCalled();
  });
  it('does not acknowledge a duplicate-key error without a matching delivery', async () => {
    const error = duplicate();
    const { events } = setup(error, null);
    await expect(events.receive('flutterwave', 'charge.completed', '9001')).rejects.toBe(error);
  });
  it('does not hide a different database failure', async () => {
    const error = new Error('database unavailable');
    const { events, inbox } = setup(error, null);
    await expect(events.receive('flutterwave', 'charge.completed', '9001')).rejects.toBe(error);
    expect(inbox.findUnique).not.toHaveBeenCalled();
  });
});
describe('retired provider event fencing', () => {
  it('quarantines an unknown historical event without calling the issuer or posting money', async () => {
    const update = vi.fn(),
      post = vi.fn(),
      call = vi.fn();
    const events = new FinanceEvents(
      {
        financeInbox: {
          findMany: vi.fn(async () => [
            {
              id: 'inbox',
              provider: 'legacy',
              eventType: 'account.credit',
              payload: { id: 'old-transfer' },
            },
          ]),
          update,
        },
      } as never,
      { post } as never,
      {} as never,
      { call } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await events.run();
    expect(post).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledWith({
      where: { id: 'inbox' },
      data: { status: 'REVIEW', errorCode: 'RETIRED_PROVIDER_REQUIRES_RECONCILIATION' },
    });
  });
});
describe('confirmed payout fee accounting', () => {
  async function settle(actual: string) {
    const op = {
      id: 'op',
      userId: 'user',
      kind: 'WITHDRAW',
      currency: 'NGN',
      amount: decimal('100'),
      fee: decimal('10'),
      request: { accountNumber: '1234567890', bankCode: 'bank' },
    };
    const post = vi.fn();
    const tx = {
      $queryRaw: vi.fn(),
      $executeRaw: vi.fn(),
      notification: { create: vi.fn() },
      financeOperation: {
        findUniqueOrThrow: vi.fn(async () => ({ status: 'PENDING' })),
        update: vi.fn(),
      },
      financeInbox: { upsert: vi.fn() },
      transaction: { updateMany: vi.fn() },
    };
    const prisma = { $transaction: vi.fn(async (fn: (db: unknown) => unknown) => fn(tx)) };
    const worker = new FinanceWorker(
      prisma as never,
      { post } as never,
      {} as never,
      {} as never,
      { get: () => ({ treasuryAccountNumber: 'flutterwave:balance' }) } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await worker.settleWithdrawal(op as never, {
      paymentReference: 'op',
      amount: 100,
      debitAccountNumber: 'flutterwave:balance',
      creditAccountNumber: '1234567890',
      destinationInstitutionCode: 'bank',
      status: 'Completed',
      fees: actual,
    });
    return { post, tx };
  }
  it('returns a lower fee to the customer and balances all postings', async () => {
    const { post } = await settle('5');
    const lines = post.mock.calls[0][3] as Array<{ key: string; amount: Prisma.Decimal }>;
    expect(lines.reduce((sum, line) => sum.add(line.amount), decimal('0')).isZero()).toBe(true);
    expect(lines.find((line) => line.key === 'wallet:user:NGN')?.amount.toFixed(2)).toBe('5.00');
  });
  it('records an excess provider fee as a business exception without an unapproved customer debit', async () => {
    const { post, tx } = await settle('15');
    const lines = post.mock.calls[0][3] as Array<{ key: string; amount: Prisma.Decimal }>;
    expect(lines.reduce((sum, line) => sum.add(line.amount), decimal('0')).isZero()).toBe(true);
    expect(lines.some((line) => line.key === 'wallet:user:NGN' && line.amount.lt(0))).toBe(false);
    expect(tx.financeInbox.upsert).toHaveBeenCalled();
  });
});

describe('Sudo signed transaction totals', () => {
  it.each([
    ['transaction.created', 'capture', -1005.38, -5, -0.38],
    ['transaction.refund', 'refund', 1005.38, 5, 0.38],
  ])(
    'books the verified %s total once including its fee components',
    (event, type, amount, fee, vat) => {
      expect(sudoTransactionAmount({ type, amount, fee, vat }, event).toFixed(2)).toBe('1005.38');
    },
  );
  it.each([
    ['transaction.created', 'capture', 100],
    ['transaction.refund', 'refund', -100],
    ['transaction.created', 'refund', -100],
    ['transaction.refund', 'capture', 100],
    ['transaction.created', 'capture', 'NaN'],
    ['transaction.created', 'capture', '-1.001'],
  ])('rejects inconsistent or invalid provider accounting: %s %s %s', (event, type, amount) => {
    expect(() => sudoTransactionAmount({ type, amount }, event)).toThrow();
  });
});

describe('Sudo provider readback contracts', () => {
  it.each([
    [
      'transaction.created',
      '/cards/transactions/provider-id',
      { card: 'unknown', currency: 'NGN' },
    ],
    [
      'authorization.declined',
      '/cards/authorizations/provider-id',
      { status: 'closed', approved: false },
    ],
  ])('verifies %s using the documented card resource route', async (eventType, route, data) => {
    const update = vi.fn();
    const call = vi.fn(async () => ({ _id: 'provider-id', ...data }));
    const events = new FinanceEvents(
      {
        financeInbox: {
          findMany: vi.fn(async () => [
            { id: 'inbox', provider: 'sudo', eventType, payload: { id: 'provider-id' } },
          ]),
          update,
        },
        card: { findFirst: vi.fn(async () => null) },
        financeAuthorization: { findUnique: vi.fn(async () => null) },
      } as never,
      {} as never,
      {} as never,
      { call } as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await events.run();
    expect(call).toHaveBeenCalledWith(route);
    if (eventType === 'authorization.declined') {
      expect(update).toHaveBeenCalledWith({
        where: { id: 'inbox' },
        data: { status: 'PROCESSED' },
      });
    }
  });
});
