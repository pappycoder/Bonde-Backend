import { describe, expect, it, vi } from 'vitest';
import { createQueueConsumer } from './queue-consumer.js';

describe('private queue consumer', () => {
  it('retires a superseded delivery without booting Nest or creating another bridge', async () => {
    const send = vi.fn(),
      load = vi.fn();
    const consume = createQueueConsumer(
      { send } as never,
      load,
      () => true,
      async () => false,
    );
    await consume(
      { kind: 'billing', dueAt: new Date(Date.now() + 30 * 86400000).toISOString(), attempt: 0 },
      { messageId: 'old-deployment' },
    );
    expect(send).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });
  it('does not execute queued work while the migration is disabled', async () => {
    const load = vi.fn();
    const consume = createQueueConsumer({ send: vi.fn() } as never, load, () => false);
    await expect(consume({}, { messageId: 'test' })).rejects.toThrow('disabled');
    expect(load).not.toHaveBeenCalled();
  });
  it('bridges a distant deadline without bootstrapping Nest or a database pool', async () => {
    const load = vi.fn(),
      send = vi.fn();
    const consume = createQueueConsumer({ send } as never, load, () => true);
    const dueAt = new Date(Date.now() + 30 * 86400000).toISOString();
    await consume({ kind: 'billing', dueAt, attempt: 0 }, { messageId: 'test' });
    expect(send).toHaveBeenCalledWith(
      'bonde-jobs',
      expect.objectContaining({ dueAt }),
      expect.objectContaining({ delaySeconds: 518400 }),
    );
    expect(load).not.toHaveBeenCalled();
  });
  it('reuses one application context for actual due deliveries', async () => {
    const run = vi.fn(),
      load = vi.fn(async () => ({ run }));
    const consume = createQueueConsumer({ send: vi.fn() } as never, load, () => true);
    const message = {
      kind: 'reminders',
      dueAt: new Date(Date.now() - 1000).toISOString(),
      attempt: 0,
    };
    await consume(message, { messageId: 'test' });
    await consume(message, { messageId: 'test' });
    expect(load).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(2);
  });
  it('deduplicates a retried bridge without suppressing its next delivery', async () => {
    const send = vi.fn(),
      load = vi.fn();
    const consume = createQueueConsumer({ send } as never, load, () => true);
    const message = {
      kind: 'billing',
      dueAt: new Date(Date.now() + 30 * 86400000).toISOString(),
      attempt: 0,
    };
    await consume(message, { messageId: 'parent' });
    await consume(message, { messageId: 'parent' });
    await consume(message, { messageId: 'child' });
    expect(send.mock.calls.map((call) => call[2].idempotencyKey)).toEqual([
      'bridge:parent',
      'bridge:parent',
      'bridge:child',
    ]);
    expect(load).not.toHaveBeenCalled();
  });
  it('retries initialization after a failed cold start', async () => {
    const run = vi.fn(),
      load = vi
        .fn()
        .mockRejectedValueOnce(new Error('database unavailable'))
        .mockResolvedValue({ run });
    const consume = createQueueConsumer({ send: vi.fn() } as never, load, () => true);
    const message = {
      kind: 'reminders',
      dueAt: new Date(Date.now() - 1000).toISOString(),
      attempt: 0,
    };
    await expect(consume(message, { messageId: 'test' })).rejects.toThrow('database unavailable');
    await consume(message, { messageId: 'test' });
    expect(run).toHaveBeenCalledOnce();
    expect(load).toHaveBeenCalledTimes(2);
  });
});
