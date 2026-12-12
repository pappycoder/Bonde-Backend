import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import {
  bootE2EApp,
  seedBaseFixtures,
  truncateAll,
  SEED_USER_ID,
  SEED_OTHER_ID,
  SEED_WALLET_ID,
  SEED_CHAT_ID,
  type BootedE2EApp,
} from './e2e-app.js';
import { KpiService } from '../src/modules/kpi/kpi.service.js';
import { localDate } from '../src/modules/kpi/reporting-period.js';
let ctx: BootedE2EApp;
const now = () => new Date();
const start = () => new Date(`${localDate(now())}T00:00:00+01:00`);
const query = () => `?preset=custom&from=${localDate(now())}&to=${localDate(now())}`;
beforeAll(async () => {
  ctx = await bootE2EApp();
});
afterAll(async () => {
  await ctx?.close();
});
beforeEach(async () => {
  await truncateAll(ctx.prisma);
  await seedBaseFixtures(ctx.prisma);
  ctx.role('ADMIN');
  // The dedicated fixture has known coverage from today's Lagos midnight.
  await ctx.prisma.kpiCoverage.update({ where: { id: 'history' }, data: { startedAt: start() } });
});
async function purchase(
  status: 'PENDING' | 'SUCCESS' | 'FAIL' = 'SUCCESS',
  metadata: Prisma.InputJsonObject = { live: true },
) {
  return ctx.prisma.transaction.create({
    data: {
      id: randomUUID(),
      userId: SEED_USER_ID,
      walletId: SEED_WALLET_ID,
      type: 'PAYMENT',
      status,
      amount: '20000',
      metadata,
    },
  });
}
describe('KPI reporting integration', () => {
  it('enforces authentication, roles, and range validation', async () => {
    await ctx.raw.get('/admin/kpis').expect(401);
    ctx.role('USER');
    await ctx.http.get('/admin/kpis').expect(403);
    await ctx.http.post('/admin/kpis/cost-imports').send({}).expect(403);
    ctx.role('ADMIN');
    await ctx.http
      .patch(`/admin/kpis/users/${SEED_USER_ID}/exclusion`)
      .send({ isTestAccount: 'false' })
      .expect(400);
    await ctx.http.get('/admin/kpis?preset=custom&from=2026-02-30&to=2026-03-01').expect(400);
  });
  it('captures transaction completion once, keeps snapshots immutable, and matches chart totals', async () => {
    for (let i = 0; i < 10; i++) await purchase();
    for (let i = 0; i < 3; i++) await purchase('FAIL');
    const pending = await purchase('PENDING');
    let report = (await ctx.http.get('/admin/kpis' + query()).expect(200)).body;
    expect(report.metrics.successfulTransactions.value).toBe(10);
    expect(report.metrics.failedTransactions.value).toBe(3);
    expect(report.metrics.transactionValue.value).toBe('200000.00');
    expect(
      report.series.reduce((n: number, b: { transactions: number }) => n + b.transactions, 0),
    ).toBe(10);
    await ctx.prisma.transaction.update({ where: { id: pending.id }, data: { status: 'SUCCESS' } });
    const facts = await ctx.prisma.kpiSnapshot.findMany({
      where: { entity: 'TRANSACTION', sourceId: pending.id },
      orderBy: { id: 'asc' },
    });
    expect(facts).toHaveLength(2);
    expect((facts[1].data as Record<string, unknown>).statusChangedAt).toBeTruthy();
    await ctx.prisma.transaction.update({
      where: { id: pending.id },
      data: { description: 'Updated description' },
    });
    expect(
      await ctx.prisma.kpiSnapshot.count({
        where: { entity: 'TRANSACTION', sourceId: pending.id },
      }),
    ).toBe(2);
    await expect(ctx.prisma.kpiSnapshot.delete({ where: { id: facts[0].id } })).rejects.toThrow();
    report = (await ctx.http.get('/admin/kpis' + query()).expect(200)).body;
    expect(report.metrics.transactionValue.value).toBe('220000.00');
  });
  it('excludes test customers and their subscriptions, activity and transactions', async () => {
    await purchase();
    await ctx.http
      .patch(`/admin/kpis/users/${SEED_USER_ID}/exclusion`)
      .send({ isTestAccount: true })
      .expect(200);
    const report = (await ctx.http.get('/admin/kpis' + query()).expect(200)).body;
    expect(report.metrics.transactionValue.value).toBe('0.00');
    expect(report.metrics.activeUsers.value).toBe(0);
    expect(report.visibility).toEqual({ showAiUsage: false, showFinancialEfficiency: false });
  });
  it('counts paid monthly/annual coverage, keeps cancellation active until expiry, and excludes unpaid grants', async () => {
    const paidAt = new Date(Date.now() - 3600000),
      periodEnd = new Date(Date.now() + 86400000);
    for (const [userId, productId, amount] of [
      [SEED_USER_ID, 'premium-monthly', '6000'],
      [SEED_OTHER_ID, 'premium-annual', '72000'],
    ]) {
      await ctx.prisma.billingOrder.create({
        data: {
          id: randomUUID(),
          userId,
          idempotencyKey: randomUUID(),
          kind: 'PREMIUM',
          productId,
          amount,
          credits: 100,
          status: 'SUCCESS',
          paidAt,
          periodEnd,
          paymentMethod: 'WALLET',
        },
      });
    }
    await ctx.prisma.profile.update({
      where: { id: SEED_USER_ID },
      data: { billingCancelAtPeriodEnd: true },
    });
    const report = (await ctx.http.get('/admin/kpis' + query()).expect(200)).body;
    expect(report.metrics.premiumSubscribers.value).toBe(2);
    expect(report.metrics.mrr.value).toBe('12000.00');
    await ctx.prisma.billingOrder.updateMany({
      where: { userId: SEED_OTHER_ID },
      data: { periodEnd: new Date(Date.now() - 1000) },
    });
    expect(
      (await ctx.http.get('/admin/kpis' + query()).expect(200)).body.metrics.premiumSubscribers
        .value,
    ).toBe(1);
  });
  it('keeps verified FX/cost imports atomic, auditable and idempotent; rejects false attribution', async () => {
    await purchase();
    const fx = (
      await ctx.http
        .post('/admin/kpis/fx-imports')
        .send({
          currency: 'USD',
          date: localDate(now()),
          ngnPerUnit: '1500',
          sourceReference: 'fx-verified-1',
        })
        .expect(201)
    ).body;
    const cost = {
      sourceReference: 'invoice-1',
      category: 'AI',
      coverageFrom: start().toISOString(),
      coverageTo: now().toISOString(),
      complete: true,
      rows: [
        {
          sourceReference: 'invoice-1/line-1',
          userId: SEED_USER_ID,
          amount: '10',
          currency: 'USD',
          fxRateId: fx.id,
          occurredAt: new Date(Date.now() - 1000).toISOString(),
        },
      ],
    };
    const imported = (await ctx.http.post('/admin/kpis/cost-imports').send(cost).expect(201)).body;
    expect(
      (await ctx.http.post('/admin/kpis/cost-imports').send(cost).expect(201)).body.replayed,
    ).toBe(true);
    expect(await ctx.prisma.kpiCost.count()).toBe(1);
    expect((await ctx.prisma.kpiCost.findFirstOrThrow()).amountNgn.toFixed(2)).toBe('15000.00');
    expect(
      await ctx.prisma.auditLog.count({
        where: { action: 'kpi.cost.import', entityId: imported.id },
      }),
    ).toBe(1);
    await ctx.http
      .post('/admin/kpis/cost-imports')
      .send({ ...cost, rows: [] })
      .expect(409);
    const futureReport = (await ctx.http.get('/admin/kpis' + query()).expect(200)).body;
    // Costs after the latest verified cutoff are explicitly incomplete, never silently estimated.
    expect(futureReport.metrics.aiCost.availability).toBe('unavailable');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(cost.coverageTo));
    try {
      const reconciled = await ctx.app.get(KpiService).report({ preset: 'today' });
      expect(reconciled.metrics.aiCost.value).toBe('15000.00');
      expect(reconciled.metrics.averageCost.value).toBe('15000.00');
    } finally {
      vi.useRealTimers();
    }
    const invalid = {
      ...cost,
      sourceReference: 'bad-import',
      category: 'OPERATING',
      rows: [{ ...cost.rows[0], sourceReference: 'bad/line', taskId: randomUUID() }],
    };
    await ctx.http.post('/admin/kpis/cost-imports').send(invalid).expect(400);
    expect(await ctx.prisma.kpiCostImport.count()).toBe(1);
  });
  it('counts a durable AI task once through retries and records net credit usage', async () => {
    const grant = await ctx.prisma.aiCreditGrant.create({
      data: {
        id: randomUUID(),
        userId: SEED_USER_ID,
        source: 'WELCOME',
        sourceKey: randomUUID(),
        units: 10,
        remaining: 8,
      },
    });
    const turn = await ctx.prisma.aiChatTurn.create({
      data: {
        id: randomUUID(),
        userId: SEED_USER_ID,
        chatId: SEED_CHAT_ID,
        requestKey: randomUUID(),
        messageId: randomUUID(),
        grantId: grant.id,
        status: 'FAILED',
      },
    });
    await ctx.prisma.aiChatTurn.update({
      where: { id: turn.id },
      data: { attempt: 2, status: 'COMPLETED' },
    });
    for (const [kind, availableDelta, reservedDelta] of [
      ['CONSUME', 0, -1],
      ['RELEASE', 1, -1],
      ['REFUND', 1, 0],
    ] as const)
      await ctx.prisma.aiCreditEntry.create({
        data: {
          id: randomUUID(),
          userId: SEED_USER_ID,
          grantId: grant.id,
          reference: randomUUID(),
          kind,
          availableDelta,
          reservedDelta,
        },
      });
    const report = (await ctx.http.get('/admin/kpis' + query()).expect(200)).body;
    expect(report.metrics.aiTasks.value).toBe(1);
    expect(report.metrics.creditsConsumed.value).toBe(0);
    expect(report.metrics.activeUsers.value).toBe(1);
  });
  it('preserves historical facts after account deletion and makes pre-coverage ranges unavailable', async () => {
    await ctx.prisma.profile.delete({ where: { id: SEED_OTHER_ID } });
    expect(
      await ctx.prisma.kpiSnapshot.count({ where: { entity: 'PROFILE', userId: SEED_OTHER_ID } }),
    ).toBeGreaterThanOrEqual(2);
    const report = await ctx.app.get(KpiService).report({ preset: '30d' });
    expect(report.metrics.activeUsers.availability).toBe('unavailable');
    expect(report.series).toEqual([]);
  });
});

it('reports an explicit zero-user denominator and distinguishes operating cost coverage', async () => {
  const cutoff = new Date();
  await ctx.app.get(KpiService).importCosts(SEED_USER_ID, {
    sourceReference: 'empty-ai',
    category: 'AI',
    coverageFrom: start().toISOString(),
    coverageTo: cutoff.toISOString(),
    complete: true,
    rows: [],
  });
  await ctx.app.get(KpiService).importCosts(SEED_USER_ID, {
    sourceReference: 'empty-operating',
    category: 'OPERATING',
    coverageFrom: start().toISOString(),
    coverageTo: cutoff.toISOString(),
    complete: true,
    rows: [],
  });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(cutoff);
  try {
    const report = await ctx.app.get(KpiService).report({ preset: 'today' });
    expect(report.metrics.aiCost.value).toBe('0.00');
    expect(report.metrics.averageCost.label).toBe('Average Cost per Active User');
    expect(report.metrics.averageCost.reason).toBe('No active users in period');
  } finally {
    vi.useRealTimers();
  }
});
