import { describe, expect, it, vi, beforeEach } from 'vitest';
import { QueueJobs, parseJob, requestJobs, MAX_DELAY_SECONDS } from './queue-jobs.service.js';
import { QueueDispatcher } from './queue-dispatcher.service.js';
import { QueueJobsInterceptor } from './queue-jobs.interceptor.js';
import { shouldRunBackgroundJobs } from '../runtime.js';
import { queueGeneration } from './queue-generation.js';

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@vercel/queue', () => ({
  QueueClient: class {
    send = send;
  },
}));
const config = (mode = 'queue') => ({
  get: (key: string) =>
    ({
      jobs: { mode, region: 'iad1' },
      finance: { enabled: true, environment: 'sandbox' },
      shopping: { aiEnabled: true, servicesEnabled: true },
      profileHub: { billingEnabled: true },
      aiMonitoring: { enabled: true },
    })[key as 'jobs'],
});

describe('durable event-driven jobs', () => {
  beforeEach(() => send.mockReset());
  it('keeps a recovery wake while an approved purchase is held without an inbox event', async () => {
    const run = vi.fn();
    const schedule = vi.fn();
    const dispatcher = new QueueDispatcher(
      { get: () => ({ run }) } as never,
      {
        financeOperation: { findFirst: async () => null },
        financeInbox: { findFirst: async () => null },
        card: { findFirst: async () => null },
        financeAuthorization: { findFirst: async () => ({ id: 'held' }) },
      } as never,
      { enabled: true, schedule } as never,
      config() as never,
    );
    await dispatcher.run({ kind: 'finance', dueAt: new Date().toISOString(), attempt: 0 });
    expect(run).toHaveBeenCalledTimes(3);
    expect(schedule).toHaveBeenCalledWith('finance', expect.any(Date), expect.anything());
  });
  it('isolates production and preview branch release generations', () => {
    const env = {
      VERCEL_PROJECT_ID: 'project',
      VERCEL_DEPLOYMENT_ID: 'new',
      VERCEL_ENV: 'preview',
      VERCEL_GIT_COMMIT_REF: 'feature',
    };
    expect(queueGeneration(env)?.key).not.toBe(
      queueGeneration({ ...env, VERCEL_ENV: 'production' })?.key,
    );
    expect(queueGeneration(env)?.key).not.toBe(
      queueGeneration({ ...env, VERCEL_GIT_COMMIT_REF: 'other' })?.key,
    );
  });
  function releasedJobs(value: string | null) {
    const base = config();
    const settings = {
      get: (key: string) =>
        key === 'jobs'
          ? {
              mode: 'queue',
              region: 'iad1',
              generation: { key: 'generation', deploymentId: 'new' },
            }
          : base.get(key),
    };
    const state = { value };
    const redis = {
      get: vi.fn(async () => state.value),
      set: vi.fn(async (_key: string, next: string, ...args: (string | number)[]) => {
        if (args.includes('NX') && state.value) return null;
        state.value = next;
        return 'OK';
      }),
    };
    return { jobs: new QueueJobs(settings as never, redis as never), state, redis };
  }
  it('blocks stale deployment mutations before publishing or persisting work', async () => {
    const { jobs } = releasedJobs('old');
    await expect(jobs.kick('finance')).rejects.toThrow('current API version');
    expect(send).not.toHaveBeenCalled();
  });
  it('publishes durable rescue wakes before retiring the previous deployment', async () => {
    const { jobs, state, redis } = releasedJobs('old');
    const versions: (string | null)[] = [];
    send.mockImplementation(async () => {
      versions.push(state.value);
    });
    await jobs.seed();
    expect(versions).toEqual([...Array(6).fill('old'), ...Array(6).fill('new')]);
    expect(send.mock.calls.slice(0, 6).every((call) => call[2].delaySeconds >= 590)).toBe(true);
    expect(redis.set).toHaveBeenCalledExactlyOnceWith('generation', 'new');
  });
  it('never starts polling timers, even with stale polling mode and the legacy opt-in', () => {
    vi.stubEnv('BONDE_JOB_MODE', 'polling');
    vi.stubEnv('BONDE_ENABLE_BACKGROUND_JOBS', 'true');
    try {
      expect(shouldRunBackgroundJobs()).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('does not accept a mutation if its durable recovery message cannot be published', async () => {
    const next = { handle: vi.fn() };
    const interceptor = new QueueJobsInterceptor({
      enabled: true,
      kick: async () => {
        throw new Error('queue unavailable');
      },
    } as never);
    await expect(
      interceptor.intercept(
        {
          switchToHttp: () => ({
            getRequest: () => ({
              method: 'POST',
              originalUrl: '/api/finance/operations',
            }),
          }),
        } as never,
        next as never,
      ),
    ).rejects.toThrow('queue unavailable');
    expect(next.handle).not.toHaveBeenCalled();
  });
  it('does not publish when queue mode is disabled', async () => {
    await new QueueJobs(config('polling') as never).kick('finance');
    expect(send).not.toHaveBeenCalled();
  });
  it('publishes a recovery wake before a mutation and coalesces its minute window', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-02T09:00:05Z'));
      const jobs = new QueueJobs(config() as never);
      await jobs.kick('finance');
      vi.setSystemTime(new Date('2026-12-02T09:00:55Z'));
      await jobs.kick('finance');
      expect(send.mock.calls[0][2].idempotencyKey).toBe(send.mock.calls[1][2].idempotencyKey);
      expect(send.mock.calls[0][1]).toEqual({
        kind: 'finance',
        dueAt: '2026-12-02T09:02:00.000Z',
        attempt: 0,
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it('bridges deadlines beyond the queue retention limit without losing the original due date', async () => {
    const jobs = new QueueJobs(config() as never);
    const due = new Date(Date.now() + 30 * 86400000);
    await jobs.schedule('billing', due);
    expect(send).toHaveBeenCalledWith(
      'bonde-jobs',
      expect.objectContaining({ dueAt: due.toISOString() }),
      expect.objectContaining({ delaySeconds: MAX_DELAY_SECONDS, retentionSeconds: 604800 }),
    );
  });
  it('rejects malformed payloads and excludes reads, health checks and job endpoints', () => {
    for (const payload of [
      null,
      {},
      { kind: 'finance', dueAt: 'invalid', attempt: 0 },
      { kind: 'finance', dueAt: new Date().toISOString(), attempt: -1 },
    ])
      expect(() => parseJob(payload)).toThrow('Invalid queue job');
    expect(requestJobs('GET', '/api/finance/operations')).toEqual([]);
    expect(requestJobs('POST', '/api/finance/jobs')).toEqual([]);
    expect(requestJobs('POST', '/api/jobs/seed')).toEqual([]);
    expect(requestJobs('POST', '/api/finance/webhooks/sudo')).toEqual([]);
    expect(requestJobs('POST', '/api/finance/operations')).toEqual(['finance']);
    expect(requestJobs('POST', '/api/subscription-reminders')).toEqual(['reminders']);
  });
  it('stops scheduling when there are no outstanding reminders', async () => {
    const run = vi.fn(),
      schedule = vi.fn();
    const dispatcher = new QueueDispatcher(
      { get: () => ({ run, sendReminders: run }) } as never,
      {
        serviceReminder: { findFirst: async () => null },
        subscriptionReminder: { findFirst: async () => null },
      } as never,
      { enabled: true, schedule } as never,
      config() as never,
    );
    await dispatcher.run({ kind: 'reminders', dueAt: new Date().toISOString(), attempt: 0 });
    expect(run).toHaveBeenCalledTimes(2);
    expect(schedule).not.toHaveBeenCalled();
  });
  it('schedules the earliest reminder rather than a recurring minute poll', async () => {
    const first = new Date(Date.now() + 10 * 86400000),
      later = new Date(Date.now() + 20 * 86400000);
    const schedule = vi.fn();
    const dispatcher = new QueueDispatcher(
      { get: () => ({ run: vi.fn(), sendReminders: vi.fn() }) } as never,
      {
        serviceReminder: { findFirst: async () => ({ dueAt: later }) },
        subscriptionReminder: { findFirst: async () => ({ dueAt: first }) },
      } as never,
      { enabled: true, schedule } as never,
      config() as never,
    );
    await dispatcher.run({ kind: 'reminders', dueAt: new Date().toISOString(), attempt: 0 });
    expect(schedule).toHaveBeenCalledExactlyOnceWith('reminders', first, 1);
  });
  it('surfaces processing failures so the queue redelivers rather than acknowledging', async () => {
    const dispatcher = new QueueDispatcher(
      {
        get: () => ({
          renewDue: async () => {
            throw new Error('temporary database outage');
          },
        }),
      } as never,
      {} as never,
      { enabled: true, schedule: vi.fn() } as never,
      config() as never,
    );
    await expect(
      dispatcher.run({ kind: 'billing', dueAt: new Date().toISOString(), attempt: 0 }),
    ).rejects.toThrow('temporary database outage');
  });
});
