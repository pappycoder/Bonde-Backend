import { describe, expect, it } from 'vitest';
import {
  normalizeApiRequest,
  isRetiredPollingRequest,
  isRetiredProviderCallback,
} from './api-request.js';

describe('serverless rewrite normalization', () => {
  it('rejects retired callbacks while preserving the two active providers', () => {
    expect(isRetiredProviderCallback('/api/finance/webhooks/retired-provider')).toBe(true);
    expect(isRetiredProviderCallback('/api/billing/webhooks/retired-provider')).toBe(true);
    expect(isRetiredProviderCallback('/api/finance/webhooks/flutterwave?delivery=1')).toBe(false);
    expect(isRetiredProviderCallback('/api/finance/webhooks/sudo')).toBe(false);
    expect(isRetiredProviderCallback('/api/finance/operations')).toBe(false);
  });
  it('retires only legacy polling requests in queue mode', () => {
    expect(isRetiredPollingRequest('POST', '/api/finance/jobs')).toBe(true);
    expect(isRetiredPollingRequest('POST', '/api/shopping/jobs')).toBe(true);
    expect(isRetiredPollingRequest('POST', '/api/jobs/seed')).toBe(false);
    expect(isRetiredPollingRequest('GET', '/api/finance/jobs')).toBe(false);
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
