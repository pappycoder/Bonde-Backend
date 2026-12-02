import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { normalize, validateDeployment } from './env-vercel.mjs';

export function seedQueueDeployment(manifest, target, deployment, kinds, run = spawnSync) {
  const vars = validateDeployment(normalize(manifest), target);
  if (vars.BONDE_JOB_MODE !== 'queue') return { skipped: true };
  const url = new URL(deployment);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash ||
    !url.hostname.endsWith('.vercel.app')
  )
    throw new Error('Use the verified Vercel deployment URL');
  const cli = (args) => {
    const separator = args.indexOf('--');
    const auth = !process.env.VERCEL_TOKEN
      ? args
      : separator < 0
        ? [...args, '--token', process.env.VERCEL_TOKEN]
        : [
            ...args.slice(0, separator),
            '--token',
            process.env.VERCEL_TOKEN,
            ...args.slice(separator),
          ];
    const result = run('vercel', auth, { encoding: 'utf8', timeout: 120000 });
    if (result.status !== 0) throw new Error('Vercel queue setup failed; no credentials logged');
    return result.stdout;
  };
  // Check ownership before sending the API's machine credential anywhere.
  const details = JSON.parse(
    cli([
      'api',
      `/v13/deployments/${encodeURIComponent(url.hostname)}?teamId=${encodeURIComponent(manifest.project.orgId)}`,
      '--raw',
    ]),
  );
  if (
    details.projectId !== manifest.project.id ||
    details.readyState !== 'READY' ||
    (details.target === 'production') !== (target === 'production')
  )
    throw new Error('Deployment project, environment or readiness does not match');
  // A full seed retires the previous generation. Never let an older production
  // deployment take queue ownership away from the API users are calling.
  if (!kinds && target === 'production') {
    let publicUrl;
    try {
      publicUrl = new URL(vars.PUBLIC_URL);
    } catch {
      throw new Error('Production queue activation requires the published PUBLIC_URL');
    }
    const published = JSON.parse(
      cli([
        'api',
        `/v13/deployments/${encodeURIComponent(publicUrl.hostname)}?teamId=${encodeURIComponent(manifest.project.orgId)}`,
        '--raw',
      ]),
    );
    if (
      !details.id ||
      published.id !== details.id ||
      published.projectId !== manifest.project.id ||
      published.readyState !== 'READY' ||
      published.target !== 'production'
    )
      throw new Error('Activate queues only on the currently published production deployment');
  }
  const token = vars.FINANCE_JOB_TOKEN;
  if (!token || /[\r\n]/.test(token)) throw new Error('A valid job token is required');
  const dir = mkdtempSync(join(tmpdir(), 'bonde-queue-seed-'));
  try {
    const headers = join(dir, 'headers');
    writeFileSync(headers, `Authorization: Bearer ${token}\nContent-Type: application/json\n`, {
      mode: 0o600,
    });
    const response = cli([
      'curl',
      '/api/jobs/seed',
      '--deployment',
      url.origin,
      '--',
      '--request',
      'POST',
      '--header',
      `@${headers}`,
      '--data',
      JSON.stringify(kinds ? { kinds } : {}),
      '--silent',
      '--show-error',
      '--write-out',
      '\nHTTP_STATUS:%{http_code}\n',
    ]);
    const [body] = response.split('\nHTTP_STATUS:');
    if (!response.includes('HTTP_STATUS:200') || JSON.parse(body).scheduled !== true)
      throw new Error('Queue seeding failed; no credentials logged');
    return { scheduled: true };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const option = (key, fallback) => {
    const i = args.indexOf(`--${key}`);
    return i < 0 ? fallback : args[i + 1];
  };
  const target = option('environment', process.env.BONDE_TARGET || 'preview');
  const file = option('file', process.env.BONDE_PREPARED_ENV_FILE || '.env.vercel.json');
  const deployment = option('deployment', process.env.BONDE_DEPLOYMENT_URL);
  const selected = option('kinds', undefined);
  const result = seedQueueDeployment(
    JSON.parse(readFileSync(file, 'utf8')),
    target,
    deployment,
    selected ? selected.split(',') : undefined,
  );
  console.log(
    result.skipped
      ? 'Queue mode disabled; no queue setup needed.'
      : `Seeded ${target} queue dispatchers.`,
  );
}
