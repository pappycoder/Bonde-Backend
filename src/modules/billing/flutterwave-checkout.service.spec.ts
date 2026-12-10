import { describe, expect, it, vi } from 'vitest';
import type { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import type { FlutterwaveClient } from '../finance/flutterwave.client.js';
import { FlutterwaveCheckout } from './flutterwave-checkout.service.js';

function fixture(domain: 'test' | 'live', hostname: string) {
  const client = {
    domain,
    enabled: () => true,
    call: vi.fn().mockResolvedValue({ link: `https://${hostname}/v3/hosted/pay/test` }),
  };
  const config = {
    get: (key: string) =>
      key === 'finance'
        ? {
            environment: domain === 'test' ? 'sandbox' : 'live',
            enabled: true,
            feesVerified: true,
            treasuryVerified: true,
          }
        : 'https://api.example.test',
  };
  return new FlutterwaveCheckout(
    client as unknown as FlutterwaveClient,
    config as unknown as ConfigService<AppConfig, true>,
  );
}
const order = { id: 'test', amount: '6000.00', currency: 'NGN' };
const customer = { email: 'test@example.test' };

describe('Flutterwave checkout destinations', () => {
  it('accepts the provider sandbox host only with test credentials', async () => {
    await expect(
      fixture('test', 'checkout-v2.dev-flutterwave.com').checkout(order, customer),
    ).resolves.toMatchObject({ environment: 'test' });
    await expect(
      fixture('live', 'checkout-v2.dev-flutterwave.com').checkout(order, customer),
    ).rejects.toThrow('Invalid checkout destination');
  });
  it('accepts the production host and rejects lookalike domains', async () => {
    await expect(
      fixture('live', 'checkout.flutterwave.com').checkout(order, customer),
    ).resolves.toMatchObject({ environment: 'live' });
    await expect(
      fixture('test', 'checkout-v2.dev-flutterwave.com.evil.test').checkout(order, customer),
    ).rejects.toThrow('Invalid checkout destination');
  });
});
