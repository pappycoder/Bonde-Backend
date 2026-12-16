import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { createHmac, randomUUID } from 'node:crypto';
import { ServiceProviderClient } from '../src/modules/finance/service-provider.client.js';
import { FlutterwaveClient } from '../src/modules/finance/flutterwave.client.js';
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
const key = 'FLWSECK_TEST-flutterwavefixture-X';
const signingKey = 'whsec_flutterwavefixture';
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
describe('Flutterwave banking and Sudo issuing financial boundaries', () => {
  let ctx: BootedE2EApp;
  let call: ReturnType<typeof vi.fn>;
  let transferStatus = 'SUCCESSFUL',
    loseTransfer = false,
    invalidRecipient = false;
  let payment: Record<string, unknown>;
  let consentComplete = false;
  const sudo = { call: vi.fn(async () => ({ _id: 'sudo-test-customer' })) };
  beforeEach(async () => {
    consentComplete = false;
    transferStatus = 'SUCCESSFUL';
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
            view: () => ({
              bankingProvider: 'flutterwave',
              currencies: { NGN: { enabled: true } },
            }),
          },
        },
        { token: SudoClient, useValue: sudo },
      ],
    });
    ctx.app.get(ConfigService).set('publicUrl', 'https://api.example.test');
    const config = ctx.app.get(ConfigService).get('finance');
    Object.assign(config, {
      bankingProvider: 'flutterwave',
      environment: 'sandbox',
      flutterwaveSecretKey: key,
      flutterwaveWebhookSigningSecret: signingKey,
      flutterwavePreferredBank: '090567',
      flutterwaveDepositFeeBearer: 'business',
    });
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
    payment = {
      id: 9001,
      flw_ref: 'FLW-fixture-9001',
      tx_ref: `bonde-wallet-${SEED_USER_ID}`,
      status: 'successful',
      currency: 'NGN',
      amount: 10000,
      app_fee: 100,
      merchant_fee: 0,
      payment_type: 'bank_transfer',
      customer: { email: SEED_USER_EMAIL },
    };
    call = vi
      .spyOn(ctx.app.get(FlutterwaveClient), 'call')
      .mockImplementation(async (path: string) => {
        if (path === '/bvn/verifications')
          return {
            reference: 'BVN_fixture',
            url: 'https://nibss-bvn-consent-management.myflutterwave.com/cms/fixture',
          };
        if (path === '/bvn/verifications/BVN_fixture')
          return {
            reference: 'BVN_fixture',
            status: consentComplete ? 'COMPLETED' : 'PENDING',
            bvn_data: {
              bvn: legal.identityNumber,
              firstName: legal.firstName,
              surname: legal.lastName,
              dateOfBirth: legal.dob,
            },
          };
        if (path === '/virtual-account-numbers') {
          return {
            order_ref: 'VA_fixture',
            account_number: '9990000001',
            bank_name: 'Flutterwave MFB',
          };
        }
        if (path === '/payments')
          return { link: 'https://checkout.flutterwave.com/v3/hosted/pay/fixture' };
        if (path.startsWith('/transactions/')) return payment;
        if (path === '/accounts/resolve')
          return { account_name: 'Test Recipient', account_number: '0123456789' };
        if (path.startsWith('/transfers/fee')) return [{ currency: 'NGN', fee: 75 }];
        if (path === '/transfers') {
          if (loseTransfer) throw new ProviderError(false, 0);
          return { id: 1234 };
        }
        if (path.startsWith('/transfers?'))
          return [
            {
              reference: decodeURIComponent(path.split('reference=')[1]),
              currency: 'NGN',
              debit_currency: 'NGN',
              amount: 10000,
              status: transferStatus,
              fee: 75,
              account_number: invalidRecipient ? '0000000000' : '0123456789',
              bank_code: '044',
            },
          ];
        throw new Error(`Unexpected fake provider endpoint: ${path}`);
      });
  });
  afterEach(async () => {
    await ctx?.close();
    vi.restoreAllMocks();
  });
  function webhook(event: string, data: Record<string, unknown>, signature?: string) {
    const body = JSON.stringify({ event, data });
    return ctx.raw
      .post('/finance/webhooks/flutterwave')
      .set('Content-Type', 'application/json')
      .set(
        'flutterwave-signature',
        signature ?? createHmac('sha256', signingKey).update(body).digest('base64'),
      )
      .send(body);
  }
  async function ready() {
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(201);
    consentComplete = true;
    await ctx.http.post('/finance/identity/reconcile').send({}).expect(201);
  }
  async function wallet() {
    return (
      (
        await ctx.prisma.financeAccount.findUnique({ where: { key: `wallet:${SEED_USER_ID}:NGN` } })
      )?.balance.toFixed(2) ?? '0.00'
    );
  }
  it('rejects invalid signed delivery even when a valid legacy hash is supplied', async () => {
    await webhook('ping', {}).expect(200);
    await ctx.raw
      .post('/finance/webhooks/flutterwave')
      .set('verif-hash', signingKey)
      .set('flutterwave-signature', 'invalid')
      .send({ event: 'ping', data: {} })
      .expect(401);
    expect(await ctx.prisma.financeInbox.count()).toBe(0);
  });
  it('provides a neutral public bank return page without granting verification', async () => {
    const result = await ctx.raw.get('/finance/identity/bank/return?status=successful').expect(200);
    expect(result.headers['content-type']).toContain('text/html');
    expect(result.headers['cache-control']).toBe('no-store');
    expect(result.text).toContain('check your bank verification status');
    expect(await ctx.prisma.financeCustomer.count()).toBe(0);
  });
  it('isolates consent retrieval from other users', async () => {
    const otherId = randomUUID();
    await ctx.prisma.profile.create({
      data: {
        id: otherId,
        email: 'other-bank-local@example.test',
        fullName: 'Local fixture',
        emailVerified: true,
      },
    });
    await ctx.prisma.financeCustomer.create({
      data: {
        userId: otherId,
        bankStatus: 'PROCESSING',
        bankingProvider: 'flutterwave',
        flutterwaveCustomerCode: 'other-provider-reference',
        identityRef: 'other-attempt',
      },
    });
    await ctx.prisma.kycVerification.create({
      data: {
        id: randomUUID(),
        userId: otherId,
        provider: 'flutterwave',
        status: 'PENDING',
        providerRef: { bankIdentityId: 'other-attempt', consentUrlEnc: 'never-visible' },
      },
    });
    const result = await ctx.http.get('/finance/identity/bank/consent').expect(200);
    expect(result.body).toEqual({ processing: false });
  });
  it('accepts concurrent setup only once', async () => {
    const results = await Promise.all([
      ctx.http.post('/finance/identity/bank/flutterwave').send(setup),
      ctx.http.post('/finance/identity/bank/flutterwave').send(setup),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(
      call.mock.calls.filter((args: unknown[]) => args[0] === '/bvn/verifications'),
    ).toHaveLength(1);
  });
  it.each([
    [{ dob: '31/01/1990' }, 'Use YYYY-MM-DD for your date of birth'],
    [{ identityNumber: '12345678' }, 'Your identity number must contain exactly 11 digits'],
  ])('explains invalid identity fields without regex jargon: %j', async (invalid, message) => {
    const result = await ctx.http
      .post('/finance/identity/bank/flutterwave')
      .send({ ...setup, ...invalid })
      .expect(400);
    expect(JSON.stringify(result.body)).toContain(message);
    expect(JSON.stringify(result.body)).not.toContain('regular expression');
    expect(call).not.toHaveBeenCalled();
    expect(await ctx.prisma.financeCustomer.count()).toBe(0);
  });
  it('requires authentication and explicit consent before provider calls', async () => {
    await ctx.raw.post('/finance/identity/bank/flutterwave').send(setup).expect(401);
    await ctx.http
      .post('/finance/identity/bank/flutterwave')
      .send({ ...setup, consent: false })
      .expect(400);
    expect(call).not.toHaveBeenCalled();
  });
  it('restores retry after a definite initiation rejection without granting verification', async () => {
    call.mockRejectedValueOnce(new ProviderError(true, 400));
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(503);
    const customer = await ctx.prisma.financeCustomer.findUniqueOrThrow({
      where: { userId: SEED_USER_ID },
    });
    expect(customer.bankStatus).toBe('PENDING');
    expect(customer.identityRef).toBeNull();
    expect(customer.identityHash).toBeNull();
    expect(
      (await ctx.prisma.kycVerification.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .status,
    ).toBe('PENDING');
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(201);
  });
  it('requires review after an unknown initiation outcome and never sends another POST', async () => {
    call.mockRejectedValueOnce(new ProviderError(false, 0));
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(503);
    expect(
      (await ctx.prisma.financeCustomer.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .bankStatus,
    ).toBe('REVIEW');
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(409);
    expect(call).toHaveBeenCalledTimes(1);
  });
  it('retains consent encrypted for its owner and clears it after verified completion', async () => {
    await ctx.raw.get('/finance/identity/bank/consent').expect(401);
    const initial = await ctx.http
      .post('/finance/identity/bank/flutterwave')
      .send(setup)
      .expect(201);
    const consent = await ctx.http.get('/finance/identity/bank/consent').expect(200);
    expect(consent.headers['cache-control']).toBe('no-store');
    expect(consent.body.consentUrl).toBe(initial.body.consentUrl);
    const kyc = await ctx.prisma.kycVerification.findUniqueOrThrow({
      where: { userId: SEED_USER_ID },
    });
    expect(JSON.stringify(kyc)).not.toContain(initial.body.consentUrl);
    expect((kyc.providerRef as Record<string, unknown>).consentUrlEnc).toMatch(/^enc::/);
    consentComplete = true;
    await ctx.http.post('/finance/identity/reconcile').send({}).expect(201);
    const complete = await ctx.http.get('/finance/identity/bank/consent').expect(200);
    expect(complete.body.consentUrl).toBeUndefined();
    expect(
      (await ctx.prisma.kycVerification.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .providerRef,
    ).not.toHaveProperty('consentUrlEnc');
  });
  it.each([
    'https://evil.example/consent',
    'https://user@myflutterwave.com/consent',
    'https://myflutterwave.com:8443/consent',
    'http://myflutterwave.com/consent',
  ])('never exposes an untrusted provider consent URL: %s', async (url) => {
    call.mockResolvedValueOnce({ reference: 'unsafe', url });
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(503);
    const consent = await ctx.http.get('/finance/identity/bank/consent').expect(200);
    expect(consent.body.consentUrl).toBeUndefined();
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(409);
    expect(call).toHaveBeenCalledTimes(1);
  });
  it('binds provider-approved identity to Sudo and stores no raw BVN', async () => {
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(201);
    await ctx.http.post('/finance/identity/cardholder').send(legal).expect(400);
    consentComplete = true;
    await ctx.http.post('/finance/identity/reconcile').send({}).expect(201);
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
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(201);
    await ctx.http.post('/finance/identity/bank/flutterwave').send(setup).expect(409);
    await ctx.http.post('/finance/identity/reconcile').send({}).expect(201);
    expect(
      (await ctx.prisma.financeCustomer.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .bankStatus,
    ).toBe('PROCESSING');
    expect(
      call.mock.calls.filter((args: unknown[]) => args[0] === '/bvn/verifications'),
    ).toHaveLength(1);
  });
  it('rejects unsigned events before financial or provider work', async () => {
    await webhook(
      'charge.completed',
      { id: 9001, tx_ref: `bonde-wallet-${SEED_USER_ID}` },
      '0'.repeat(128),
    ).expect(401);
    expect(call).not.toHaveBeenCalled();
    expect(await wallet()).toBe('0.00');
  });
  it('verifies flat legacy bank-transfer notifications and deduplicates modern retries', async () => {
    await ready();
    const payload = JSON.stringify({
      'event.type': 'BANK_TRANSFER_TRANSACTION',
      id: 9001,
      txRef: `bonde-wallet-${SEED_USER_ID}`,
      amount: 999999,
      status: 'successful',
    });
    await ctx.raw
      .post('/finance/webhooks/flutterwave')
      .set('Content-Type', 'application/json')
      .set(
        'flutterwave-signature',
        createHmac('sha256', signingKey).update(payload).digest('base64'),
      )
      .send(payload)
      .expect(200);
    await webhook('charge.completed', { id: 9001, tx_ref: `bonde-wallet-${SEED_USER_ID}` }).expect(
      200,
    );
    expect(await wallet()).toBe('10000.00');
    expect(call).toHaveBeenCalledWith('/transactions/9001/verify');
    expect(
      await ctx.prisma.financeJournal.count({ where: { reference: 'flutterwave:deposit:9001' } }),
    ).toBe(1);
  });
  it('credits concurrent duplicate deposits once with balanced fee accounting', async () => {
    await ready();
    await Promise.all(
      Array.from({ length: 4 }, () =>
        webhook('charge.completed', { id: 9001, tx_ref: `bonde-wallet-${SEED_USER_ID}` }).expect(
          200,
        ),
      ),
    );
    expect(await wallet()).toBe('10000.00');
    expect(
      await ctx.prisma.financeJournal.count({ where: { reference: 'flutterwave:deposit:9001' } }),
    ).toBe(1);
    const lines = await ctx.prisma.financeEntry.findMany({
      where: { journal: { reference: 'flutterwave:deposit:9001' } },
    });
    expect(lines.reduce((sum, line) => sum + Number(line.amount), 0)).toBe(0);
  });
  it('can deduct only the verified provider deposit fee when configured', async () => {
    await ready();
    ctx.app.get(ConfigService).get('finance').flutterwaveDepositFeeBearer = 'customer';
    await webhook('charge.completed', { id: 9001, tx_ref: `bonde-wallet-${SEED_USER_ID}` }).expect(
      200,
    );
    expect(await wallet()).toBe('9900.00');
  });
  it('credits separate transfers to the same permanent-account reference and deduplicates each provider transaction', async () => {
    await ready();
    const first = { ...payment };
    const second = { ...payment, id: 9002, flw_ref: 'FLW-fixture-9002', amount: 2500, app_fee: 25 };
    const original = call.getMockImplementation() as (
      path: string,
      ...args: unknown[]
    ) => Promise<unknown>;
    call.mockImplementation(async (path: string, ...args: unknown[]) => {
      if (path === '/transactions/9001/verify') return first;
      if (path === '/transactions/9002/verify') return second;
      return original(path, ...args);
    });
    const tx_ref = `bonde-wallet-${SEED_USER_ID}`;
    await webhook('charge.completed', { id: 9001, tx_ref }).expect(200);
    await webhook('charge.completed', { id: 9002, tx_ref }).expect(200);
    await Promise.all([
      webhook('charge.completed', { id: 9001, tx_ref }).expect(200),
      webhook('charge.completed', { id: 9002, tx_ref }).expect(200),
    ]);
    expect(await wallet()).toBe('12500.00');
    for (const id of [9001, 9002]) {
      const reference = `flutterwave:deposit:${id}`;
      expect(await ctx.prisma.financeJournal.count({ where: { reference } })).toBe(1);
      const entries = await ctx.prisma.financeEntry.findMany({ where: { journal: { reference } } });
      expect(entries.reduce((sum, line) => sum + Number(line.amount), 0)).toBe(0);
    }
  });
  it.each([
    { currency: 'USD' },
    { status: 'pending' },
    { amount: '100.001' },
    { app_fee: 10001 },
    { customer: { email: 'other@example.test' } },
    { payment_type: 'card' },
    { tx_ref: 'bonde-billing-other' },
  ])('rejects mismatched or invalid verified deposits %j', async (override) => {
    await ready();
    Object.assign(payment, override);
    await webhook('charge.completed', { id: 9001, tx_ref: `bonde-wallet-${SEED_USER_ID}` });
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
    transferStatus = 'REVERSED';
    await webhook('transfer.completed', { reference: result.body.id }).expect(200);
    await webhook('transfer.completed', { reference: result.body.id }).expect(200);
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
    await ctx.app.get(FinanceWorker).reconcileFlutterwaveWithdrawal(result.body.id);
    expect(
      (await ctx.prisma.financeOperation.findUniqueOrThrow({ where: { id: result.body.id } }))
        .status,
    ).toBe('SUCCEEDED');
    expect(call.mock.calls.filter((args: unknown[]) => args[0] === '/transfers')).toHaveLength(1);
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
    expect(opened.body.checkout.provider).toBe('flutterwave');
    payment = {
      ...payment,
      id: 9010,
      tx_ref: `bonde-billing-${id}`,
      amount: 5000,
      channel: 'bank_transfer',
    };
    return id;
  }
  it('reopens the same hosted checkout without another initialize POST', async () => {
    const id = await checkoutOrder();
    await ctx.http.post(`/billing/orders/${id}/confirm`).send({ passcode: '1234' }).expect(201);
    expect(call.mock.calls.filter((args: unknown[]) => args[0] === '/payments')).toHaveLength(1);
  });
  it('grants a hosted purchase once across callback/reconcile races without crediting or debiting the wallet', async () => {
    const id = await checkoutOrder();
    await Promise.all([
      webhook('charge.completed', { tx_ref: payment.tx_ref, id: payment.id }).expect(200),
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
      await ctx.prisma.financeJournal.count({ where: { reference: 'flutterwave:deposit:9010' } }),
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
  it('retires identity OTP endpoints while exposing the configured native bill catalog', async () => {
    await ctx.http.post('/finance/identity/bank/initiate').send({}).expect(404);
    await ctx.http.post('/finance/identity/bank/complete').send({}).expect(404);
    const billers = [{ id: 'flw:AIRTIME:BIL099', name: 'MTN', category: 'AIRTIME' }];
    vi.spyOn(ctx.app.get(ServiceProviderClient), 'catalog').mockResolvedValue(billers);
    const catalog = await ctx.http.get('/finance/services/catalog').expect(200);
    expect(catalog.body).toEqual(billers);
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
  it('projects provider-confirmed Flutterwave KYC without marking the contact phone verified', async () => {
    await ready();
    const profile = await ctx.http.get('/profile').expect(200);
    expect(profile.body.identityVerified).toBe(true);
    expect(profile.body.bvnVerified).toBe(true);
    expect(profile.body.ninVerified).toBe(false);
  });
});
