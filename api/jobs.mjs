import { QUEUE_REGION } from '../dist/common/jobs/job-defaults.js';
import { QueueClient } from '@vercel/queue';
import Redis from 'ioredis';
import { createQueueConsumer } from '../dist/common/jobs/queue-consumer.js';
import { queueGeneration } from '../dist/common/jobs/queue-generation.js';

const queue = new QueueClient({
  region: QUEUE_REGION,
});
let redis;
async function currentGeneration() {
  const generation = queueGeneration(process.env);
  if (!generation) return true;
  if (!redis || redis.status === 'end') {
    redis = new Redis(process.env.REDIS_URL, {
      lazyConnect: true,
      connectTimeout: 5000,
      commandTimeout: 5000,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    redis.on('error', () => {});
  }
  const active = await redis.get(generation.key);
  if (!active) throw new Error('Queue generation must be seeded');
  return active === generation.deploymentId;
}
const consume = createQueueConsumer(
  queue,
  async () => {
    const [{ NestFactory }, { AppModule }, { QueueDispatcher }] = await Promise.all([
      import('@nestjs/core'),
      import('../dist/app.module.js'),
      import('../dist/common/jobs/queue-dispatcher.service.js'),
    ]);
    const app = await NestFactory.createApplicationContext(AppModule, {
      logger: ['error', 'warn'],
    });
    return app.get(QueueDispatcher);
  },
  () => true,
  currentGeneration,
);

export default queue.handleNodeCallback(consume, {
  retry: (_error, metadata) => ({
    afterSeconds: Math.min(3600, 30 * 2 ** Math.min(metadata.deliveryCount, 7)),
  }),
});
