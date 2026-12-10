/** Remove Vercel's private rewrite parameter before Nest validates query DTOs. */
export function normalizeApiRequest(request: { url?: string; query?: Record<string, unknown> }) {
  const url = new URL(request.url || '/', 'http://localhost');
  const route = url.searchParams.get('__bondeRoute') ?? request.query?.__bondeRoute;
  const internalQuery = url.searchParams.has('__bondeRoute');
  if (request.query) delete request.query.__bondeRoute;
  if (url.pathname === '/api/backend' && typeof route === 'string')
    url.pathname = '/api/' + route.replace(/^\/+/, '');
  if (internalQuery || url.pathname !== new URL(request.url || '/', 'http://localhost').pathname) {
    url.searchParams.delete('__bondeRoute');
    request.url = url.pathname + url.search;
  }
}

export function isRetiredPollingRequest(method: string | undefined, url: string | undefined) {
  return (
    method === 'POST' &&
    ['/api/finance/jobs', '/api/shopping/jobs'].includes((url || '').split('?')[0])
  );
}

/** Unknown/removed callbacks cannot initialize the application or contact a provider. */
export function isRetiredProviderCallback(url: string | undefined) {
  const path = (url ?? '').split('?')[0].replace(/\/+$/, '');
  return (
    path.startsWith('/api/billing/webhooks/') ||
    (path.startsWith('/api/finance/webhooks/') &&
      !['/api/finance/webhooks/sudo', '/api/finance/webhooks/flutterwave'].includes(path))
  );
}
