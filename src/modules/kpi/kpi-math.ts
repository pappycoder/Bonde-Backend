import { Prisma } from '@prisma/client';
import { localDate } from './reporting-period.js';

export interface Fact {
  entity: string;
  sourceId: string;
  userId: string;
  occurredAt: Date;
  data: unknown;
}
type Data = Record<string, unknown>;
const data = (f: Fact): Data => f.data as Data;
const time = (x: unknown) =>
  typeof x === 'string' ? new Date(/[zZ]|[+-]\d\d:\d\d$/.test(x) ? x : x + 'Z').getTime() : NaN;
const decimal = (x: unknown) => new Prisma.Decimal(String(x ?? 0));
export interface Metric {
  label: string;
  value: string | number | null;
  unit: 'count' | 'NGN' | 'percent';
  availability: 'available' | 'unavailable';
  reason: string | null;
}
export const metric = (
  label: string,
  value: string | number | null,
  unit: Metric['unit'] = 'count',
  reason: string | null = null,
): Metric => ({
  label,
  value: reason ? null : value,
  unit,
  availability: reason ? 'unavailable' : 'available',
  reason,
});
const BILLING_TYPES = new Set([
  'PREMIUM_SUBSCRIPTION',
  'SUBSCRIPTION_RENEWAL',
  'AI_CREDIT_PURCHASE',
]);
const CARD_ACTIONS = new Set([
  'ISSUE',
  'RETIRE',
  'MERCHANT_ENROLL',
  'MERCHANT_BIND',
  'THRESHOLDS',
  'ALLOCATE',
  'RETURN',
  'PAUSE',
  'RESUME',
  'CANCEL',
  'RULES',
]);

/** Facts are sorted by occurred_at/id in the repository. Current mutable source rows are never used for historical state. */
export function calculateKpis(
  facts: Fact[],
  from: Date,
  to: Date,
  trackedSince: Date,
  fxRates: Map<string, Prisma.Decimal> = new Map(),
) {
  const end = to.getTime(),
    start = from.getTime();
  const inPeriod = (x: unknown) => time(x) >= start && time(x) < end;
  const latest = new Map<string, Fact>();
  for (const f of facts)
    if (f.occurredAt.getTime() < end) latest.set(`${f.entity}:${f.sourceId}`, f);
  const rows = (entity: string) => [...latest.values()].filter((f) => f.entity === entity);
  // Test exclusions apply globally, including previously generated records. Deleted users retain historical facts.
  const excluded = new Set(
    rows('PROFILE')
      .filter((f) => data(f).isTestAccount)
      .map((f) => f.userId),
  );
  const eligible = (f: Fact) => !excluded.has(f.userId);
  const profiles = rows('PROFILE').filter(eligible);
  const existing = (f: Fact, at: number) => {
    const d = data(f);
    return (
      d.registered === true && time(d.createdAt) < at && !d.deleted && !(time(d.deletedAt) < at)
    );
  };
  const users = profiles.filter((f) => existing(f, end));
  const deletedAt = new Map(
    profiles.map((f) => [
      f.userId,
      data(f).deleted
        ? f.occurredAt.getTime()
        : Number.isFinite(time(data(f).deletedAt))
          ? time(data(f).deletedAt)
          : Infinity,
    ]),
  );
  const billing = rows('BILLING').filter(
    (f) => eligible(f) && data(f).kind === 'PREMIUM' && data(f).status === 'SUCCESS',
  );
  const covers = (f: Fact, at: number) =>
    time(data(f).paidAt) <= at &&
    time(data(f).periodEnd) > at &&
    (deletedAt.get(f.userId) ?? Infinity) > at;
  const latestPaid = (at: number) => {
    const result = new Map<string, Fact>();
    for (const f of billing
      .filter((f) => covers(f, at))
      .sort((a, b) => time(data(a).paidAt) - time(data(b).paidAt)))
      result.set(f.userId, f);
    return result;
  };
  const paidEnd = latestPaid(end - 1);
  let mrr = new Prisma.Decimal(0);
  let subscriptionCurrencyUnknown = false;
  for (const f of paidEnd.values()) {
    const d = data(f);
    if (d.currency !== 'NGN') subscriptionCurrencyUnknown = true;
    else mrr = mrr.add(decimal(d.amount).div(d.productId === 'premium-annual' ? 12 : 1));
  }
  const activity = new Set<string>();
  const turns = rows('TURN').filter((f) => eligible(f) && inPeriod(data(f).createdAt));
  turns.forEach((f) => activity.add(f.userId));
  let credits = 0;
  for (const f of rows('CREDIT').filter((f) => eligible(f) && inPeriod(data(f).createdAt))) {
    const d = data(f);
    if (d.kind === 'CONSUME') credits += Number(d.units);
    else if (d.kind === 'REFUND') credits -= Number(d.units);
  }
  for (const f of rows('OPERATION')) {
    const d = data(f);
    if (
      eligible(f) &&
      d.status === 'SUCCEEDED' &&
      CARD_ACTIONS.has(String(d.kind)) &&
      inPeriod(d.statusChangedAt)
    )
      activity.add(f.userId);
  }
  const series = new Map<string, { label: string; transactions: number; volume: Prisma.Decimal }>();
  for (let cursor = new Date(from); cursor < to; cursor = new Date(cursor.getTime() + 86400000)) {
    const label = localDate(cursor);
    series.set(label, { label, transactions: 0, volume: new Prisma.Decimal(0) });
  }
  const last = localDate(new Date(end - 1));
  if (!series.has(last))
    series.set(last, { label: last, transactions: 0, volume: new Prisma.Decimal(0) });
  let successful = 0,
    failed = 0,
    cancelled = 0,
    reversed = 0,
    pending = 0,
    volume = new Prisma.Decimal(0),
    unknownCurrency = false;
  for (const f of rows('TRANSACTION').filter(eligible)) {
    const d = data(f);
    if (d.type !== 'PAYMENT' || d.live !== true || BILLING_TYPES.has(String(d.billingType)))
      continue;
    const op = latest.get(`OPERATION:${f.sourceId}`) ?? latest.get(`SERVICE:${f.sourceId}`);
    const o = op ? data(op) : null;
    let status =
      o?.status === 'REVERSED'
        ? 'REVERSED'
        : o?.status === 'CANCELLED' || o?.status === 'SUPERSEDED'
          ? 'CANCELLED'
          : String(d.status);
    const auth = latest.get(`AUTHORIZATION:${d.authorizationId}`);
    const refunded = auth ? decimal(data(auth).refunded) : new Prisma.Decimal(0);
    const settled = auth ? decimal(data(auth).settled) : new Prisma.Decimal(0);
    if (d.status === 'SUCCESS' && settled.gt(0) && refunded.gte(settled)) status = 'REVERSED';
    const completedAt = d.statusChangedAt;
    const terminalAt =
      status === 'REVERSED' || status === 'CANCELLED'
        ? (o?.statusChangedAt ?? auth?.occurredAt.toISOString())
        : completedAt;
    if (status === 'PENDING') {
      if (inPeriod(d.createdAt)) pending++;
      continue;
    }
    if (!inPeriod(terminalAt)) continue;
    if (status === 'REVERSED') {
      reversed++;
      continue;
    }
    if (status === 'CANCELLED') {
      cancelled++;
      continue;
    }
    if (status === 'FAIL' || status === 'FAILED') {
      failed++;
      continue;
    }
    if (status !== 'SUCCESS') continue;
    successful++;
    activity.add(f.userId);
    const fx =
      d.currency === 'NGN'
        ? new Prisma.Decimal(1)
        : fxRates.get(`${d.currency}:${localDate(new Date(String(completedAt)))}`);
    if (!fx) {
      unknownCurrency = true;
      continue;
    }
    // Split an authorization refund across its captures; never subtract the full refund from every capture.
    const net = Prisma.Decimal.max(
      0,
      decimal(d.amount)
        .mul(fx)
        .mul(settled.gt(0) ? Prisma.Decimal.max(0, settled.sub(refunded)).div(settled) : 1),
    );
    volume = volume.add(net);
    const bucket = series.get(localDate(new Date(String(completedAt))));
    if (bucket) {
      bucket.transactions++;
      bucket.volume = bucket.volume.add(net);
    }
  }
  const openingPaid = latestPaid(start);
  // Opening registration must be proven by the latest profile state at the start, not a later verification.
  const openingProfiles = new Map<string, Fact>();
  for (const f of facts)
    if (f.entity === 'PROFILE' && f.occurredAt.getTime() < start) openingProfiles.set(f.userId, f);
  const freeStart = [...openingProfiles.values()].filter(
    (f) => eligible(f) && existing(f, start) && !openingPaid.has(f.userId),
  );
  const converted = freeStart.filter((f) =>
    billing.some((b) => b.userId === f.userId && inPeriod(data(b).paidAt)),
  ).length;
  // A subscriber is lost if paid coverage develops a gap during the period, even if they later return.
  let churned = 0;
  for (const [userId, opening] of openingPaid) {
    let until = time(data(opening).periodEnd);
    for (const b of billing
      .filter((b) => b.userId === userId)
      .sort((a, b) => time(data(a).paidAt) - time(data(b).paidAt)))
      if (time(data(b).paidAt) <= until && time(data(b).periodEnd) > until)
        until = time(data(b).periodEnd);
    until = Math.min(until, deletedAt.get(userId) ?? Infinity);
    if (until >= start && until < end) churned++;
  }
  const historyReason =
    from < trackedSince ? 'Reliable reporting history starts ' + trackedSince.toISOString() : null;
  const snapshotReason =
    to <= trackedSince ? 'Historical snapshot predates reporting coverage' : null;
  const metrics: Record<string, Metric> = {
    totalUsers: metric('Total Users', users.length, 'count', snapshotReason),
    activeUsers: metric('Active Users', activity.size, 'count', historyReason),
    newUsers: metric(
      'New Users',
      users.filter((f) => inPeriod(data(f).createdAt)).length,
      'count',
      historyReason,
    ),
    premiumSubscribers: metric('Premium Subscribers', paidEnd.size, 'count', snapshotReason),
    mrr: metric(
      'Monthly Recurring Revenue (MRR)',
      mrr.toFixed(2),
      'NGN',
      snapshotReason ?? (subscriptionCurrencyUnknown ? 'Subscription FX not tracked' : null),
    ),
    conversion: metric(
      'Free-to-Premium Conversion Rate',
      freeStart.length ? (100 * converted) / freeStart.length : null,
      'percent',
      historyReason ?? (!freeStart.length ? 'No eligible Free users at period start' : null),
    ),
    churn: metric(
      'Subscription Churn Rate',
      openingPaid.size ? (100 * churned) / openingPaid.size : null,
      'percent',
      historyReason ?? (!openingPaid.size ? 'No paying subscribers at period start' : null),
    ),
    aiTasks: metric('Total AI Tasks', turns.length),
    creditsConsumed: metric('AI Credits Consumed', credits),
    successfulTransactions: metric('Successful Transactions', successful, 'count', historyReason),
    failedTransactions: metric('Failed Transactions', failed, 'count', historyReason),
    cancelledTransactions: metric('Cancelled Transactions', cancelled, 'count', historyReason),
    reversedTransactions: metric('Reversed Transactions', reversed, 'count', historyReason),
    pendingTransactions: metric('Pending Transactions', pending, 'count', historyReason),
    transactionValue: metric(
      'Total Transaction Value',
      volume.toFixed(2),
      'NGN',
      historyReason ?? (unknownCurrency ? 'Purchase FX not tracked' : null),
    ),
  };
  return {
    metrics,
    activeUserCount: activity.size,
    excluded,
    series: [...series.values()].map((b) => ({ ...b, volume: b.volume.toFixed(2) })),
    historyReason,
  };
}
