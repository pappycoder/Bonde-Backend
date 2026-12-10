import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import { FinanceSettlementRecovery } from '../src/modules/finance/finance-settlement-recovery.service.js';
import { FinanceEvents } from '../src/modules/finance/finance-events.service.js';
import { LedgerService } from '../src/modules/finance/ledger.service.js';
import { SudoClient } from '../src/modules/finance/providers.js';
import {
  bootFinanceE2EApp,
  financeTestEnvironment,
  seedFinanceFunds,
  executeFinance,
} from './finance-fixtures.js';
import {
  SEED_USER_ID,
  SEED_CARD_ID,
  seedBaseFixtures,
  truncateAll,
  type BootedE2EApp,
} from './e2e-app.js';

const restore = financeTestEnvironment(5);
afterAll(restore);
describe('provider-verified recovery without a delivered capture webhook', () => {
  let ctx: BootedE2EApp;
  let capture: Record<string, unknown>;
  beforeEach(async () => {
    ctx = await bootFinanceE2EApp({
      overrides: [
        {
          token: SudoClient,
          useValue: {
            call: async (path: string) => (path.includes('/transactions?') ? [capture] : capture),
          },
        },
      ],
    });
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
    await seedFinanceFunds(ctx);
    await executeFinance(ctx, { kind: 'ALLOCATE', cardId: SEED_CARD_ID, amount: '25.00' });
    await ctx.prisma.financeAuthorization.create({
      data: {
        id: 'missing-capture-auth',
        userId: SEED_USER_ID,
        cardId: SEED_CARD_ID,
        currency: 'NGN',
        amount: '10.00',
        status: 'HELD',
        merchantId: 'merchant',
        merchantName: 'Test merchant',
        mcc: '7399',
        responseCode: '00',
        createdAt: new Date(Date.now() - 600_000),
      },
    });
    await ctx.prisma.$transaction((tx) =>
      ctx.app.get(LedgerService).post(tx, 'test:hold', 'Test approved hold', [
        {
          key: `card:${SEED_CARD_ID}:NGN`,
          userId: SEED_USER_ID,
          kind: 'CARD',
          currency: 'NGN',
          amount: new Prisma.Decimal(-10),
        },
        {
          key: 'hold:missing-capture-auth:NGN',
          userId: SEED_USER_ID,
          kind: 'HOLD',
          currency: 'NGN',
          amount: new Prisma.Decimal(10),
        },
      ]),
    );
    capture = {
      _id: 'missing-capture',
      type: 'capture',
      card: 'provider-card',
      authorization: 'missing-capture-auth',
      currency: 'NGN',
      amount: -10,
      business: ctx.app.get(ConfigService).get('finance').sudoBusinessId,
    };
  });
  afterEach(async () => {
    await ctx.close();
  });

  it('settles once through readback and remains idempotent when the delayed callback arrives', async () => {
    const events = ctx.app.get(FinanceEvents);
    expect(await ctx.prisma.financeInbox.count()).toBe(0);
    await ctx.app.get(FinanceSettlementRecovery).run();
    await events.run();
    const auth = await ctx.prisma.financeAuthorization.findUniqueOrThrow({
      where: { id: 'missing-capture-auth' },
    });
    expect(auth.status).toBe('SETTLED');
    expect(auth.settled.toFixed(2)).toBe('10.00');
    await events.receive('sudo', 'transaction.created', 'missing-capture', {
      deliveryId: 'late-callback',
    });
    await events.run();
    expect(
      await ctx.prisma.financeJournal.count({
        where: { reference: 'sudo:transaction.created:missing-capture' },
      }),
    ).toBe(1);
    expect(await ctx.prisma.financeCapture.count()).toBe(1);
    expect(
      (
        await ctx.prisma.financeAccount.findUniqueOrThrow({
          where: { key: 'hold:missing-capture-auth:NGN' },
        })
      ).balance.toFixed(2),
    ).toBe('0.00');
    expect(
      (
        await ctx.prisma.financeAccount.findUniqueOrThrow({
          where: { key: `card:${SEED_CARD_ID}:NGN` },
        })
      ).balance.toFixed(2),
    ).toBe('15.00');
  });
});
