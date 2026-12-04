import { describe, expect, it } from 'vitest';
import { ServiceProviderClient } from './service-provider.client.js';

describe('service supplier retirement', () => {
  const provider = () =>
    new ServiceProviderClient({
      get: () => ({ environment: 'sandbox', servicesEnabled: true }),
    } as never);
  it('does not advertise purchasable services', async () => {
    expect(await provider().catalog()).toEqual([]);
  });
  it('cannot activate purchases from an old environment flag', () => {
    expect(() => provider().assertPurchasesEnabled()).toThrow('not configured');
  });
  it('never fakes a plan, delivery or refund', async () => {
    await expect(provider().plans('mtn-data')).rejects.toThrow();
    await expect(provider().purchase('reference', {} as never)).rejects.toThrow();
    await expect(provider().requery('reference')).rejects.toThrow();
    await expect(provider().balance()).rejects.toThrow();
  });
});
