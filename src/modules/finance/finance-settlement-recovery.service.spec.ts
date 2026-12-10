import { describe, expect, it, vi } from 'vitest';
import { FinanceSettlementRecovery } from './finance-settlement-recovery.service.js';

function fixture(rows: unknown = []) {
  const auth = {
    id: 'auth',
    currency: 'NGN',
    settlementCheckedAt: null,
    settlementPage: 0,
    createdAt: new Date('2026-12-01T10:00:00Z'),
    card: { externalReferenceId: 'card' },
  };
  const updateMany = vi.fn(async () => ({ count: 1 }));
  const findMany = vi.fn(async (_query: unknown) => [auth]);
  const call = vi.fn(async (_path: string) => rows);
  const receive = vi.fn();
  const service = new FinanceSettlementRecovery(
    { financeAuthorization: { findMany, updateMany } } as never,
    { call } as never,
    { receive } as never,
    { get: () => ({ sudoBusinessId: 'business' }) } as never,
  );
  return { service, auth, updateMany, findMany, call, receive };
}
const capture = {
  _id: 'capture',
  card: 'card',
  authorization: 'auth',
  business: 'business',
  currency: 'NGN',
  type: 'capture',
};

describe('missing Sudo settlement discovery', () => {
  it('routes matching captures and refunds through the durable verified event path', async () => {
    const f = fixture([
      capture,
      { ...capture, _id: 'refund', type: 'refund', card: { _id: 'card' } },
    ]);
    await f.service.run();
    expect(f.receive).toHaveBeenCalledWith('sudo', 'transaction.created', 'capture', {
      deliveryId: 'settlement-recovery-v1',
    });
    expect(f.receive).toHaveBeenCalledWith('sudo', 'transaction.refund', 'refund', {
      deliveryId: 'settlement-recovery-v1',
    });
    expect(f.call).toHaveBeenCalledWith(
      '/cards/card/transactions?page=0&limit=100&fromDate=2026-11-30',
    );
    expect(f.findMany.mock.calls[0][0]).toMatchObject({
      where: { status: 'HELD', card: { issuer: 'sudo' } },
      take: 3,
    });
  });
  it.each([
    { card: 'other' },
    { authorization: 'other' },
    { business: 'other' },
    { currency: 'USD' },
    { type: 'fee' },
    { _id: null },
  ])('ignores a mismatched provider discovery record: %j', async (change) => {
    const f = fixture([{ ...capture, ...change }]);
    await f.service.run();
    expect(f.receive).not.toHaveBeenCalled();
  });
  it('persists pagination so an older capture is not starved by a busy card', async () => {
    const f = fixture(Array(100).fill({ ...capture, authorization: 'other' }));
    f.auth.settlementPage = 7;
    await f.service.run();
    expect(f.call.mock.calls[0][0]).toContain('page=7');
    expect(f.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { settlementPage: 8 } }),
    );
  });
  it('does not scan a concurrently claimed authorization', async () => {
    const f = fixture([capture]);
    f.updateMany.mockResolvedValue({ count: 0 });
    await f.service.run();
    expect(f.call).not.toHaveBeenCalled();
  });
  it('keeps its cursor and hold on provider failure', async () => {
    const f = fixture();
    f.call.mockRejectedValue(new Error('timeout'));
    await f.service.run();
    expect(f.updateMany).toHaveBeenCalledTimes(1);
    expect(f.receive).not.toHaveBeenCalled();
  });
});
