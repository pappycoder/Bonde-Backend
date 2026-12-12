import { Prisma } from '@prisma/client';
import { calculateKpis, type Fact } from './kpi-math.js';
import { reportingPeriod } from './reporting-period.js';
import { coversRange } from './kpi.service.js';
const start = new Date('2026-12-01T23:00:00Z'),
  end = new Date('2026-12-08T23:00:00Z'),
  before = new Date('2026-11-01T00:00:00Z');
const at = '2026-12-03T12:00:00Z';
function fact(
  entity: string,
  sourceId: string,
  userId = 'u1',
  data: Record<string, unknown> = {},
  occurredAt = before,
): Fact {
  return { entity, sourceId, userId, occurredAt, data };
}
const profile = (id = 'u1', extra = {}) =>
  fact('PROFILE', id, id, { createdAt: '2026-10-01T00:00:00Z', registered: true, ...extra });
const tx = (id: string, status = 'SUCCESS', extra = {}) =>
  fact(
    'TRANSACTION',
    id,
    'u1',
    {
      status,
      type: 'PAYMENT',
      live: true,
      currency: 'NGN',
      amount: '20000',
      createdAt: at,
      statusChangedAt: at,
      ...extra,
    },
    new Date(at),
  );
const paid = (id: string, user = 'u1', extra = {}) =>
  fact('BILLING', id, user, {
    kind: 'PREMIUM',
    status: 'SUCCESS',
    paidAt: '2026-11-15T12:00:00Z',
    periodEnd: '2026-12-15T12:00:00Z',
    amount: '6000',
    productId: 'premium-monthly',
    currency: 'NGN',
    ...extra,
  });
const report = (facts: Fact[]) => calculateKpis(facts, start, end, before);
describe('KPI definitions', () => {
  it('uses calendar Lagos boundaries and inclusive custom days', () => {
    const now = new Date('2027-01-01T00:30:00Z');
    expect(reportingPeriod({ preset: 'today' }, now).from.toISOString()).toBe(
      '2026-12-31T23:00:00.000Z',
    );
    expect(reportingPeriod({ preset: 'month' }, now).from.toISOString()).toBe(
      '2026-12-31T23:00:00.000Z',
    );
    expect(
      reportingPeriod(
        { preset: 'custom', from: '2026-12-01', to: '2026-12-02' },
        now,
      ).to.toISOString(),
    ).toBe('2026-12-02T23:00:00.000Z');
    expect(() =>
      reportingPeriod({ preset: 'custom', from: '2026-02-30', to: '2026-03-02' }, now),
    ).toThrow();
    expect(() =>
      reportingPeriod({ preset: 'custom', from: '2026-12-03', to: '2026-12-01' }, now),
    ).toThrow();
  });
  it('counts distinct users, one task despite retries, and finalized credits less refunds', () => {
    const r = report([
      profile(),
      fact('TURN', 'task', 'u1', { createdAt: at, status: 'RUNNING' }, new Date(at)),
      fact('TURN', 'task', 'u1', { createdAt: at, status: 'SUCCEEDED' }, new Date('2026-12-04Z')),
      fact('CREDIT', 'a', 'u1', { createdAt: at, kind: 'CONSUME', units: 3 }),
      fact('CREDIT', 'b', 'u1', { createdAt: at, kind: 'RELEASE', units: 1 }),
      fact('CREDIT', 'c', 'u1', { createdAt: at, kind: 'REFUND', units: 1 }),
    ]);
    expect(r.metrics.activeUsers.value).toBe(1);
    expect(r.metrics.aiTasks.value).toBe(1);
    expect(r.metrics.creditsConsumed.value).toBe(2);
  });
  it('excludes internal accounts and does not equate account status with activity', () => {
    const r = report([
      profile(),
      profile('test', { isTestAccount: true }),
      fact('TURN', 't', 'test', { createdAt: at }),
    ]);
    expect(r.metrics.totalUsers.value).toBe(1);
    expect(r.metrics.activeUsers.value).toBe(0);
    expect(r.metrics.aiTasks.value).toBe(0);
  });
  it('normalizes annual prices, deduplicates subscribers and excludes manual grants', () => {
    const r = report([
      profile(),
      profile('u2'),
      profile('manual'),
      paid('a'),
      paid('old', 'u1', { periodEnd: '2026-11-20Z' }),
      paid('b', 'u2', { productId: 'premium-annual', amount: '72000', periodEnd: '2027-11-15Z' }),
    ]);
    expect(r.metrics.premiumSubscribers.value).toBe(2);
    expect(r.metrics.mrr.value).toBe('12000.00');
  });
  it('uses opening cohorts and counts a coverage gap even if the subscriber returns', () => {
    const r = report([
      profile(),
      profile('free'),
      paid('a', 'u1', { periodEnd: '2026-12-04T00:00:00Z' }),
      paid('b', 'u1', { paidAt: '2026-12-06T00:00:00Z' }),
      paid('c', 'free', { paidAt: at }),
    ]);
    expect(r.metrics.conversion.value).toBe(100);
    expect(r.metrics.churn.value).toBe(100);
  });
  it('does not churn a seamless renewal', () => {
    expect(
      report([profile(), paid('a', 'u1', { periodEnd: at }), paid('b', 'u1', { paidAt: at })])
        .metrics.churn.value,
    ).toBe(0);
  });
  it('excludes verification after opening from the opening Free cohort', () => {
    const r = report([
      profile('u1', { registered: false }),
      fact('PROFILE', 'u1', 'u1', { registered: true, createdAt: '2026-10-01Z' }, new Date(at)),
      paid('a', 'u1', { paidAt: at }),
    ]);
    expect(r.metrics.conversion.value).toBeNull();
  });
  it('returns 10 successes and 200000 value, excluding billing, sandbox and movements', () => {
    const r = report([
      profile(),
      ...Array.from({ length: 10 }, (_, i) => tx(String(i))),
      tx('fail', 'FAIL'),
      tx('pending', 'PENDING'),
      tx('deposit', 'SUCCESS', { type: 'DEPOSIT' }),
      tx('withdraw', 'SUCCESS', { type: 'WITHDRAWAL' }),
      tx('billing', 'SUCCESS', { billingType: 'PREMIUM_SUBSCRIPTION' }),
      tx('sandbox', 'SUCCESS', { live: false }),
    ]);
    expect(r.metrics.successfulTransactions.value).toBe(10);
    expect(r.metrics.failedTransactions.value).toBe(1);
    expect(r.metrics.transactionValue.value).toBe('200000.00');
    expect(r.series.reduce((n, b) => n + b.transactions, 0)).toBe(10);
  });
  it('separates cancelled and reversed transactions from failed transactions', () => {
    const r = report([
      profile(),
      tx('cancel', 'FAIL'),
      fact('SERVICE', 'cancel', 'u1', { status: 'CANCELLED', statusChangedAt: at }),
      tx('reverse', 'FAIL'),
      fact('OPERATION', 'reverse', 'u1', { status: 'REVERSED', statusChangedAt: at }),
    ]);
    expect(r.metrics.failedTransactions.value).toBe(0);
    expect(r.metrics.cancelledTransactions.value).toBe(1);
    expect(r.metrics.reversedTransactions.value).toBe(1);
  });
  it('allocates partial refunds across multiple captures', () => {
    const r = report([
      profile(),
      tx('a', 'SUCCESS', { authorizationId: 'auth', amount: '10000' }),
      tx('b', 'SUCCESS', { authorizationId: 'auth', amount: '10000' }),
      fact('AUTHORIZATION', 'auth', 'u1', { settled: '20000', refunded: '5000' }, new Date(at)),
    ]);
    expect(r.metrics.transactionValue.value).toBe('15000.00');
  });
  it('excludes full reversals and uses verified FX for foreign purchases', () => {
    const r = calculateKpis(
      [
        profile(),
        tx('a', 'SUCCESS', { authorizationId: 'auth' }),
        fact('AUTHORIZATION', 'auth', 'u1', { settled: '20000', refunded: '20000' }, new Date(at)),
        tx('usd', 'SUCCESS', { currency: 'USD', amount: '10' }),
      ],
      start,
      end,
      before,
      new Map([['USD:2026-12-03', new Prisma.Decimal(1500)]]),
    );
    expect(r.metrics.reversedTransactions.value).toBe(1);
    expect(r.metrics.transactionValue.value).toBe('15000.00');
  });
  it('uses completion timestamps and excludes exact end-boundary completions', () => {
    expect(
      report([
        tx('a', 'SUCCESS', { createdAt: '2026-11-01Z' }),
        tx('b', 'SUCCESS', { statusChangedAt: end.toISOString() }),
      ]).metrics.successfulTransactions.value,
    ).toBe(1);
  });
  it('counts successful card actions while excluding background sweeps', () => {
    const r = report([
      profile(),
      fact('OPERATION', 'a', 'u1', { kind: 'PAUSE', status: 'SUCCEEDED', statusChangedAt: at }),
      fact('OPERATION', 'b', 'u2', { kind: 'SWEEP', status: 'SUCCEEDED', statusChangedAt: at }),
    ]);
    expect(r.metrics.activeUsers.value).toBe(1);
  });
  it('makes missing history, empty denominators and unknown FX unavailable', () => {
    expect(calculateKpis([], start, end, new Date(at)).metrics.activeUsers.value).toBeNull();
    expect(report([]).metrics.churn.value).toBeNull();
    expect(
      report([tx('usd', 'SUCCESS', { currency: 'USD' })]).metrics.transactionValue.value,
    ).toBeNull();
  });
  it('requires contiguous verified cost coverage', () => {
    expect(
      coversRange(
        [
          { coverageFrom: start, coverageTo: new Date(at) },
          { coverageFrom: new Date(at), coverageTo: end },
        ],
        start,
        end,
      ),
    ).toBe(true);
    expect(coversRange([{ coverageFrom: new Date(at), coverageTo: end }], start, end)).toBe(false);
  });
});

it('ends deleted account subscriber coverage while preserving its opening cohort', () => {
  const facts = [
    profile(),
    paid('a'),
    fact(
      'PROFILE',
      'u1',
      'u1',
      { createdAt: '2026-10-01T00:00:00Z', registered: true, deleted: true },
      new Date(at),
    ),
  ];
  const result = report(facts);
  expect(result.metrics.totalUsers.value).toBe(0);
  expect(result.metrics.premiumSubscribers.value).toBe(0);
  expect(result.metrics.churn.value).toBe(100);
});
