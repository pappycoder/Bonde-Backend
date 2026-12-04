import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';
import { CacheService } from '../dist/common/cache/cache.service.js';
import { assertRedisUrl } from '../dist/common/redis/redis.module.js';
import configuration from '../dist/config/configuration.js';
import { ShoppingAgent } from '../dist/modules/chats/shopping-agent.js';
import { ShoppingSearch } from '../dist/modules/chats/shopping-search.service.js';

// Explicit, paid smoke test. No Nest application, Postgres connection, workers,
// passcode proof or purchase endpoint. Search evidence and quotes stay in memory.
const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const [key, ...rest] = arg.replace(/^--/, '').split('=');
    return [key, rest.join('=')];
  }),
);
const settings = configuration();
const productsOnly = true;
const missing = ['OPENAI_API_KEY', 'BRAVE_SEARCH_API_KEY', 'SHOPPING_MERCHANT_HOSTS'].filter(
  (key) => !process.env[key]?.trim(),
);
if (missing.length) {
  console.error(
    `Missing smoke-test configuration: ${missing.join(', ')}. No provider calls were made.`,
  );
  process.exit(1);
}
settings.shopping.aiEnabled = true;
settings.shopping.servicesEnabled = !productsOnly;
settings.finance.enabled = false;
settings.nodeEnv = 'development';
const config = new ConfigService(settings);
// Require a working cache before making any paid provider call.
try {
  assertRedisUrl(settings.redis.url);
} catch {
  console.error('Redis configuration is invalid. No provider calls were made.');
  process.exit(1);
}
const redis = new Redis(settings.redis.url, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  retryStrategy: () => null,
  connectTimeout: 5000,
});
redis.on('error', () => {}); // Never log connection URLs or credentials.
try {
  await redis.connect();
} catch {
  console.error(
    'Redis is unavailable. Start Redis before this cache-verifying smoke test. No provider calls were made.',
  );
  redis.disconnect();
  process.exit(1);
}
const evidence = [];
const memory = {
  shoppingResult: {
    create: async ({ data }) => {
      const row = { ...data, createdAt: new Date() };
      evidence.push(row);
      return row;
    },
    findMany: async ({ where, take }) => {
      const rows = evidence
        .filter(
          (r) =>
            r.userId === where.userId &&
            r.chatId === where.chatId &&
            (!where.id || where.id.in.includes(r.id)),
        )
        .toSorted((a, b) => b.createdAt - a.createdAt);
      return take ? rows.slice(0, take) : rows;
    },
  },
  serviceQuote: { create: async ({ data }) => data },
};
const services = {
  catalog: async () => [],
  plans: async () => {
    throw new Error('Service supplier is unavailable');
  },
};
const search = new ShoppingSearch(memory, config, new CacheService(redis));
let lastProductSearch;
const originalSearch = search.search.bind(search);
search.search = async (userId, chatId, query, options) => {
  const batch = await originalSearch(userId, chatId, query, options);
  lastProductSearch = { userId, chatId, query, batch };
  return batch;
};
const agent = new ShoppingAgent(config, search, services);
const input = {
  userId: randomUUID(),
  chatId: randomUUID(),
  delivery: { deliveryAddress: null, recipient: null },
};
let failures = 0;
async function check(name, work) {
  const start = performance.now();
  try {
    const detail = await work();
    console.log(
      JSON.stringify({
        check: name,
        ok: true,
        latencyMs: Math.round(performance.now() - start),
        ...detail,
      }),
    );
  } catch (error) {
    failures++;
    // Do not print request bodies, credentials, beneficiary numbers or provider responses.
    console.error(
      JSON.stringify({
        check: name,
        ok: false,
        latencyMs: Math.round(performance.now() - start),
        error: error instanceof Error ? error.message : 'Smoke test failed',
        usage: error?.shoppingUsage,
      }),
    );
  }
}
async function reply(content) {
  return agent.reply({
    ...input,
    messages: [{ role: 'USER', content }],
    signal: AbortSignal.timeout(60_000),
  });
}
try {
  await check('AI clarification', async () => {
    const result = await reply(
      'I want to buy a laptop. Ask me about my budget and intended use before searching.',
    );
    if (!result.text?.trim() || result.discoveries.length || result.serviceQuotes.length)
      throw new Error('Expected a clarification without offers.');
    return { model: settings.shopping.model, usage: result.usage };
  });
  await check('Live product discovery', async () => {
    const result = await reply(
      'Search the configured official merchants for wireless headphones under NGN 100000. Return sourced links; do not invent prices.',
    );
    if (!result.discoveries.length || !result.usage.searches)
      throw new Error('No sourced product results found; check merchant allowlist/query.');
    if (result.discoveries.some((r) => r.priceVerified || r.availabilityVerified))
      throw new Error('Search evidence was incorrectly marked verified.');
    return { results: result.discoveries.length, usage: result.usage };
  });
  await check('Repeated product search uses Redis', async () => {
    if (!lastProductSearch) throw new Error('The product discovery check did not run a search.');
    const { userId, chatId, query, batch } = lastProductSearch;
    let providerRequests = 0;
    const repeated = await originalSearch(userId, chatId, query, {
      onProviderRequest: () => {
        providerRequests++;
      },
    });
    if (
      repeated.source !== 'cache' ||
      providerRequests ||
      JSON.stringify(repeated.results) !== JSON.stringify(batch.results)
    )
      throw new Error(
        'An identical search did not reuse the original product evidence from Redis.',
      );
    return { cacheHit: true, braveRequests: providerRequests, results: repeated.results.length };
  });
  process.exitCode = failures ? 1 : 0;
} finally {
  await redis.quit().catch(() => redis.disconnect());
}
