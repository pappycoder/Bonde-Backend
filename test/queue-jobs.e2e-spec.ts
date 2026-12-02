import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../src/config/configuration.js';
import { QueueJobs, jobKinds } from '../src/common/jobs/queue-jobs.service.js';
import { QueueDispatcher } from '../src/common/jobs/queue-dispatcher.service.js';
import { bootE2EApp, seedBaseFixtures, truncateAll, type BootedE2EApp } from './e2e-app.js';

describe('queue delivery and request fencing', () => {
  let ctx: BootedE2EApp;
  const kick = vi.fn(),
    schedule = vi.fn();
  beforeEach(async () => {
    kick.mockReset();
    schedule.mockReset();
    ctx = await bootE2EApp({
      overrides: [
        {
          token: QueueJobs,
          useValue: {
            enabled: true,
            kick,
            schedule,
            seed: async (kinds?: string[]) =>
              Promise.all((kinds ?? jobKinds).map((kind) => schedule(kind, new Date()))),
          },
        },
      ],
    });
    await truncateAll(ctx.prisma);
    await seedBaseFixtures(ctx.prisma);
    ctx.app.get<ConfigService<AppConfig, true>>(ConfigService).get('finance').jobToken =
      'queue-test-token';
  });
  afterEach(async () => ctx.close());
  it('protects seeding and schedules all existing workloads only with the machine credential', async () => {
    await ctx.http.post('/jobs/seed').expect(401);
    expect(schedule).not.toHaveBeenCalled();
    await ctx.http.post('/jobs/seed').set('Authorization', 'Bearer queue-test-token').expect(200);
    expect(schedule.mock.calls.map((c) => c[0]).sort()).toEqual([...jobKinds].sort());
    expect(kick).not.toHaveBeenCalled();
  });
  it('refuses a financial mutation before persistence when publication fails', async () => {
    kick.mockRejectedValueOnce(new Error('queue temporarily unavailable'));
    await ctx.http.post('/finance/operations').send({}).expect(500);
    expect(kick).toHaveBeenCalledExactlyOnceWith('finance');
    expect(await ctx.prisma.financeOperation.count()).toBe(0);
  });
  it('can verify one non-financial dispatcher and rejects unknown task names', async () => {
    await ctx.http
      .post('/jobs/seed')
      .set('Authorization', 'Bearer queue-test-token')
      .send({ kinds: ['reminders'] })
      .expect(200);
    expect(schedule).toHaveBeenCalledExactlyOnceWith('reminders', expect.any(Date));
    schedule.mockClear();
    await ctx.http
      .post('/jobs/seed')
      .set('Authorization', 'Bearer queue-test-token')
      .send({ kinds: ['unknown'] })
      .expect(400);
    expect(schedule).not.toHaveBeenCalled();
  });
  it('resolves real dispatch services and leaves an empty reminder workload idle', async () => {
    await ctx.app
      .get(QueueDispatcher)
      .run({ kind: 'reminders', dueAt: new Date().toISOString(), attempt: 0 });
    expect(schedule).not.toHaveBeenCalled();
  });
});
