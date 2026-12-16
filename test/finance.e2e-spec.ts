import { ConfigService } from '@nestjs/config';
import { FinanceService } from '../src/modules/finance/finance.service.js';
import type { AppConfig } from '../src/config/configuration.js';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SEED_USER_ID,
  SEED_CARD_ID,
  seedBaseFixtures,
  truncateAll,
  type BootedE2EApp,
} from './e2e-app.js';
import { bootFinanceE2EApp, seedFinanceFunds, financeTestEnvironment } from './finance-fixtures.js';
const restoreEnvironment = financeTestEnvironment(7);
afterAll(restoreEnvironment);

describe('Existing screens through canonical finance commands', () => {
  let ctx: BootedE2EApp;
  beforeEach(async () => {
    ctx = await bootFinanceE2EApp();
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
    await seedFinanceFunds(ctx);
  });
  afterEach(async () => {
    await ctx.close();
  });
  const command = (kind = 'ALLOCATE', amount = '25.00') => ({
    kind,
    currency: 'NGN',
    amount,
    fee: '0.00',
    cardId: SEED_CARD_ID,
  });
  async function execute(body: object, key: string) {
    const proof = await ctx.http
      .post('/finance/proof')
      .send({ command: body, passcode: '1234' })
      .expect(201);
    return ctx.http
      .post('/finance/operations')
      .set('Idempotency-Key', key)
      .send({ command: body, proof: proof.body.proof });
  }
  it('binds brand selection to proof and durably stores the accepted programme', async () => {
    const config = ctx.app.get<ConfigService<AppConfig, true>>(ConfigService).get('finance');
    const original = config.ngnIssueFee;
    const programme = {
      brand: 'Verve' as const,
      issueFee: '5.00',
      fundingSourceId: config.ngnFundingSourceId,
      settlementId: config.ngnSettlementId,
    };
    config.ngnIssueFee = '5.00';
    try {
      await ctx.prisma.profile.update({
        where: { id: SEED_USER_ID },
        data: { cardPlan: 'PREMIUM' },
      });
      await ctx.prisma.financeCustomer.create({
        data: { userId: SEED_USER_ID, status: 'READY', sudoId: 'test-customer' },
      });
      const finance = ctx.app.get(FinanceService);
      const command = {
        kind: 'ISSUE' as const,
        currency: 'NGN' as const,
        brand: 'Verve' as const,
        amount: '0.00',
        fee: '5.00',
      };
      const proof = await finance.proof(SEED_USER_ID, command, '1234');
      await expect(
        finance.execute(
          SEED_USER_ID,
          { ...command, brand: 'Visa' },
          proof.proof,
          'brand-test-tampered-key',
        ),
      ).rejects.toThrow();
      const operation = await finance.execute(
        SEED_USER_ID,
        command,
        proof.proof,
        'brand-test-original-key',
      );
      const stored = await ctx.prisma.financeOperation.findUniqueOrThrow({
        where: { id: operation.id },
      });
      expect(stored.request).toMatchObject({
        brand: 'Verve',
        issuanceProgramme: programme,
      });
      expect(
        (await ctx.prisma.card.findUniqueOrThrow({ where: { id: operation.cardId! } })).brand,
      ).toBe('Verve');
      const replay = await finance.execute(
        SEED_USER_ID,
        command,
        proof.proof,
        'brand-test-original-key',
      );
      expect(replay.id).toBe(operation.id);
      expect((await finance.wallets(SEED_USER_ID)).find((w) => w.currency === 'NGN')?.balance).toBe(
        '95.00',
      );
    } finally {
      config.ngnIssueFee = original;
    }
  });

  const limitCommand = (limit: string) => ({
    kind: 'FUNDING_LIMIT',
    currency: 'NGN',
    amount: '0.00',
    fee: '0.00',
    fundingLimit: limit,
  });
  it('saves one editable balance ceiling and rejects excess funding without debiting funds', async () => {
    expect((await ctx.http.get('/finance/card-funding-limit').expect(200)).body.limit).toBeNull();
    expect((await execute(limitCommand('50.00'), 'funding-limit-initial-key')).body.status).toBe(
      'SUCCEEDED',
    );
    expect(
      (await execute(command('ALLOCATE', '40.00'), 'funding-limit-forty-key')).body.status,
    ).toBe('SUCCEEDED');
    expect((await execute(command('ALLOCATE', '10.01'), 'funding-limit-excess-key')).status).toBe(
      400,
    );
    expect(
      (await execute(command('ALLOCATE', '10.00'), 'funding-limit-exact-key')).body.status,
    ).toBe('SUCCEEDED');
    expect((await execute(limitCommand('20.00'), 'funding-limit-lower-key')).body.status).toBe(
      'SUCCEEDED',
    );
    expect((await ctx.http.get(`/cards/${SEED_CARD_ID}`).expect(200)).body.balance).toBe('50.00');
    expect(
      (await execute(command('ALLOCATE', '0.01'), 'funding-limit-lowered-block-key')).status,
    ).toBe(400);
    expect((await execute(limitCommand('60.00'), 'funding-limit-raise-key')).body.status).toBe(
      'SUCCEEDED',
    );
    expect(
      (await execute(command('ALLOCATE', '10.00'), 'funding-limit-raised-add-key')).body.status,
    ).toBe('SUCCEEDED');
    expect((await ctx.http.get('/wallet').expect(200)).body.balance).toBe('40.00');
    expect((await ctx.http.get('/finance/card-funding-limit').expect(200)).body).toEqual({
      limit: '60.00',
      currency: 'NGN',
    });
  });
  it('serializes competing top-ups so their combined balance cannot cross the limit', async () => {
    await execute(limitCommand('30.00'), 'funding-limit-race-setting');
    const results = await Promise.all([
      execute(command(), 'funding-limit-race-first'),
      execute(command(), 'funding-limit-race-second'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    expect((await ctx.http.get('/wallet').expect(200)).body.balance).toBe('75.00');
  });
  it('allows funding each card up to the full limit independently', async () => {
    const original = await ctx.prisma.card.findUniqueOrThrow({ where: { id: SEED_CARD_ID } });
    const otherId = '77777777-7777-4777-8777-777777777777';
    await ctx.prisma.card.create({
      data: { ...original, id: otherId, externalReferenceId: 'other-provider-card' },
    });
    await execute(limitCommand('25.00'), 'funding-limit-each-setting');
    expect((await execute(command(), 'funding-limit-each-first')).body.status).toBe('SUCCEEDED');
    expect(
      (await execute({ ...command(), cardId: otherId }, 'funding-limit-each-second')).body.status,
    ).toBe('SUCCEEDED');
    expect((await ctx.http.get('/wallet').expect(200)).body.balance).toBe('50.00');
  });
  it('blocks initial issuance funding and zero-limit top-ups, but allows returning money', async () => {
    await execute(command(), 'funding-limit-before-zero');
    await execute(limitCommand('0.00'), 'funding-limit-zero-setting');
    expect((await execute(command('ALLOCATE', '0.01'), 'funding-limit-zero-block')).status).toBe(
      400,
    );
    expect(
      (await execute(command('RETURN', '5.00'), 'funding-limit-zero-return')).body.status,
    ).toBe('SUCCEEDED');
    const finance = ctx.app.get(FinanceService);
    const issue = {
      kind: 'ISSUE' as const,
      currency: 'NGN' as const,
      amount: '1.00',
      fee: ctx.app.get<ConfigService<AppConfig, true>>(ConfigService).get('finance').ngnIssueFee,
    };
    const proof = await finance.proof(SEED_USER_ID, issue, '1234');
    await expect(
      finance.execute(SEED_USER_ID, issue, proof.proof, 'funding-limit-issue-block'),
    ).rejects.toThrow('card balance limit');
  });
  it('counts pending purchase funds toward the balance ceiling', async () => {
    await execute(command(), 'funding-limit-held-funding');
    await execute(limitCommand('30.00'), 'funding-limit-held-setting');
    await ctx.prisma.financeAuthorization.create({
      data: {
        id: 'limit-held-purchase',
        userId: SEED_USER_ID,
        cardId: SEED_CARD_ID,
        currency: 'NGN',
        amount: '10.00',
        settled: '3.00',
        released: '2.00',
        status: 'HELD',
        merchantId: 'test',
        merchantName: 'Test',
        mcc: '5411',
        responseCode: '00',
      },
    });
    expect((await execute(command('ALLOCATE', '0.01'), 'funding-limit-held-block')).status).toBe(
      400,
    );
  });
  it.each(['-1', '1.001', '1000000000000', 'NaN'])(
    'rejects invalid funding limit %s',
    async (value) => {
      await ctx.http
        .post('/finance/proof')
        .send({ command: limitCommand(value), passcode: '1234' })
        .expect(400);
    },
  );

  it('allocates and returns money while existing wallet/card screens read the same ledger', async () => {
    const result = await execute(command(), 'allocate-key-123456789');
    expect(result.status).toBe(201);
    expect(result.body.status).toBe('SUCCEEDED');
    expect((await ctx.http.get('/wallet').expect(200)).body).toMatchObject({
      balance: '75.00',
      allocated: '25.00',
    });
    expect((await ctx.http.get(`/cards/${SEED_CARD_ID}`).expect(200)).body.balance).toBe('25.00');
    expect((await execute(command('RETURN', '10.00'), 'return-key-123456789')).body.status).toBe(
      'SUCCEEDED',
    );
    expect((await ctx.http.get('/wallet').expect(200)).body).toMatchObject({
      balance: '85.00',
      allocated: '15.00',
    });
  });
  it('allows the initial allocation with top-ups disabled and rejects any later allocation', async () => {
    await ctx.prisma.card.update({
      where: { id: SEED_CARD_ID },
      data: { allowTopUp: false, externalReferenceId: 'provider-card' },
    });
    expect((await execute(command(), 'first-allocation-key-123456')).body.status).toBe('SUCCEEDED');
    const second = await execute(command(), 'second-allocation-key-123456');
    expect(second.status).toBe(400);
    expect((await ctx.http.get('/wallet').expect(200)).body.balance).toBe('75.00');
  });

  it('replays the original operation without a second debit', async () => {
    const key = 'replay-key-123456789';
    const first = await execute(command(), key);
    const second = await execute(command(), key);
    expect(second.body.id).toBe(first.body.id);
    expect((await ctx.http.get('/wallet').expect(200)).body.balance).toBe('75.00');
  });
  it('rejects a command changed after passcode confirmation', async () => {
    const proof = await ctx.http
      .post('/finance/proof')
      .send({ command: command(), passcode: '1234' })
      .expect(201);
    await ctx.http
      .post('/finance/operations')
      .set('Idempotency-Key', 'tampered-key-123456789')
      .send({ command: command('ALLOCATE', '26.00'), proof: proof.body.proof })
      .expect(401);
    expect((await ctx.http.get('/wallet').expect(200)).body.balance).toBe('100.00');
  });
});
