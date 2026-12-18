import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { checkoutQuote } from '../src/modules/finance/deposit-pricing.js';
import { ConfigService } from '@nestjs/config';
import { BillingService } from '../src/modules/billing/billing.service.js';
import { billingDate } from '../src/modules/billing/billing.catalog.js';
import { FlutterwaveCheckout } from '../src/modules/billing/flutterwave-checkout.service.js';
import { StorageService } from '../src/common/storage/storage.service.js';
import { ChatAgent } from '../src/modules/chats/chat-agent.js';
import { ChatWorker } from '../src/modules/chats/chat-worker.service.js';
import { QueueJobs } from '../src/common/jobs/queue-jobs.service.js';
import {
  SEED_CHAT_ID,
  SEED_USER_ID,
  SEED_OTHER_ID,
  seedBaseFixtures,
  truncateAll,
  type BootedE2EApp,
} from './e2e-app.js';
import { bootFinanceE2EApp, seedFinanceFunds, financeTestEnvironment } from './finance-fixtures.js';
const restore = financeTestEnvironment(13);
afterAll(restore);
describe('Flutterwave bank-transfer payments, annual allowances and private chat files', () => {
  let ctx: BootedE2EApp;
  beforeEach(async () => {
    ctx = await bootFinanceE2EApp();
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
    await seedFinanceFunds(ctx, '200000.00');
    const c = ctx.app.get(ConfigService);
    c.set('profileHub', {
      ...c.get('profileHub'),
      billingEnabled: true,
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.close();
  });
  const quotes = new Map<string, string>();
  async function order(productId: string, method = 'WALLET') {
    const response = await ctx.http
      .post('/billing/orders')
      .send({
        idempotencyKey: randomUUID(),
        productId,
        paymentMethod: method,
        recurringConsent: true,
      })
      .expect(201);
    quotes.set(response.body.id, response.body.amount);
    return response.body.id as string;
  }
  it('verifies bank-transfer money exactly once across callback/reconcile races without debiting the wallet', async () => {
    const provider = ctx.app.get(FlutterwaveCheckout);
    vi.spyOn(provider, 'enabled').mockReturnValue(true);
    vi.spyOn(provider, 'checkout').mockReturnValue({
      provider: 'flutterwave',
      authorizationUrl: 'https://checkout.flutterwave.com/fixture',
    } as never);
    const id = await order('starter-10', 'BANK_TRANSFER');
    const pending = await ctx.http
      .post(`/billing/orders/${id}/confirm`)
      .send({ passcode: '1234', acceptedPaymentAmount: quotes.get(id) })
      .expect(201);
    expect(pending.body.status).toBe('PENDING');
    expect(pending.body.checkout.authorizationUrl).toBe('https://checkout.flutterwave.com/fixture');
    expect(await ctx.prisma.financeJournal.count({ where: { reference: `billing:${id}` } })).toBe(
      0,
    );
    vi.spyOn(provider, 'verify').mockResolvedValue({
      id: 'flutterwave:9010',
      reference: `bonde-billing-${id}`,
      amount: checkoutQuote('5000.00').totalToSend,
      settledAmount: '5000.00',
      currency: 'NGN',
      successful: true,
    });
    await ctx.http
      .post('/billing/webhooks/flutterwave')
      .set('x-webhook-token', 'invalid-token')
      .send({ data: { referenceCode: `bonde-billing-${id}` } })
      .expect(404);
    await Promise.all([
      ctx.http.post(`/billing/orders/${id}/reconcile`).send({}).expect(201),
      ctx.app.get(BillingService).providerEvent(`bonde-billing-${id}`),
    ]);
    expect(await ctx.prisma.financeJournal.count({ where: { reference: `billing:${id}` } })).toBe(
      1,
    );
    expect(
      (
        await ctx.prisma.financeAccount.findUniqueOrThrow({
          where: { key: `wallet:${SEED_USER_ID}:NGN` },
        })
      ).balance.toFixed(2),
    ).toBe('200000.00');
    expect(
      (await ctx.prisma.aiCreditAccount.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .purchasedRemaining,
    ).toBe(10);
    ctx.setPrincipal({ userId: SEED_OTHER_ID });
    await ctx.http.post(`/billing/orders/${id}/reconcile`).send({}).expect(404);
  });
  it('rejects a mismatched external settlement and preserves an uncertain checkout for recovery', async () => {
    const provider = ctx.app.get(FlutterwaveCheckout);
    vi.spyOn(provider, 'enabled').mockReturnValue(true);
    vi.spyOn(provider, 'checkout').mockReturnValue({
      provider: 'flutterwave',
      authorizationUrl: 'https://checkout.flutterwave.com/fixture',
    } as never);
    const id = await order('starter-10', 'BANK_TRANSFER');
    await ctx.http
      .post(`/billing/orders/${id}/confirm`)
      .send({ passcode: '1234', acceptedPaymentAmount: quotes.get(id) })
      .expect(201);
    vi.spyOn(provider, 'verify').mockResolvedValue({
      id: 'flutterwave:9010',
      reference: `bonde-billing-${id}`,
      amount: '1.00',
      currency: 'NGN',
      successful: true,
    });
    await ctx.http.post(`/billing/orders/${id}/reconcile`).send({}).expect(409);
    await ctx.http.post(`/billing/orders/${id}/cancel`).send({}).expect(409);
    expect((await ctx.prisma.billingOrder.findUniqueOrThrow({ where: { id } })).status).toBe(
      'PENDING',
    );
    expect(await ctx.prisma.financeJournal.count({ where: { reference: `billing:${id}` } })).toBe(
      0,
    );
  });
  it('charges one annual fee and releases only the current monthly allowance, including after cancellation', async () => {
    const id = await order('premium-annual');
    await ctx.http
      .post(`/billing/orders/${id}/confirm`)
      .send({ passcode: '1234', acceptedPaymentAmount: quotes.get(id) })
      .expect(201);
    const paid = await ctx.prisma.billingOrder.findUniqueOrThrow({ where: { id } });
    expect(paid.amount.toFixed(2)).toBe('72000.00');
    expect(paid.periodEnd).toEqual(billingDate(paid.paidAt!, 12));
    expect((await ctx.http.get('/billing/summary').expect(200)).body.credits.plan).toBe(100);
    const anchor = new Date();
    anchor.setUTCDate(1);
    anchor.setUTCMonth(anchor.getUTCMonth() - 2);
    const end = billingDate(anchor, 12);
    await ctx.prisma.billingOrder.update({
      where: { id },
      data: { paidAt: anchor, periodEnd: end },
    });
    await ctx.prisma.profile.update({
      where: { id: SEED_USER_ID },
      data: { cardPlanExpiresAt: end, billingCancelAtPeriodEnd: true },
    });
    await ctx.prisma.aiCreditGrant.updateMany({
      where: { sourceKey: `billing:${id}` },
      data: { expiresAt: billingDate(anchor, 1) },
    });
    await ctx.prisma.aiCreditAccount.update({
      where: { userId: SEED_USER_ID },
      data: { periodEnd: billingDate(anchor, 1) },
    });
    const billing = ctx.app.get(BillingService);
    await Promise.all([billing.renewDue(), billing.renewDue()]);
    expect((await ctx.http.get('/billing/summary').expect(200)).body).toMatchObject({
      plan: 'PREMIUM',
      cancelAtPeriodEnd: true,
      credits: { plan: 100 },
    });
    expect(
      await ctx.prisma.aiCreditGrant.count({ where: { userId: SEED_USER_ID, source: 'PLAN' } }),
    ).toBe(2);
    expect(await ctx.prisma.financeJournal.count({ where: { reference: `billing:${id}` } })).toBe(
      1,
    );
    expect(await billing.nextAnnualCreditAt()).toEqual(billingDate(anchor, 3));
  });
  it('does not turn a pending bank-transfer Premium checkout into a second wallet charge', async () => {
    const provider = ctx.app.get(FlutterwaveCheckout);
    vi.spyOn(provider, 'enabled').mockReturnValue(true);
    vi.spyOn(provider, 'checkout').mockReturnValue({
      provider: 'flutterwave',
      authorizationUrl: 'https://checkout.flutterwave.com/fixture',
    } as never);
    const external = await order('premium-annual', 'BANK_TRANSFER');
    await ctx.http
      .post(`/billing/orders/${external}/confirm`)
      .send({ passcode: '1234', acceptedPaymentAmount: quotes.get(external) })
      .expect(201);
    const wallet = await order('premium-annual');
    await ctx.http
      .post(`/billing/orders/${wallet}/confirm`)
      .send({ passcode: '1234', acceptedPaymentAmount: quotes.get(wallet) })
      .expect(409);
    expect(
      (
        await ctx.prisma.financeAccount.findUniqueOrThrow({
          where: { key: `wallet:${SEED_USER_ID}:NGN` },
        })
      ).balance.toFixed(2),
    ).toBe('200000.00');
    vi.spyOn(provider, 'verify').mockResolvedValue({
      id: 'flutterwave:9013',
      reference: `bonde-billing-${external}`,
      amount: checkoutQuote('72000.00').totalToSend,
      settledAmount: '72000.00',
      currency: 'NGN',
      successful: true,
    });
    await ctx.http.post(`/billing/orders/${external}/reconcile`).send({}).expect(201);
    expect((await ctx.http.get('/billing/summary').expect(200)).body).toMatchObject({
      billingInterval: 'ANNUAL',
      renewalMethod: 'EXTERNAL_MANUAL',
      cancelAtPeriodEnd: true,
      credits: { plan: 100 },
    });
  });
  it('rolls back a wallet subscription when its future allowance deadline cannot be published', async () => {
    const id = await order('premium-annual');
    const jobs = ctx.app.get(QueueJobs);
    vi.spyOn(jobs, 'enabled', 'get').mockReturnValue(true);
    vi.spyOn(jobs, 'kick').mockResolvedValue();
    vi.spyOn(jobs, 'schedule').mockRejectedValue(new Error('test queue outage'));
    await ctx.http
      .post(`/billing/orders/${id}/confirm`)
      .send({ passcode: '1234', acceptedPaymentAmount: quotes.get(id) })
      .expect(500);
    expect(
      (
        await ctx.prisma.financeAccount.findUniqueOrThrow({
          where: { key: `wallet:${SEED_USER_ID}:NGN` },
        })
      ).balance.toFixed(2),
    ).toBe('200000.00');
    expect(await ctx.prisma.financeJournal.count({ where: { reference: `billing:${id}` } })).toBe(
      0,
    );
    expect(
      (await ctx.prisma.profile.findUniqueOrThrow({ where: { id: SEED_USER_ID } })).cardPlan,
    ).toBe('FREE');
  });
  it('checks file ownership, actual format and binding before sending attachments to the agent', async () => {
    const storage = ctx.app.get(StorageService);
    vi.spyOn(storage, 'signUploadUrl').mockImplementation(async (_, path) => ({
      bucket: 'bonde-chat-files',
      path,
      method: 'PUT',
      uploadUrl: 'https://storage.example/upload',
      headers: {},
      expiresIn: 600,
    }));
    vi.spyOn(storage, 'readBounded').mockResolvedValue(Buffer.from('%PDF-test'));
    vi.spyOn(storage, 'signDownloadUrl').mockResolvedValue({
      bucket: 'bonde-chat-files',
      path: 'owned',
      signedUrl: 'https://storage.example/private-signed',
      expiresIn: 600,
    });
    const upload = await ctx.http
      .post(`/chats/${SEED_CHAT_ID}/files/upload-url`)
      .send({ name: 'receipt.pdf', contentType: 'application/pdf', size: 9 })
      .expect(201);
    await ctx.http
      .post(`/chats/${SEED_CHAT_ID}/files/${upload.body.id}/complete`)
      .send({})
      .expect(201);
    ctx.setPrincipal({ userId: SEED_OTHER_ID });
    await ctx.http.get(`/chats/${SEED_CHAT_ID}/files/${upload.body.id}/download-url`).expect(404);
    await ctx.http
      .get('/storage/signed-url')
      .query({ bucket: 'bonde-chat-files', path: upload.body.path })
      .expect(404);
    ctx.setPrincipal({ userId: SEED_USER_ID });
    const reply = vi
      .spyOn(ctx.app.get(ChatAgent), 'reply')
      .mockResolvedValue({ text: 'Receipt reviewed', items: [] });
    const turn = await ctx.http
      .post(`/chats/${SEED_CHAT_ID}/turns`)
      .send({ content: 'Review this receipt', requestKey: randomUUID(), fileIds: [upload.body.id] })
      .expect(202);
    expect(turn.body.status).toBe('RESERVED');
    expect(reply).not.toHaveBeenCalled();
    await ctx.app.get(ChatWorker).run();
    await vi.waitFor(() => expect(reply).toHaveBeenCalled(), { timeout: 5000 });
    expect(reply.mock.calls[0][0].messages.at(-1)?.files).toMatchObject([
      { contentType: 'application/pdf', url: 'https://storage.example/private-signed' },
    ]);
    const history = (await ctx.http.get(`/chats/${SEED_CHAT_ID}/messages`).expect(200)).body.items;
    expect(history.find((m: { id: string }) => m.id === turn.body.messageId).files).toMatchObject([
      { name: 'receipt.pdf' },
    ]);
    const spoof = await ctx.http
      .post(`/chats/${SEED_CHAT_ID}/files/upload-url`)
      .send({ name: 'spoof.png', contentType: 'image/png', size: 9 })
      .expect(201);
    await ctx.http
      .post(`/chats/${SEED_CHAT_ID}/files/${spoof.body.id}/complete`)
      .send({})
      .expect(400);
  });
  it('transcribes in production without a pricing flag, caches its transcript, and removes private audio on discard', async () => {
    const c = ctx.app.get(ConfigService);
    c.set('nodeEnv', 'production');
    c.set('shopping', {
      ...c.get('shopping'),
      aiEnabled: true,
      openaiKey: 'test-only',
      transcriptionModel: 'gpt-transcribe',
    });
    const storage = ctx.app.get(StorageService);
    const bytes = Buffer.concat([Buffer.from([0, 0, 0, 12]), Buffer.from('ftypM4A ')]);
    vi.spyOn(storage, 'signUploadUrl').mockImplementation(async (_, path) => ({
      bucket: 'bonde-chat-files',
      path,
      method: 'PUT',
      uploadUrl: 'https://storage.example/upload',
      headers: {},
      expiresIn: 600,
    }));
    vi.spyOn(storage, 'readBounded').mockResolvedValue(bytes);
    const remove = vi.spyOn(storage, 'remove').mockResolvedValue();
    const fetcher = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(JSON.stringify({ text: 'Compare data plans' }), { status: 200 }),
      );
    const upload = await ctx.http
      .post(`/chats/${SEED_CHAT_ID}/files/upload-url`)
      .send({ name: 'voice.m4a', contentType: 'audio/mp4', size: bytes.length })
      .expect(201);
    await ctx.http
      .post(`/chats/${SEED_CHAT_ID}/files/${upload.body.id}/complete`)
      .send({})
      .expect(201);
    for (let i = 0; i < 2; i++) {
      const result = await ctx.http
        .post(`/chats/${SEED_CHAT_ID}/files/${upload.body.id}/transcribe`)
        .send({})
        .expect(201);
      expect(result.body.text).toBe('Compare data plans');
    }
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe('https://api.openai.com/v1/audio/transcriptions');
    await ctx.http.delete(`/chats/${SEED_CHAT_ID}/files/${upload.body.id}`).expect(200);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await ctx.prisma.chatFile.count()).toBe(0);
  });
});
