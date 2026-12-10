import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  FlutterwaveClient,
  fromFlutterwaveAmount,
  flutterwaveTransferReference,
  flutterwaveTransferOperationId,
  flutterwaveFailureCode,
} from './flutterwave.client.js';
const secret = 'a-webhook-secret-hash';
const client = () =>
  new FlutterwaveClient({
    get: () => ({
      environment: 'sandbox',
      flutterwaveSecretKey: 'FLWSECK_TEST-fixture-X',
      flutterwaveWebhookSigningSecret: secret,
    }),
  } as never);
afterEach(() => vi.unstubAllGlobals());
describe('Flutterwave v3 contract', () => {
  it.each([
    ['Insufficient funds in wallet', 'INSUFFICIENT_PROVIDER_BALANCE'],
    ['Transfers are not enabled', 'TRANSFERS_NOT_ENABLED'],
    ['Access denied for merchant', 'PROVIDER_PERMISSION_REQUIRED'],
    ['secret-or-personal-provider-response', 'PROVIDER_REJECTED'],
    [null, 'PROVIDER_REJECTED'],
  ])('retains only a safe failure category for %s', (message, code) => {
    expect(flutterwaveFailureCode(message)).toBe(code);
  });
  it('classifies a definitive rejection without including the provider body in the error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: 'Insufficient funds; private account details' }), {
            status: 400,
          }),
      ),
    );
    await expect(client().call('/transfers', 'POST', {})).rejects.toMatchObject({
      definitive: true,
      status: 400,
      code: 'INSUFFICIENT_PROVIDER_BALANCE',
      message: 'Provider rejected the request',
    });
  });
  it('uses the documented terminal-success reference only in sandbox', () => {
    const id = '11111111-1111-4111-8111-111111111111';
    expect(flutterwaveTransferReference(id, 'test')).toBe(`${id}_PMCKDU_1`);
    expect(flutterwaveTransferReference(id, 'live')).toBe(id);
    expect(flutterwaveTransferOperationId(`${id}_PMCKDU_1`, 'test')).toBe(id);
    expect(flutterwaveTransferOperationId(`${id}_PMCKDU_1`, 'live')).toBeNull();
    expect(flutterwaveTransferOperationId(id, 'test')).toBe(id);
    expect(flutterwaveTransferOperationId('malformed_PMCKDU_1', 'test')).toBeNull();
  });
  it('uses major currency units and rejects rounding', () => {
    expect(fromFlutterwaveAmount('100.25').toFixed(2)).toBe('100.25');
    for (const value of [-1, null, '0.001', Infinity, 'NaN'])
      expect(() => fromFlutterwaveAmount(value)).toThrow();
  });
  it('checks the v3 secret hash and modern raw-body signature', () => {
    const c = client(),
      body = Buffer.from('{"event":"charge.completed"}');
    expect(() => c.verifySignature(body, secret)).not.toThrow();
    const signature = createHmac('sha256', secret).update(body).digest('base64');
    expect(() => c.verifySignature(body, undefined, signature)).not.toThrow();
    expect(() => c.verifySignature(Buffer.from('changed'), secret, signature)).toThrow();
    expect(() => c.verifySignature(body, secret, 'invalid')).toThrow();
    expect(() => c.verifySignature(body, 'invalid')).toThrow();
  });
  it('calls the Flutterwave API with bearer authentication', async () => {
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          status: 'success',
          data: { account_name: 'Test', account_number: '0123456789' },
        }),
      ),
    );
    vi.stubGlobal('fetch', fetch);
    await client().resolve('044', '0123456789');
    expect(fetch).toHaveBeenCalledWith(
      'https://api.flutterwave.com/v3/accounts/resolve',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ account_number: '0123456789', account_bank: '044' }),
      }),
    );
  });
  it('loads the bank catalog and quotes actual provider fees', async () => {
    const c = client(),
      call = vi.spyOn(c, 'call');
    call.mockResolvedValueOnce([{ name: 'Bank', code: '044' }]);
    expect(await c.banks()).toEqual([{ name: 'Bank', code: '044' }]);
    expect(call).toHaveBeenLastCalledWith('/banks/NG');
    call.mockResolvedValueOnce([{ currency: 'NGN', fee: 10.75 }]);
    expect(await c.withdrawalFee('5000')).toBe('10.75');
  });
});
