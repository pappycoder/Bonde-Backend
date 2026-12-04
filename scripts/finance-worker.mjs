import { pathToFileURL } from 'node:url';

// One supervised worker covers finance, AI recovery, service purchases,
// monitoring, reminders and billing renewals. It holds no provider keys.
export function workerOrigin(value) {
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Job origin must be an HTTPS origin (HTTP is allowed only on loopback)');
  }
  return url.origin;
}

export async function runJobs(base, token, request = fetch) {
  if (!token) throw new Error('BONDE_JOBS_AUTH_TOKEN is required');
  const origin = workerOrigin(base);
  const results = await Promise.allSettled(
    ['finance', 'shopping'].map(async (job) => {
      const response = await request(`${origin}/api/${job}/jobs`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(300_000),
        redirect: 'error',
      });
      if (!response.ok) throw new Error(`${job} job failed with HTTP ${response.status}`);
      return { job, result: await response.json() };
    }),
  );
  const failures = results.filter((result) => result.status === 'rejected');
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      'Background jobs failed',
    );
  return results.map((result) => result.value);
}

// Retain a failing entrypoint for old service definitions; never restart polling.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  throw new Error('Polling runner retired; queue dispatch is fixed in code');
}
