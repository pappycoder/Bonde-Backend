import { vi } from 'vitest';

// Exercise queue-enabled application paths without publishing to a hosted queue.
// Queue fencing/outage tests supply their own transport or QueueJobs provider.
vi.mock('@vercel/queue', () => ({
  QueueClient: class {
    async send() {
      return { messageId: 'local-test-message' };
    }
  },
}));
