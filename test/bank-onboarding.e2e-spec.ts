import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SafeHavenClient, SudoClient, ProviderError } from '../src/modules/finance/providers.js';
import { OTP_SENDER } from '../src/modules/otp/otp-sender.interface.js';
import { SEED_USER_ID, seedBaseFixtures, truncateAll, type BootedE2EApp } from './e2e-app.js';
import { bootFinanceE2EApp, financeTestEnvironment } from './finance-fixtures.js';

const restore = financeTestEnvironment(5);
afterAll(restore);
const identity = { identityType: 'BVN', identityNumber: '22200000000' };
const legal = {
  ...identity,
  firstName: 'Test',
  lastName: 'User',
  dob: '1990-01-01',
  line1: 'Test street',
  city: 'Lagos',
  state: 'Lagos',
  postalCode: '100001',
};
describe('Safe Haven bank onboarding persists verified evidence without app SMS', () => {
  let ctx: BootedE2EApp;
  let loseBankResponse = false;
  const sms = {
    send: vi.fn(async () => {
      throw new Error('Separate SMS must not be used');
    }),
  };
  const safe = {
    call: vi.fn(async (path: string, _method?: string, body?: Record<string, unknown>) => {
      if (path === '/identity/v2') return { _id: 'identity-1' };
      if (path === '/identity/v2/validate') {
        if (body?.otp !== '123456') throw new ProviderError(true, 400);
        return { _id: 'identity-1' };
      }
      if (path === '/accounts/v2/subaccount') {
        if (loseBankResponse) throw new ProviderError(false, 0);
        return {
          _id: 'bank-1',
          accountNumber: '0000000000',
          accountName: 'Test User',
          externalReference: `bonde:${SEED_USER_ID}`,
        };
      }
      if (path.startsWith('/accounts?'))
        return [
          {
            _id: 'bank-1',
            accountNumber: '0000000000',
            accountName: 'Test User',
            externalReference: `bonde:${SEED_USER_ID}`,
          },
        ];
      throw new Error('Unexpected provider request');
    }),
  };
  const sudo = { call: vi.fn(async () => ({ _id: 'sudo-1' })) };
  beforeEach(async () => {
    vi.clearAllMocks();
    loseBankResponse = false;
    ctx = await bootFinanceE2EApp({
      overrides: [
        { token: SafeHavenClient, useValue: safe },
        { token: SudoClient, useValue: sudo },
        { token: OTP_SENDER, useValue: sms },
      ],
    });
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
    await ctx.prisma.profile.update({
      where: { id: SEED_USER_ID },
      data: { phoneVerified: false },
    });
  });
  afterEach(async () => {
    await ctx?.close();
  });
  it('validates the provider OTP, creates the owned subaccount and then the Sudo cardholder', async () => {
    await ctx.http.post('/finance/identity/cardholder').send(legal).expect(400);
    const started = await ctx.http
      .post('/finance/identity/bank/initiate')
      .send(identity)
      .expect(201);
    await ctx.http
      .post('/finance/identity/bank/complete')
      .send({ ...identity, identityId: started.body.identityId, otp: '123456' })
      .expect(201);
    const bank = await ctx.prisma.financeCustomer.findUniqueOrThrow({
      where: { userId: SEED_USER_ID },
    });
    expect(bank.bankStatus).toBe('READY');
    expect(bank.bankAccountId).toBe('bank-1');
    expect(bank.sudoId).toBeNull();
    const kyc = await ctx.prisma.kycVerification.findUniqueOrThrow({
      where: { userId: SEED_USER_ID },
    });
    expect(kyc.provider).toBe('safe-haven');
    expect(kyc.status).toBe('VERIFIED');
    expect(kyc.bvnHash).toMatch(/^[a-f0-9]{64}$/);
    await ctx.http.post('/finance/identity/cardholder').send(legal).expect(201);
    expect(
      (await ctx.prisma.financeCustomer.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .status,
    ).toBe('READY');
    expect(
      (await ctx.prisma.profile.findUniqueOrThrow({ where: { id: SEED_USER_ID } })).phoneVerified,
    ).toBe(false);
    expect(sms.send).not.toHaveBeenCalled();
  });
  it('rejects a wrong OTP without an account or verified KYC and accepts a corrected OTP', async () => {
    await ctx.http.post('/finance/identity/bank/initiate').send(identity).expect(201);
    await ctx.http
      .post('/finance/identity/bank/complete')
      .send({ ...identity, identityId: 'identity-1', otp: '000000' })
      .expect(400);
    expect(
      await ctx.prisma.kycVerification.findUnique({ where: { userId: SEED_USER_ID } }),
    ).toBeNull();
    expect(
      (await ctx.prisma.financeCustomer.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .bankStatus,
    ).toBe('PENDING');
    expect(safe.call.mock.calls.some(([p]) => p === '/accounts/v2/subaccount')).toBe(false);
    await ctx.http
      .post('/finance/identity/bank/complete')
      .send({ ...identity, identityId: 'identity-1', otp: '123456' })
      .expect(201);
    expect(safe.call.mock.calls.filter(([p]) => p === '/accounts/v2/subaccount')).toHaveLength(1);
    expect(sms.send).not.toHaveBeenCalled();
  });
  it('recovers an uncertain owned subaccount without repeating its creation or changing phone verification', async () => {
    await ctx.http.post('/finance/identity/bank/initiate').send(identity).expect(201);
    loseBankResponse = true;
    await ctx.http
      .post('/finance/identity/bank/complete')
      .send({ ...identity, identityId: 'identity-1', otp: '123456' })
      .expect(503);
    expect(
      (await ctx.prisma.financeCustomer.findUniqueOrThrow({ where: { userId: SEED_USER_ID } }))
        .bankStatus,
    ).toBe('PROCESSING');
    await ctx.http.post('/finance/identity/reconcile').send({}).expect(201);
    const bank = await ctx.prisma.financeCustomer.findUniqueOrThrow({
      where: { userId: SEED_USER_ID },
    });
    expect(bank.bankStatus).toBe('READY');
    expect(bank.bankAccountId).toBe('bank-1');
    expect(safe.call.mock.calls.filter(([p]) => p === '/accounts/v2/subaccount')).toHaveLength(1);
    expect(
      (await ctx.prisma.profile.findUniqueOrThrow({ where: { id: SEED_USER_ID } })).phoneVerified,
    ).toBe(false);
  });
});
