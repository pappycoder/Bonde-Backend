import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = '.vercel/output';
const config = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
if (!existsSync(join(root, 'static/index.html')))
  throw new Error('Static root is missing from the deployment');
if (
  !config.routes.some(
    (route) =>
      route.src &&
      route.dest?.startsWith('/api/backend') &&
      new RegExp(route.src).test('/api/health/ready'),
  )
)
  throw new Error('Nested API routes do not reach the backend function');
const queue = JSON.parse(
  readFileSync(join(root, 'functions/api/jobs.func/.vc-config.json'), 'utf8'),
);
if (
  queue.framework?.slug ||
  !queue.experimentalTriggers?.some(
    (trigger) => trigger.type === 'queue/v2beta' && trigger.topic === 'bonde-jobs',
  )
)
  throw new Error('Private queue consumer is missing or uses an incompatible framework launcher');
console.log('Verified static root, nested API routing, and private queue consumer.');
