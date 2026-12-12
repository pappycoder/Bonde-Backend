import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bootE2EApp,
  seedBaseFixtures,
  truncateAll,
  SEED_USER_ID,
  type BootedE2EApp,
} from './e2e-app.js';
let ctx: BootedE2EApp;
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
});
describe('dedicated finance routes before generic admin CRUD', () => {
  it('serves the finance overview even while payments are disabled', async () => {
    const response = await ctx.http.get('/admin/finance').expect(200);
    expect(response.body.capabilities).toHaveProperty('enabled', false);
    expect(response.body).toMatchObject({
      operations: [],
      inbox: [],
      accounts: [],
      customers: [],
      authorizations: [],
      differences: [],
      retirements: [],
    });
  });
  it('serves the merchant catalog instead of parsing its route as a CRUD UUID', async () => {
    const response = await ctx.http.get('/admin/finance/merchant-catalog').expect(200);
    expect(response.body).toEqual([]);
  });
  it('preserves authentication and finance admin roles', async () => {
    await ctx.raw.get('/admin/finance').expect(401);
    ctx.role('USER');
    await ctx.http.get('/admin/finance').expect(403);
    await ctx.http.get('/admin/finance/merchant-catalog').expect(403);
  });
  it('preserves ordinary CRUD resources and exposes current user plans', async () => {
    await ctx.http.get('/admin/chats').expect(200);
    const free = await ctx.http.get(`/admin/users/${SEED_USER_ID}`).expect(200);
    expect(free.body).toMatchObject({ plan: 'FREE', planExpiresAt: null });
    const expires = new Date(Date.now() + 86400000);
    await ctx.prisma.profile.update({
      where: { id: SEED_USER_ID },
      data: { cardPlan: 'PREMIUM', cardPlanExpiresAt: expires, billingCancelAtPeriodEnd: true },
    });
    const list = await ctx.http.get('/admin/users').expect(200);
    expect(list.body.items.find((row: { id: string }) => row.id === SEED_USER_ID)).toMatchObject({
      plan: 'PREMIUM',
      planExpiresAt: expires.toISOString(),
    });
    const detail = await ctx.http.get(`/admin/users/${SEED_USER_ID}`).expect(200);
    expect(detail.body.plan).toBe('PREMIUM');
    await ctx.prisma.profile.update({
      where: { id: SEED_USER_ID },
      data: { cardPlanExpiresAt: new Date(Date.now() - 1000) },
    });
    expect((await ctx.http.get(`/admin/users/${SEED_USER_ID}`).expect(200)).body.plan).toBe('FREE');
  });
});
