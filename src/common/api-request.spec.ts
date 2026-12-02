import { describe, expect, it } from 'vitest';
import { normalizeApiRequest, isRetiredPollingRequest } from './api-request.js';

describe('serverless rewrite normalization', () => {
  it('retires only legacy polling requests in queue mode', () => {
    expect(isRetiredPollingRequest('POST', '/api/finance/jobs', 'queue')).toBe(true);
    expect(isRetiredPollingRequest('POST', '/api/shopping/jobs', 'queue')).toBe(true);
    expect(isRetiredPollingRequest('POST', '/api/finance/jobs', 'polling')).toBe(false);
    expect(isRetiredPollingRequest('POST', '/api/jobs/seed', 'queue')).toBe(false);
    expect(isRetiredPollingRequest('GET', '/api/finance/jobs', 'queue')).toBe(false);
  });
  it('removes private routing data without changing client query parameters', () => {
    const request = {
      url: '/api/cards?page=2&path=receipt',
      query: { page: '2', path: 'receipt', __bondeRoute: 'cards' },
    };
    normalizeApiRequest(request);
    expect(request).toEqual({
      url: '/api/cards?page=2&path=receipt',
      query: { page: '2', path: 'receipt' },
    });
  });
  it('restores nested API routes when a runtime exposes the rewritten URL', () => {
    const request = {
      url: '/api/backend?__bondeRoute=cards%2Fcard-id%2Fhistory&page=2',
      query: { __bondeRoute: 'cards/card-id/history', page: '2' },
    };
    normalizeApiRequest(request);
    expect(request).toEqual({ url: '/api/cards/card-id/history?page=2', query: { page: '2' } });
  });
});
