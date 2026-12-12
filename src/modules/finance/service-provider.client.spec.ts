import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceProviderClient } from './service-provider.client.js';
import { Prisma } from '@prisma/client';

const reference = 'a'.repeat(32);
const biller = { name: 'MTN', biller_code: 'BIL099', country_code: 'NG' };
const item = {
  biller_code: 'BIL099',
  country: 'NG',
  item_code: 'AT099',
  name: 'MTN Airtime',
  amount: 0,
  fee: 25,
  label_name: 'Phone number',
};
function setup(environment = 'sandbox', key = 'FLWSECK_TEST-fixture', enabled = true) {
  const provider = new ServiceProviderClient({
    get: (name: string) =>
      name === 'finance'
        ? {
            environment,
            flutterwaveSecretKey: key,
            enabled: true,
            feesVerified: true,
            treasuryVerified: true,
          }
        : { servicesEnabled: enabled },
  } as never);
  const requests: Array<{ url: string; body: Record<string, unknown> | undefined }> = [];
  const fetcher = vi.fn(async (url: string | URL | Request, options?: RequestInit) => {
    requests.push({
      url: String(url),
      body: options?.body ? JSON.parse(String(options.body)) : undefined,
    });
    let data: unknown;
    const path = new URL(String(url)).pathname;
    if (path.endsWith('top-bill-categories'))
      data = [
        { code: 'AIRTIME', country_code: 'NG' },
        { code: 'AIRTIME', country_code: 'GH' },
        { code: 'DONATIONS', country_code: 'NG' },
      ];
    else if (path.endsWith('/billers')) data = [biller];
    else if (path.endsWith('/items')) data = [item];
    else if (path.endsWith('/payment'))
      data = {
        tx_ref: 'CF-bill-1',
        phone_number: '08000000003',
        amount: 1000,
        fee: 25,
        code: '200',
      };
    else if (path.endsWith('/validate'))
      data = {
        response_code: '00',
        biller_code: 'BIL099',
        product_code: 'AT099',
        customer: '1234567890',
        name: 'Verified customer',
      };
    else if (path.endsWith('/balances/NGN')) data = { currency: 'NGN', available_balance: 100000 };
    else data = settlement();
    return new Response(JSON.stringify({ status: 'success', data }));
  });
  vi.stubGlobal('fetch', fetcher);
  return { provider, fetcher, requests };
}
const quote = () =>
  ({
    serviceId: 'flw:AIRTIME:BIL099',
    providerCategoryId: 'BIL099',
    providerPlanCode: 'AT099',
    beneficiary: '08000000003',
    amount: new Prisma.Decimal(1000),
    providerFee: new Prisma.Decimal(25),
  }) as never;
const settlement = () => ({
  status: 'successful',
  customer_reference: reference,
  country: 'NG',
  currency: 'NGN',
  customer_id: '08000000003',
  amount: '1000.0000',
  fee: 25,
  tx_ref: 'CF-bill-1',
});
afterEach(() => vi.unstubAllGlobals());
describe('Flutterwave bill supplier', () => {
  it('discovers only requested Nigerian categories and native billers', async () => {
    const { provider, requests } = setup();
    expect(await provider.catalog()).toEqual([
      { id: 'flw:AIRTIME:BIL099', name: 'MTN', category: 'AIRTIME' },
    ]);
    expect(requests.map((r) => r.url)).toHaveLength(2);
  });
  it('advertises variable amounts and provider fees from bill items', async () => {
    const { provider } = setup();
    expect((await provider.plans('flw:AIRTIME:BIL099'))[0]).toMatchObject({
      code: 'AT099',
      amount: '0.00',
      providerFee: '25.00',
      amountRequired: true,
      beneficiaryLabel: 'Phone number',
    });
    await expect(provider.plans('flw:AIRTIME:NOTADVERTISED')).rejects.toThrow('unavailable');
  });
  it('does not infer data packages from zero-priced items', async () => {
    const { provider } = setup();
    expect(await provider.plans('flw:MOBILEDATA:BIL099')).toEqual([]);
  });
  it('requires provider validation of a non-phone beneficiary and exact bill item', async () => {
    const { provider, requests } = setup();
    expect(
      await provider.verify('flw:UTILITYBILLS:BIL099', '1234567890', undefined, 'AT099'),
    ).toEqual({ name: 'Verified customer' });
    expect(requests.at(-1)?.url).toContain(
      '/bill-items/AT099/validate?code=BIL099&customer=1234567890',
    );
  });
  it('validates recharge phone format without claiming a phone-owner check', async () => {
    const { provider, fetcher } = setup();
    expect(await provider.verify('flw:AIRTIME:BIL099', '08000000003')).toEqual({
      name: '08000000003',
    });
    await expect(provider.verify('flw:AIRTIME:BIL099', '123')).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it.each([
    ['production', 'FLWSECK_TEST-fixture'],
    ['sandbox', 'FLWSECK-live-fixture'],
  ])('rejects mismatched %s credentials', async (env, key) => {
    const { provider, fetcher } = setup(env, key);
    await expect(provider.catalog()).rejects.toThrow('not configured');
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('keeps unenabled integrations disabled and refuses purchases', async () => {
    const { provider, fetcher } = setup('sandbox', 'FLWSECK_TEST-fixture', false);
    expect(await provider.catalog()).toEqual([]);
    expect(() => provider.assertPurchasesEnabled()).toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('submits a reviewed native item and persists its lookup identity without granting delivery', async () => {
    const { provider, requests } = setup();
    expect(await provider.purchase(reference, quote())).toEqual({ transactionId: 'CF-bill-1' });
    expect(requests[0]).toMatchObject({
      body: { reference, country: 'NG', customer_id: '08000000003', amount: 1000 },
    });
    expect(requests[0]?.url).toContain('/billers/BIL099/items/AT099/payment');
  });
  it('independently reconciles an exact verbose receipt and provider fee', async () => {
    const { provider } = setup();
    expect(await provider.requery(reference, 'CF-bill-1', quote())).toMatchObject({
      status: 'SUCCEEDED',
      reference,
      amount: '1000.00',
      providerFee: '25.00',
    });
  });
  it.each([
    { status: undefined },
    { customer_reference: 'wrong' },
    { currency: 'USD' },
    { customer_id: '08000000004' },
    { amount: '999.00' },
    { fee: 0 },
    { tx_ref: 'different' },
    { biller_code: 'WRONG' },
    { product_code: 'WRONG' },
  ])('holds uncertain or mismatched receipt evidence %j', async (patch) => {
    const { provider, fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'success', data: { ...settlement(), ...patch } })),
    );
    expect((await provider.requery(reference, 'CF-bill-1', quote())).status).toBe('PENDING');
  });
  it('returns a prepaid token only for verified successful delivery', async () => {
    const { provider, fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'success',
          data: { ...settlement(), extra: '1234-5678-9012-3456' },
        }),
      ),
    );
    expect((await provider.requery(reference, 'CF-bill-1', quote())).rechargeToken).toBe(
      '1234-5678-9012-3456',
    );
  });
  it('sanitizes IP-whitelist failures and does not treat an error as an empty catalog', async () => {
    const { provider, fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'error', message: 'IP whitelist secret-fixture' }), {
        status: 400,
      }),
    );
    await expect(provider.catalog()).rejects.toThrow('temporarily unavailable');
  });
  it('matches Nigerian local/E164 phone variants without accepting a different recipient', async () => {
    const { provider, fetcher } = setup();
    fetcher.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'success',
          data: { tx_ref: 'CF-bill-1', phone_number: '+2348000000003', amount: 1000, fee: 25 },
        }),
      ),
    );
    expect(await provider.purchase(reference, quote())).toEqual({ transactionId: 'CF-bill-1' });
    fetcher.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'success',
          data: { ...settlement(), customer_id: '2348000000003' },
        }),
      ),
    );
    expect((await provider.requery(reference, 'CF-bill-1', quote())).status).toBe('SUCCEEDED');
  });
});
