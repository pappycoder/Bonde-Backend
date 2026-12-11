import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { seedBaseFixtures, truncateAll, SEED_USER_ID, type BootedE2EApp } from './e2e-app.js';
import { bootFinanceE2EApp, financeTestEnvironment } from './finance-fixtures.js';

const restoreEnvironment = financeTestEnvironment(6);
afterAll(restoreEnvironment);

const address = {
  recipientName: 'Address concurrency fixture',
  recipientPhone: '+2348000000000',
  street: '1 Test Road',
  addressLine2: '',
  city: 'Lagos',
  region: 'Lagos',
  lga: 'Ikeja',
  country: 'NG',
  postalCode: '',
};

describe('Saved-address concurrency (local database)', () => {
  let ctx: BootedE2EApp;
  beforeEach(async () => {
    ctx = await bootFinanceE2EApp();
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
  });
  afterEach(async () => ctx.close());

  for (const initialCount of [0, 9]) {
    it(`preserves the cap and one default with ${initialCount} initial addresses`, async () => {
      if (initialCount) {
        await ctx.prisma.deliveryAddress.createMany({
          data: Array.from({ length: initialCount }, (_, index) => ({
            ...address,
            id: randomUUID(),
            userId: SEED_USER_ID,
            isDefault: index === 0,
          })),
        });
      }

      let release!: () => void;
      let ready!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      const locked = new Promise<void>((resolve) => (ready = resolve));
      // Without an owner lock, both callers count the old rows before their
      // foreign-key inserts wait here. With the lock, each counts only after
      // its predecessor commits. This makes the competing requests deterministic.
      const holding = ctx.prisma.$transaction(
        async (tx) => {
          await tx.$queryRaw`SELECT id FROM profiles WHERE id=${SEED_USER_ID}::uuid FOR UPDATE`;
          ready();
          await released;
        },
        { timeout: 10000 },
      );
      await locked;
      const requests = [0, 1].map((index) =>
        ctx.http
          .post('/profile/addresses')
          .send({ ...address, recipientName: `Concurrent address ${index}` })
          .then((response) => response),
      );
      let waitError: unknown;
      try {
        await vi.waitFor(
          async () => {
            const rows = await ctx.prisma.$queryRaw<Array<{ waiting: number }>>`
              SELECT count(*)::int AS waiting FROM pg_stat_activity
              WHERE datname=current_database() AND wait_event_type='Lock'
            `;
            expect(rows[0].waiting).toBeGreaterThanOrEqual(2);
          },
          { timeout: 4000, interval: 25 },
        );
      } catch (error) {
        waitError = error;
      } finally {
        release();
      }
      await holding;
      const responses = await Promise.all(requests);
      if (waitError) throw waitError;
      expect(responses.map((response) => response.status).sort()).toEqual(
        initialCount === 0 ? [201, 201] : [201, 409],
      );
      const rows = await ctx.prisma.deliveryAddress.findMany({ where: { userId: SEED_USER_ID } });
      expect(rows).toHaveLength(initialCount === 0 ? 2 : 10);
      expect(rows.filter((row) => row.isDefault)).toHaveLength(1);
    });
  }
});
