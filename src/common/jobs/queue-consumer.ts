import type { QueueClient } from '@vercel/queue';
import { JOB_TOPIC, MAX_DELAY_SECONDS, parseJob, type JobMessage } from './queue-jobs.service.js';

interface Runner {
  run(message: JobMessage): Promise<void>;
}

/** A warm consumer shares one Nest context; distant dates need no context. */
export function createQueueConsumer(
  queue: Pick<QueueClient, 'send'>,
  load: () => Promise<Runner>,
  enabled: () => boolean,
  current: () => Promise<boolean> = async () => true,
) {
  let runner: Promise<Runner> | undefined;
  return async (raw: unknown, metadata: { messageId: string }) => {
    if (!enabled()) throw new Error('Queue job mode is disabled');
    const message = parseJob(raw);
    if (!(await current())) {
      console.info(JSON.stringify({ event: 'queue.job.superseded', kind: message.kind }));
      return;
    }
    const remaining = Math.ceil((Date.parse(message.dueAt) - Date.now()) / 1000);
    if (remaining > 1) {
      await queue.send(JOB_TOPIC, message, {
        delaySeconds: Math.min(MAX_DELAY_SECONDS, remaining),
        retentionSeconds: 604800,
        // A retry of this delivery reuses its child, while the next bridge
        // delivery has a new ID and cannot deduplicate itself away.
        idempotencyKey: `bridge:${metadata.messageId}`,
      });
      console.info(JSON.stringify({ event: 'queue.deadline.bridged', kind: message.kind }));
      return;
    }
    runner ??= load().catch((error) => {
      runner = undefined;
      throw error;
    });
    await (await runner).run(message);
    console.info(
      JSON.stringify({
        event: 'queue.job.completed',
        kind: message.kind,
        attempt: message.attempt,
      }),
    );
  };
}
