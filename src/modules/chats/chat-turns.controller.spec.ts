import { describe, expect, it, vi } from 'vitest';
import { ChatTurnsController } from './chat-turns.controller.js';

function fixture() {
  const turn = { id: 'turn', status: 'RESERVED' };
  const turns = {
    submit: vi.fn(async () => ({ turn, message: { id: 'message' } })),
    status: vi.fn(async () => turn),
  };
  const replies = { respond: vi.fn() };
  const jobs = { enabled: true, schedule: vi.fn(async () => undefined) };
  const controller = new ChatTurnsController(
    turns as never,
    replies as never,
    {} as never,
    jobs as never,
  );
  return { turns, replies, jobs, controller };
}

describe('Durable assistant submission', () => {
  it('publishes committed work instead of starting generation after the HTTP response', async () => {
    const f = fixture();
    await expect(
      f.controller.submit({ userId: 'owner' } as never, 'chat', {
        content: 'Find headphones',
        requestKey: 'qa-request-identity',
      }),
    ).resolves.toMatchObject({ status: 'RESERVED' });
    expect(f.jobs.schedule).toHaveBeenCalledWith('chat', expect.any(Date));
    expect(f.turns.submit.mock.invocationCallOrder[0]).toBeLessThan(
      f.jobs.schedule.mock.invocationCallOrder[0],
    );
    expect(f.replies.respond).not.toHaveBeenCalled();
  });
  it('does not acknowledge acceptance if durable publication fails; a retry republishes the same turn', async () => {
    const f = fixture();
    f.jobs.schedule.mockRejectedValueOnce(new Error('queue unavailable'));
    const request = () =>
      f.controller.submit({ userId: 'owner' } as never, 'chat', {
        content: 'Find headphones',
        requestKey: 'qa-request-identity',
      });
    await expect(request()).rejects.toThrow('queue unavailable');
    await expect(request()).resolves.toMatchObject({ id: 'turn', status: 'RESERVED' });
    expect(f.jobs.schedule).toHaveBeenCalledTimes(2);
    expect(f.replies.respond).not.toHaveBeenCalled();
  });
});
