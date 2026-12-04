import {
  normalizeApiRequest,
  isRetiredPollingRequest,
  isRetiredProviderCallback,
} from '../dist/common/api-request.js';

let application;

/** Root assets never import this module or initialize Nest/Prisma. */
export default async function handler(request, response) {
  normalizeApiRequest(request);
  if (isRetiredProviderCallback(request.url)) {
    response.statusCode = 410;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ message: 'Provider callback retired' }));
    return;
  }
  // A stale external scheduler must not boot the API or scan the database.
  if (isRetiredPollingRequest(request.method, request.url)) {
    response.statusCode = 410;
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify({ message: 'Polling retired; Vercel Queues is enabled' }));
    return;
  }
  application ??= (async () => {
    const { createApp } = await import('../dist/bootstrap.js');
    const app = await createApp();
    await app.init();
    return app;
  })().catch((error) => {
    application = undefined;
    throw error;
  });
  try {
    const app = await application;
    await new Promise((resolve) => {
      response.once('finish', resolve);
      response.once('close', resolve);
      app.getHttpAdapter().getInstance()(request, response);
    });
  } catch {
    if (!response.headersSent) {
      response.statusCode = 503;
      response.setHeader('Content-Type', 'application/json');
      response.setHeader('Cache-Control', 'no-store');
      response.end(JSON.stringify({ statusCode: 503, message: 'Service unavailable' }));
    }
  }
}
