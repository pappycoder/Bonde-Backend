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

describe('customer-paid checkout quote preflight', () => {
  function pricedFixture(quote: unknown) {
    const client = {
      domain: 'test',
      enabled: () => true,
      call: vi
        .fn()
        .mockResolvedValueOnce(quote)
        .mockResolvedValueOnce({ link: 'https://checkout.flutterwave.com/fixture' }),
    };
    const config = {
      get: (key: string) =>
        key === 'finance' ? { environment: 'sandbox' } : 'https://api.example.test',
    };
    return { client, provider: new FlutterwaveCheckout(client as never, config as never) };
  }
  const priced = { ...order, amount: '6131.32', checkoutPricing: { providerFee: '131.32' } };
  it('checks the approved amount before creating a checkout', async () => {
    const f = pricedFixture({ currency: 'NGN', charge_amount: '6131.32', fee: '122.63' });
    await f.provider.checkout(priced, customer);
    expect(f.client.call).toHaveBeenCalledTimes(2);
    expect(f.client.call.mock.calls[1]).toEqual([
      '/payments',
      'POST',
      expect.objectContaining({ amount: '6131.32' }),
    ]);
  });
  it.each([
    { currency: 'NGN', charge_amount: '6260.00', fee: '122.63' },
    { currency: 'NGN', charge_amount: '6131.32', fee: '200.00' },
    { currency: 'USD', charge_amount: '6131.32', fee: '122.63' },
  ])('refuses extra charges before the payment POST: %j', async (quote) => {
    const f = pricedFixture(quote);
    await expect(f.provider.checkout(priced, customer)).rejects.toThrow();
    expect(f.client.call).toHaveBeenCalledTimes(1);
  });
});
