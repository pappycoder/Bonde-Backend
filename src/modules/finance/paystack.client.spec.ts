import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { PaystackBankSetupDto } from './finance.dto.js';
import { PaystackClient, fromKobo, toKobo, paystackWithdrawalFee } from './paystack.client.js';

function fixture(overrides = {}) {
  return new PaystackClient({
    get: () => ({
      environment: 'sandbox',
      paystackSecretKey: 'sk_test_fixture',
      paystackPreferredBank: 'test-bank',
      ...overrides,
    }),
  } as never);
}
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
describe('Paystack credential, webhook and money boundaries', () => {
  it('loads an unpaginated catalog larger than 100 banks in one request', async () => {
    const rows = Array.from({ length: 299 }, (_, i) => ({ name: `Bank ${i}`, code: String(i) }));
    const client = fixture();
    const call = vi.spyOn(client, 'call').mockResolvedValue([...rows, rows[0]]);
    await expect(client.banks()).resolves.toEqual(rows);
    expect(call).toHaveBeenCalledExactlyOnceWith(
      '/bank?country=nigeria&currency=NGN&use_cursor=false',
    );
  });
  it.each([
    { kind: 'non-array', rows: {} },
    { kind: 'invalid bank', rows: [{ name: 'Bank', code: null }] },
    { kind: 'oversized', rows: Array(10001).fill({ name: 'Bank', code: '1' }) },
  ])('rejects $kind bank catalogs', async ({ rows }) => {
    const client = fixture();
    vi.spyOn(client, 'call').mockResolvedValue(rows);
    await expect(client.banks()).rejects.toMatchObject({ status: 502 });
  });
  it('requires literal consent and does not coerce the string false into approval', async () => {
    for (const consent of [false, 'false', 'true', 1, null]) {
      const dto = plainToInstance(
        PaystackBankSetupDto,
        { consent },
        { enableImplicitConversion: true },
      );
      expect((await validate(dto)).some((error) => error.property === 'consent')).toBe(true);
    }
    const dto = plainToInstance(
      PaystackBankSetupDto,
      { consent: true },
      { enableImplicitConversion: true },
    );
    expect((await validate(dto)).some((error) => error.property === 'consent')).toBe(false);
  });
  it.each([
    { environment: 'production' },
    { paystackSecretKey: 'sk_live_fixture' },
    { paystackSecretKey: '' },
    { paystackPreferredBank: 'wema-bank' },
  ])('rejects mismatched credentials/environment %j', (override) =>
    expect(fixture(override).enabled()).toBe(false),
  );
  it('requires explicit programme approval and a live bank for production', () => {
    const live = {
      environment: 'production',
      paystackSecretKey: 'sk_live_fixture',
      paystackPreferredBank: 'titan-paystack',
    };
    expect(fixture(live).enabled()).toBe(false);
    expect(fixture({ ...live, paystackApproved: true }).enabled()).toBe(true);
  });
  it('verifies exact raw bytes, rejects tampering and malformed signatures', () => {
    const client = fixture(),
      body = Buffer.from('{"event":"charge.success"}');
    const signature = createHmac('sha512', 'sk_test_fixture').update(body).digest('hex');
    expect(() => client.verifySignature(body, signature)).not.toThrow();
    expect(() => client.verifySignature(Buffer.from(body.toString() + ' '), signature)).toThrow();
    for (const invalid of [undefined, '', 'ab', 'g'.repeat(128), '0'.repeat(128)])
      expect(() => client.verifySignature(body, invalid)).toThrow();
    expect(() => client.verifySignature(undefined, signature)).toThrow();
  });
  it.each([NaN, Infinity, -1, 1.1, '100', null, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid provider kobo %s',
    (n) => expect(() => fromKobo(n)).toThrow(),
  );
  it('preserves exact money and refuses rounding', () => {
    expect(toKobo('999999999999.99')).toBe(99999999999999);
    expect(fromKobo(101).toFixed(2)).toBe('1.01');
    for (const n of ['0.001', '-1', 'NaN', '90071992547410']) expect(() => toKobo(n)).toThrow();
  });
  it.each([
    ['5000', '10.00'],
    ['5000.01', '25.00'],
    ['9999.99', '25.00'],
    ['10000', '75.00'],
    ['50000', '75.00'],
    ['50000.01', '100.00'],
  ])('quotes withdrawal fee for %s including duty', (amount, fee) =>
    expect(paystackWithdrawalFee(amount)).toBe(fee),
  );
  it('does not retry an ambiguous money-moving request or log provider errors', async () => {
    const fetch = vi.fn().mockRejectedValue(new Error('private upstream body'));
    vi.stubGlobal('fetch', fetch);
    await expect(
      fixture().call('/transfer', 'POST', { reference: 'one-reference' }),
    ).rejects.toMatchObject({ definitive: false, status: 0 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('treats HTTP 200 with a failed status as an uncertain outcome', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ status: false, message: 'secret details' }))),
    );
    await expect(fixture().call('/transfer', 'POST', {})).rejects.toMatchObject({
      definitive: false,
    });
  });
});

describe('timestamped Paystack webhook signatures', () => {
  const now = 1760000000;
  const secret = 'whsec_fixture';
  const body = Buffer.from('{"event":"ping","data":{"amount":1.50}}');
  const signed = (timestamp = now, bytes = body, signingSecret = secret) =>
    `t=${timestamp},v1=whk_current:${createHmac('sha512', signingSecret).update(`${timestamp}.`).update(bytes).digest('hex')}`;
  const client = () => fixture({ paystackWebhookSigningSecret: secret });
  it('authenticates exact raw bytes and accepts a matching signature during key rotation', () => {
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    expect(() => client().verifySignature(body, undefined, signed())).not.toThrow();
    expect(() =>
      client().verifySignature(
        body,
        undefined,
        `future=ignored,v1=whk_old:${'0'.repeat(128)},${signed()}`,
      ),
    ).not.toThrow();
    expect(() =>
      client().verifySignature(
        Buffer.from('{"event":"ping","data":{"amount":1.5}}'),
        undefined,
        signed(),
      ),
    ).toThrow();
    expect(() =>
      client().verifySignature(body, undefined, signed(now, body, 'whsec_wrong')),
    ).toThrow();
  });
  it.each([-301, 301])('rejects a webhook with %s seconds of clock difference', (offset) => {
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    expect(() => client().verifySignature(body, undefined, signed(now + offset))).toThrow(
      'Invalid provider webhook',
    );
  });
  it.each([-300, 300])('accepts the documented %s-second boundary', (offset) => {
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    expect(() => client().verifySignature(body, undefined, signed(now + offset))).not.toThrow();
  });
  it.each([
    '',
    't=not-a-number',
    't=Infinity',
    't=-1',
    't=1760000000.1',
    't=1760000000,t=1760000000',
    't=1760000000,v1=whk_missing:ab',
    'v1=whk_missing:' + '0'.repeat(128),
    't=1760000000,v1=no-key-id:' + '0'.repeat(128),
    't=9007199254740992,v1=whk_missing:' + '0'.repeat(128),
    'x'.repeat(8193),
  ])('rejects malformed modern signature %s', (header) => {
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    expect(() => client().verifySignature(body, undefined, header)).toThrow(
      'Invalid provider webhook',
    );
  });
  it('does not downgrade to a valid legacy signature after modern verification fails', () => {
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const legacy = createHmac('sha512', 'sk_test_fixture').update(body).digest('hex');
    expect(() => client().verifySignature(body, legacy, signed(now - 301))).toThrow();
    expect(() => client().verifySignature(body, legacy)).toThrow();
    expect(() => fixture().verifySignature(body, legacy, signed())).toThrow(
      'signing is not configured',
    );
  });
  it('rejects absent raw bytes before processing a modern event', () => {
    expect(() => client().verifySignature(undefined, undefined, signed())).toThrow();
  });
});
