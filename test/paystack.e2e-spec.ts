import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID } from 'node:crypto';
import { PaystackClient } from '../src/modules/finance/paystack.client.js';
import { SudoClient, ProviderError } from '../src/modules/finance/providers.js';
import { FinanceCapabilities } from '../src/modules/finance/finance-capabilities.service.js';
import { FinanceWorker } from '../src/modules/finance/finance-worker.service.js';
import {
  bootFinanceE2EApp,
  financeTestEnvironment,
  seedFinanceFunds,
  executeFinance,
} from './finance-fixtures.js';
import {
  SEED_USER_ID,
  SEED_USER_EMAIL,
  seedBaseFixtures,
  truncateAll,
  type BootedE2EApp,
} from './e2e-app.js';

const restore = financeTestEnvironment(4);
afterAll(restore);
const key = 'sk_test_paystackfixture';
const signingKey = 'whsec_paystackfixture';
const legal = {
  firstName: 'Test',
  lastName: 'User',
  dob: '1990-01-01',
  identityType: 'BVN',
  identityNumber: '22200000000',
  line1: 'Test Street',
  city: 'Lagos',
  state: 'Lagos',
  postalCode: '100001',
};
const setup = { ...legal, accountNumber: '0123456789', bankCode: '044', consent: true };
describe('Paystack banking and Sudo issuing financial boundaries', () => {
  let ctx: BootedE2EApp;
  let call: ReturnType<typeof vi.fn>;
  let transferStatus = 'success',
    loseTransfer = false,
    invalidRecipient = false;
  let payment: Record<string, unknown>;
  let assigned = false;
  const sudo = { call: vi.fn(async () => ({ _id: 'sudo-test-customer' })) };
  const remote = () => ({
    customer_code: 'CUS_fixture',
    first_name: 'Test',
    last_name: 'User',
    identified: true,
    email: SEED_USER_EMAIL,
    domain: 'test',
    dedicated_account: {
      id: 777,
      active: true,
      assigned: true,
      currency: 'NGN',
      account_number: '9990000001',
      account_name: 'Bonde / Test User',
      bank: { name: 'Test Bank', slug: 'test-bank' },
    },
  });
  beforeEach(async () => {
    assigned = false;
    transferStatus = 'success';
    loseTransfer = false;
    invalidRecipient = false;
    ctx = await bootFinanceE2EApp({
      overrides: [
        {
          token: FinanceCapabilities,
          useValue: {
            enabled: true,
            assertEnabled() {},
            assertBanking() {},
            assertCurrency() {},
            view: () => ({ bankingProvider: 'paystack', currencies: { NGN: { enabled: true } } }),
          },
        },
        { token: SudoClient, useValue: sudo },
      ],
    });
    ctx.app.get(ConfigService).set('publicUrl', 'https://api.example.test');
    const config = ctx.app.get(ConfigService).get('finance');
    Object.assign(config, {
      bankingProvider: 'paystack',
      environment: 'sandbox',
      paystackSecretKey: key,
      paystackWebhookSigningSecret: signingKey,
      paystackPreferredBank: 'test-bank',
      paystackDepositFeeBearer: 'business',
    });
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
    payment = {
      id: 9001,
      reference: 'deposit-fixture',
      domain: 'test',
      status: 'success',
      currency: 'NGN',
      amount: 1000000,
      fees: 10000,
      customer: { customer_code: 'CUS_fixture', email: SEED_USER_EMAIL },
      authorization: { channel: 'dedicated_nuban', receiver_bank_account_number: '9990000001' },
    };
    call = vi
      .spyOn(ctx.app.get(PaystackClient), 'call')
      .mockImplementation(async (path: string, _method?: string, value?: unknown) => {
        if (path === '/dedicated_account/assign') {
          assigned = true;
          return {};
        }
        if (path === '/transaction/initialize')
          return { authorization_url: 'https://checkout.paystack.com/fixture' };
        if (path.startsWith('/customer/')) {
          if (path.endsWith(encodeURIComponent(SEED_USER_EMAIL)) && !assigned)
            throw new ProviderError(true, 404);
          return remote();
        }
        if (path.startsWith('/transaction/verify/')) return payment;
        if (path.startsWith('/bank/resolve'))
          return { account_name: 'Test Recipient', account_number: '0123456789' };
        if (path === '/transferrecipient') return { recipient_code: 'RCP_fixture' };
        if (path === '/transfer') {
          if (loseTransfer) throw new ProviderError(false, 0);
          return {
            transfer_code: 'TRF_fixture',
            reference: (value as Record<string, unknown>).reference,
          };
        }
        if (path.startsWith('/transfer/verify/'))
          return {
            reference: path.split('/').at(-1),
            domain: 'test',
            currency: 'NGN',
            source: 'balance',
            amount: 1000000,
            status: transferStatus,
            fee: 7500,
            recipient: {
              recipient_code: 'RCP_fixture',
              details: {
                account_number: invalidRecipient ? '0000000000' : '0123456789',
                bank_code: '044',
              },
            },
          };
        throw new Error(`Unexpected fake provider endpoint: ${path}`);
      });
  });
  afterEach(async () => {
    await ctx?.close();
    vi.restoreAllMocks();
  });
  function webhook(event: string, data: Record<string, unknown>, signature?: string) {
    const body = JSON.stringify({ event, data });
    const time = Math.floor(Date.now() / 1000);
    return ctx.raw
      .post('/finance/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set(
        'paystack-signature',
        signature ??
          `t=${time},v1=whk_fixture:${createHmac('sha512', signingKey).update(`${time}.`).update(body).digest('hex')}`,
      )
      .send(body);
  }
  async function ready() {
    await ctx.http.post('/finance/identity/bank/paystack').send(setup).expect(201);
    await webhook('customeridentification.success', { customer_code: 'CUS_fixture' }).expect(200);
  }
  async function wallet() {
    return (
      (
        await ctx.prisma.financeAccount.findUnique({ where: { key: `wallet:${SEED_USER_ID}:NGN` } })
      )?.balance.toFixed(2) ?? '0.00'
    );
  }
  it('accepts modern signed pings and rejects stale or downgraded delivery before financial work', async () => {
    await webhook('ping', {}).expect(200);
    const body = JSON.stringify({ event: 'ping', data: {} });
    const old = Math.floor(Date.now() / 1000) - 301;
    await ctx.raw
      .post('/finance/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set(
        'paystack-signature',
        `t=${old},v1=whk_fixture:${createHmac('sha512', signingKey).update(`${old}.`).update(body).digest('hex')}`,
      )
      .set('x-paystack-signature', createHmac('sha512', key).update(body).digest('hex'))
      .send(body)
      .expect(401);
    await ctx.raw
      .post('/finance/webhooks/paystack')
      .set('Content-Type', 'application/json')
      .set('x-paystack-signature', createHmac('sha512', key).update(body).digest('hex'))
      .send(body)
      .expect(401);
    expect(await ctx.prisma.financeInbox.count()).toBe(0);
    expect(await ctx.prisma.financeJournal.count()).toBe(0);
  });
  it('requires authentication and explicit consent before provider calls', async () => {
    await ctx.raw.post('/finance/identity/bank/paystack').send(setup).expect(401);
    await ctx.http
      .post('/finance/identity/bank/paystack')
      .send({ ...setup, consent: false })
      .expect(400);
    expect(call).not.toHaveBeenCalled();
  });
  it('binds provider-approved identity to Sudo and stores no raw BVN', async () => {
    await ctx.http.post('/finance/identity/bank/paystack').send(setup).expect(201);
    await ctx.http.post('/finance/identity/cardholder').send(legal).expect(400);
    await webhook('customeridentification.success', { customer_code: 'CUS_fixture' }).expect(200);
    const kyc = await ctx.prisma.kycVerification.findUniqueOrThrow({
      where: { userId: SEED_USER_ID },
    });
    expect(kyc.status).toBe('VERIFIED');
    expect(JSON.stringify(kyc)).not.toContain(legal.identityNumber);
    await ctx.http
      .post('/finance/identity/cardholder')
      .send({ ...legal, identityNumber: '33300000000' })
      .expect(400);
    await ctx.http
      .post('/finance/identity/cardholder')
      .send({ ...legal, firstName: 'Someone' })
      .expect(400);
    await ctx.http.post('/finance/identity/cardholder').send(legal).expect(201);
    expect(
      (await ctx.prisma.financeCustomer.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .status,
    ).toBe('READY');
  });
  it('does not repeat provisioning or infer KYC approval from an existing DVA', async () => {
    await ctx.http.post('/finance/identity/bank/paystack').send(setup).expect(201);
    await ctx.http.post('/finance/identity/bank/paystack').send(setup).expect(409);
    await ctx.http.post('/finance/identity/reconcile').send({}).expect(201);
    expect(
      (await ctx.prisma.financeCustomer.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .bankStatus,
    ).toBe('PROCESSING');
    expect(
      call.mock.calls.filter((args: unknown[]) => args[0] === '/dedicated_account/assign'),
    ).toHaveLength(1);
  });
  it('rejects unsigned events before financial or provider work', async () => {
    await webhook('charge.success', { reference: 'deposit-fixture' }, '0'.repeat(128)).expect(401);
    expect(call).not.toHaveBeenCalled();
    expect(await wallet()).toBe('0.00');
  });
  it('credits concurrent duplicate deposits once with balanced fee accounting', async () => {
    await ready();
    await Promise.all(
      Array.from({ length: 4 }, () =>
        webhook('charge.success', { reference: 'deposit-fixture' }).expect(200),
      ),
    );
    expect(await wallet()).toBe('10000.00');
    expect(
      await ctx.prisma.financeJournal.count({ where: { reference: 'paystack:deposit:9001' } }),
    ).toBe(1);
    const lines = await ctx.prisma.financeEntry.findMany({
      where: { journal: { reference: 'paystack:deposit:9001' } },
    });
    expect(lines.reduce((sum, line) => sum + Number(line.amount), 0)).toBe(0);
  });
  it('can deduct only the verified provider deposit fee when configured', async () => {
    await ready();
    ctx.app.get(ConfigService).get('finance').paystackDepositFeeBearer = 'customer';
    await webhook('charge.success', { reference: 'deposit-fixture' }).expect(200);
    expect(await wallet()).toBe('9900.00');
  });
  it.each([
    { domain: 'live' },
    { currency: 'USD' },
    { status: 'pending' },
    { amount: 100.5 },
    { fees: 1000001 },
    { customer: { customer_code: 'CUS_other' } },
    { authorization: { channel: 'dedicated_nuban', receiver_bank_account_number: '0000000000' } },
    { authorization: { channel: 'card', receiver_bank_account_number: '9990000001' } },
  ])('rejects mismatched or invalid verified deposits %j', async (override) => {
    await ready();
    Object.assign(payment, override);
    await webhook('charge.success', { reference: 'deposit-fixture' });
    expect(await wallet()).toBe('0.00');
  });
  it('settles withdrawal and restores principal once on duplicate reversal callbacks', async () => {
    await seedFinanceFunds(ctx, '20000.00');
    const result = await executeFinance(ctx, {
      kind: 'WITHDRAW',
      amount: '10000.00',
      fee: '75.00',
      bankCode: '044',
      accountNumber: '0123456789',
      accountName: 'Test Recipient',
    });
    expect(result.status).toBe(201);
    expect(result.body.status).toBe('SUCCEEDED');
    expect(await wallet()).toBe('9925.00');
    transferStatus = 'reversed';
    await webhook('transfer.reversed', { reference: result.body.id }).expect(200);
    await webhook('transfer.reversed', { reference: result.body.id }).expect(200);
    expect(await wallet()).toBe('19925.00');
  });
  it('holds funds after a lost transfer response and recovers without another transfer POST', async () => {
    await seedFinanceFunds(ctx, '20000.00');
    loseTransfer = true;
    const result = await executeFinance(ctx, {
      kind: 'WITHDRAW',
      amount: '10000.00',
      fee: '75.00',
      bankCode: '044',
      accountNumber: '0123456789',
      accountName: 'Test Recipient',
    });
    expect(result.body.status).toBe('UNKNOWN');
    expect(await wallet()).toBe('9925.00');
    await ctx.app.get(FinanceWorker).reconcilePaystackWithdrawal(result.body.id);
    expect(
      (await ctx.prisma.financeOperation.findUniqueOrThrow({ where: { id: result.body.id } }))
        .status,
    ).toBe('SUCCEEDED');
    expect(call.mock.calls.filter((args: unknown[]) => args[0] === '/transfer')).toHaveLength(1);
  });
  it('does not finalize a payout to a mismatched recipient', async () => {
    await seedFinanceFunds(ctx, '20000.00');
    invalidRecipient = true;
    const result = await executeFinance(ctx, {
      kind: 'WITHDRAW',
      amount: '10000.00',
      fee: '75.00',
      bankCode: '044',
      accountNumber: '0123456789',
      accountName: 'Test Recipient',
    });
    expect(result.body.status).toBe('UNKNOWN');
    expect(
      await ctx.prisma.financeJournal.count({ where: { reference: `payout:${result.body.id}` } }),
    ).toBe(0);
  });
  it('refuses a stale withdrawal fee before issuing a passcode proof', async () => {
    await seedFinanceFunds(ctx);
    await ctx.http
      .post('/finance/proof')
      .send({
        passcode: '1234',
        command: {
          kind: 'WITHDRAW',
          currency: 'NGN',
          amount: '10000.00',
          fee: '25.00',
          bankCode: '044',
          accountNumber: '0123456789',
        },
      })
      .expect(409);
  });
  async function checkoutOrder() {
    await seedFinanceFunds(ctx, '20000.00');
    const response = await ctx.http
      .post('/billing/orders')
      .send({
        productId: 'starter-10',
        paymentMethod: 'BANK_TRANSFER',
        idempotencyKey: randomUUID(),
      })
      .expect(201);
    const id = response.body.id as string;
    const opened = await ctx.http
      .post(`/billing/orders/${id}/confirm`)
      .send({ passcode: '1234' })
      .expect(201);
    expect(opened.body.checkout.provider).toBe('paystack');
    payment = {
      ...payment,
      id: 9010,
      reference: `bonde-billing-${id}`,
      amount: 500000,
      channel: 'bank_transfer',
    };
    return id;
  }
  it('reopens the same hosted checkout without another initialize POST', async () => {
    const id = await checkoutOrder();
    await ctx.http.post(`/billing/orders/${id}/confirm`).send({ passcode: '1234' }).expect(201);
    expect(
      call.mock.calls.filter((args: unknown[]) => args[0] === '/transaction/initialize'),
    ).toHaveLength(1);
  });
  it('grants a hosted purchase once across callback/reconcile races without crediting or debiting the wallet', async () => {
    const id = await checkoutOrder();
    await Promise.all([
      webhook('charge.success', { reference: payment.reference }).expect(200),
      ctx.http.post(`/billing/orders/${id}/reconcile`).send({}).expect(201),
    ]);
    expect((await ctx.prisma.billingOrder.findUniqueOrThrow({ where: { id } })).status).toBe(
      'SUCCESS',
    );
    expect(await wallet()).toBe('20000.00');
    expect(await ctx.prisma.financeJournal.count({ where: { reference: `billing:${id}` } })).toBe(
      1,
    );
    expect(
      await ctx.prisma.financeJournal.count({ where: { reference: 'paystack:deposit:9010' } }),
    ).toBe(0);
  });
  it('does not grant a hosted purchase when provider amount differs from the quote', async () => {
    const id = await checkoutOrder();
    payment.amount = 100;
    await ctx.http.post(`/billing/orders/${id}/reconcile`).send({}).expect(409);
    expect((await ctx.prisma.billingOrder.findUniqueOrThrow({ where: { id } })).status).toBe(
      'PENDING',
    );
  });
  it('freezes financial outflows for a verified deposit dispute and retains review evidence', async () => {
    await ready();
    await webhook('charge.success', { reference: 'deposit-fixture' }).expect(200);
    await webhook('charge.dispute.create', {
      transaction: { reference: 'deposit-fixture' },
    }).expect(200);
    expect(
      (await ctx.prisma.account.findUniqueOrThrow({ where: { userId: SEED_USER_ID } })).isActive,
    ).toBe(false);
    expect(
      await ctx.prisma.financeInbox.count({
        where: {
          provider: 'paystack',
          status: 'REVIEW',
          errorCode: 'PAYSTACK_FUNDS_REVIEW_REQUIRED',
        },
      }),
    ).toBe(1);
    expect(await wallet()).toBe('10000.00');
  });
  it('retires the identity OTP endpoints and exposes an empty service catalog', async () => {
    await ctx.http.post('/finance/identity/bank/initiate').send({}).expect(404);
    await ctx.http.post('/finance/identity/bank/complete').send({}).expect(404);
    const catalog = await ctx.http.get('/finance/services/catalog').expect(200);
    expect(catalog.body).toEqual([]);
  });
  it('never displays a retired deposit account as a current funding destination', async () => {
    await ctx.prisma.financeCustomer.create({
      data: {
        userId: SEED_USER_ID,
        bankingProvider: 'legacy',
        bankStatus: 'READY',
        status: 'READY',
        bankAccountId: 'old-account',
        bankAccountNumber: '8888888888',
      },
    });
    const overview = await ctx.http.get('/finance/overview').expect(200);
    expect(overview.body.customer.bankStatus).toBe('REVIEW');
    expect(overview.body.customer.bankAccountNumber).toBeNull();
    await ctx.http.get('/wallet/deposit-account').expect(400);
    const account = await ctx.http.get('/account').expect(200);
    expect(account.body.accountNumber).toBe('');
  });
  it('projects provider-confirmed Paystack KYC without marking the contact phone verified', async () => {
    await ready();
    const profile = await ctx.http.get('/profile').expect(200);
    expect(profile.body.identityVerified).toBe(true);
    expect(profile.body.bvnVerified).toBe(true);
    expect(profile.body.ninVerified).toBe(false);
  });
});
