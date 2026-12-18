import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { checkoutQuote } from '../src/modules/finance/deposit-pricing.js';
import { BillingService } from '../src/modules/billing/billing.service.js';
import { FlutterwaveCheckout } from '../src/modules/billing/flutterwave-checkout.service.js';
import { ProviderError } from '../src/modules/finance/providers.js';
import { bootFinanceE2EApp, financeTestEnvironment, seedFinanceFunds } from './finance-fixtures.js';
import { SEED_USER_ID, seedBaseFixtures, truncateAll, type BootedE2EApp } from './e2e-app.js';

const restore = financeTestEnvironment(5);
afterAll(restore);
const start = new Date('2028-01-31T10:00:00Z');

describe('database-backed subscription lifecycle and interrupted checkout recovery', () => {
  let ctx: BootedE2EApp;
  const checkout = { enabled: () => true, checkout: vi.fn(), verify: vi.fn() };
  beforeEach(async () => {
    checkout.checkout.mockReset();
    checkout.verify.mockReset();
    ctx = await bootFinanceE2EApp({
      overrides: [{ token: FlutterwaveCheckout, useValue: checkout }],
    });
    const config = ctx.app.get(ConfigService);
    config.set('profileHub', { ...config.get('profileHub'), billingEnabled: true });
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
    await seedFinanceFunds(ctx, '200000.00');
    // Only Date is controlled; sockets, Redis and PostgreSQL use real timers.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(start);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await ctx?.close();
  });
  async function order(productId = 'premium-monthly', paymentMethod = 'WALLET') {
    return (
      await ctx.http
        .post('/billing/orders')
        .send({
          productId,
          paymentMethod,
          recurringConsent: true,
          idempotencyKey: randomUUID(),
        })
        .expect(201)
    ).body;
  }
  async function confirm(id: string) {
    const saved = await ctx.http.get(`/billing/orders/${id}`).expect(200);
    return (
      await ctx.http
        .post(`/billing/orders/${id}/confirm`)
        .send({ passcode: '1234', acceptedPaymentAmount: saved.body.amount })
        .expect(201)
    ).body;
  }
  async function balance() {
    return (
      await ctx.prisma.financeAccount.findUniqueOrThrow({
        where: { key: `wallet:${SEED_USER_ID}:NGN` },
      })
    ).balance.toFixed(2);
  }
  async function summary() {
    return (await ctx.http.get('/billing/summary').expect(200)).body;
  }

  it('upgrades once, preserves purchased credits and paid benefits after cancellation, then expires without renewal', async () => {
    await ctx.http
      .post('/billing/orders')
      .send({ productId: 'premium-monthly', paymentMethod: 'WALLET', idempotencyKey: randomUUID() })
      .expect(400);
    await confirm((await order('pack-70')).id);
    const paid = await order();
    const receipts = await Promise.all([confirm(paid.id), confirm(paid.id)]);
    expect(receipts.map((r) => r.status)).toEqual(['SUCCESS', 'SUCCESS']);
    expect(await balance()).toBe('187000.00');
    expect(
      await ctx.prisma.financeJournal.count({ where: { reference: `billing:${paid.id}` } }),
    ).toBe(1);
    expect(
      await ctx.prisma.aiCreditGrant.count({ where: { sourceKey: `billing:${paid.id}` } }),
    ).toBe(1);
    const active = await summary();
    expect(active).toMatchObject({
      plan: 'PREMIUM',
      activeCardLimit: 15,
      cancelAtPeriodEnd: false,
    });
    expect(active.credits).toMatchObject({ plan: 100, purchased: 70 });
    await ctx.http.post('/billing/cancel-subscription').expect(201);
    expect(await summary()).toMatchObject({ plan: 'PREMIUM', cancelAtPeriodEnd: true });
    vi.setSystemTime('2028-02-29T10:00:00.001Z');
    await ctx.app.get(BillingService).renewDue();
    const expired = await summary();
    expect(expired).toMatchObject({ plan: 'FREE', activeCardLimit: 3 });
    expect(expired.credits).toMatchObject({ plan: 0, purchased: 70 });
    expect(await balance()).toBe('187000.00');
  });

  it('renews a due wallet subscription once across competing workers at the leap-month boundary', async () => {
    await confirm((await order()).id);
    vi.setSystemTime('2028-02-29T10:00:00.001Z');
    const billing = ctx.app.get(BillingService);
    await Promise.all([billing.renewDue(), billing.renewDue()]);
    await billing.renewDue();
    expect(await balance()).toBe('188000.00');
    expect(
      await ctx.prisma.billingOrder.count({ where: { kind: 'PREMIUM', status: 'SUCCESS' } }),
    ).toBe(2);
    expect(await ctx.prisma.aiCreditGrant.count({ where: { source: 'PLAN' } })).toBe(2);
    const active = await summary();
    expect(active).toMatchObject({ plan: 'PREMIUM', cancelAtPeriodEnd: false });
    expect(active.credits).toMatchObject({ plan: 100 });
    expect(active.periodEnd).toBe('2028-03-29T10:00:00.001Z');
  });

  it('stops an insufficient-balance renewal without a debit, extra grant or repeated retry', async () => {
    // A disposable local fixture: debit the excess through the balanced ledger.
    const { LedgerService } = await import('../src/modules/finance/ledger.service.js');
    const { Prisma } = await import('@prisma/client');
    await ctx.prisma.$transaction((tx) =>
      ctx.app
        .get(LedgerService)
        .post(tx, 'test:leave-subscription-price', 'Local test allocation', [
          {
            key: `wallet:${SEED_USER_ID}:NGN`,
            userId: SEED_USER_ID,
            currency: 'NGN',
            kind: 'WALLET',
            amount: new Prisma.Decimal('-194000'),
          },
          {
            key: 'system:test:NGN',
            currency: 'NGN',
            kind: 'TEST',
            amount: new Prisma.Decimal('194000'),
          },
        ]),
    );
    await confirm((await order()).id);
    vi.setSystemTime('2028-02-29T10:00:00.001Z');
    await ctx.app.get(BillingService).renewDue();
    await ctx.app.get(BillingService).renewDue();
    expect(await balance()).toBe('0.00');
    expect(await ctx.prisma.billingOrder.count({ where: { status: 'FAIL' } })).toBe(1);
    expect(await ctx.prisma.aiCreditGrant.count({ where: { source: 'PLAN' } })).toBe(1);
    expect(await summary()).toMatchObject({ plan: 'FREE', cancelAtPeriodEnd: true });
  });

  it('releases annual monthly allowances once, preserves the original day and does not charge monthly', async () => {
    await confirm((await order('premium-annual')).id);
    await ctx.http.post('/billing/cancel-subscription').expect(201);
    expect(await balance()).toBe('128000.00');
    expect((await summary()).credits).toMatchObject({ plan: 100 });
    vi.setSystemTime('2028-02-29T10:00:00.001Z');
    const billing = ctx.app.get(BillingService);
    await Promise.all([billing.renewDue(), billing.renewDue()]);
    expect((await summary()).credits).toMatchObject({
      plan: 100,
      periodEnd: '2028-03-31T10:00:00.000Z',
    });
    vi.setSystemTime('2028-03-31T10:00:00.001Z');
    await billing.renewDue();
    await billing.renewDue();
    const active = await summary();
    expect(active).toMatchObject({
      plan: 'PREMIUM',
      cancelAtPeriodEnd: true,
      periodEnd: '2029-01-31T10:00:00.000Z',
    });
    expect(active.credits).toMatchObject({
      plan: 100,
      periodEnd: '2028-04-30T10:00:00.000Z',
    });
    expect(await ctx.prisma.aiCreditGrant.count({ where: { source: 'PLAN' } })).toBe(3);
    expect(await balance()).toBe('128000.00');
  });

  it('lets a definitively rejected checkout be retried without leaving an uncertain checkout claim', async () => {
    const pending = await order('pack-50', 'BANK_TRANSFER');
    checkout.checkout.mockRejectedValueOnce(new ProviderError(true, 400));
    await ctx.http
      .post(`/billing/orders/${pending.id}/confirm`)
      .send({ passcode: '1234', acceptedPaymentAmount: pending.amount })
      .expect(500);
    const rejected = await ctx.prisma.billingOrder.findUniqueOrThrow({ where: { id: pending.id } });
    expect(rejected.checkoutStartedAt).toBeNull();
    expect(rejected.failureReason).toContain('rejected before');
    checkout.checkout.mockResolvedValue({
      provider: 'flutterwave',
      environment: 'test',
      authorizationUrl: 'https://checkout.flutterwave.com/v3/hosted/pay/test',
    });
    expect((await confirm(pending.id)).checkout.authorizationUrl).toContain('/test');
    const retried = await ctx.prisma.billingOrder.findUniqueOrThrow({ where: { id: pending.id } });
    expect(retried.checkoutStartedAt).not.toBeNull();
    expect(retried.failureReason).toBeNull();
    expect(checkout.checkout).toHaveBeenCalledTimes(2);
    expect(await balance()).toBe('200000.00');
  });

  it('keeps uncertain checkout claimed, blocks cancellation/reissue, and recovers a late verified payment exactly once', async () => {
    const pending = await order('pack-50', 'BANK_TRANSFER');
    checkout.checkout.mockRejectedValueOnce(new ProviderError(false, 0));
    await ctx.http
      .post(`/billing/orders/${pending.id}/confirm`)
      .send({ passcode: '1234', acceptedPaymentAmount: pending.amount })
      .expect(500);
    await ctx.http
      .post(`/billing/orders/${pending.id}/confirm`)
      .send({ passcode: '1234', acceptedPaymentAmount: pending.amount })
      .expect(409);
    await ctx.http.post(`/billing/orders/${pending.id}/cancel`).expect(409);
    expect(checkout.checkout).toHaveBeenCalledTimes(1);
    checkout.verify.mockRejectedValueOnce(new ProviderError(true, 400));
    await ctx.http.post(`/billing/orders/${pending.id}/reconcile`).expect(500);
    expect(
      (await ctx.prisma.billingOrder.findUniqueOrThrow({ where: { id: pending.id } })).status,
    ).toBe('PENDING');
    checkout.verify.mockResolvedValue({
      id: 'flutterwave:8812',
      reference: `bonde-billing-${pending.id}`,
      amount: checkoutQuote('6000.00').totalToSend,
      settledAmount: '6000.00',
      currency: 'NGN',
      successful: true,
    });
    await Promise.all([
      ctx.http.post(`/billing/orders/${pending.id}/reconcile`).expect(201),
      ctx.app.get(BillingService).providerEvent(`bonde-billing-${pending.id}`),
    ]);
    expect(
      await ctx.prisma.aiCreditGrant.count({ where: { sourceKey: `billing:${pending.id}` } }),
    ).toBe(1);
    expect(
      await ctx.prisma.financeJournal.count({ where: { reference: `billing:${pending.id}` } }),
    ).toBe(1);
    expect((await summary()).credits).toMatchObject({ purchased: 50 });
    expect(await balance()).toBe('200000.00');
  });
});
