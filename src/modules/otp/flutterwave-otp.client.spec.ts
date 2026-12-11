import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FlutterwaveOtpClient } from './flutterwave-otp.client.js';
import { OtpSendError } from './otp-sender.interface.js';
import { normalizeVerificationPhone } from './phone-verification.service.js';

const customer = { name: 'Bonde Testing', email: 'qa@example.com', phone: '+2348000000003' };
const config = {
  get: vi.fn((key: string) =>
    key === 'finance' ? { flutterwaveSecretKey: 'FLWSECK_TEST-fixture' } : { sender: 'Bonde' },
  ),
} as never;
const reply = (body: object, status = 200) => new Response(JSON.stringify(body), { status });
describe('Flutterwave SMS OTP client', () => {
  beforeEach(() => vi.stubGlobal('fetch', vi.fn()));
  afterEach(() => vi.unstubAllGlobals());
  it('uses six digits, SMS only, five minutes and never returns the provider plaintext code', async () => {
    vi.mocked(fetch).mockResolvedValue(
      reply({
        status: 'success',
        data: [
          {
            medium: 'sms',
            reference: 'CF-qa-1',
            otp: '654321',
            expiry: new Date(Date.now() + 300000).toISOString(),
          },
        ],
      }),
    );
    const result = await new FlutterwaveOtpClient(config).create(customer);
    expect(result).toEqual({ reference: 'CF-qa-1', expiresAt: expect.any(Date) });
    expect(result).not.toHaveProperty('otp');
    const [url, options] = vi.mocked(fetch).mock.calls[0]!;
    expect(url).toBe('https://api.flutterwave.com/v3/otps');
    expect(JSON.parse(options!.body as string)).toEqual({
      length: 6,
      customer: { ...customer, name: 'Bonde Test', phone: '2348000000003' },
      sender: 'Bonde',
      send: true,
      medium: ['sms'],
      expiry: 5,
    });
    expect(options!.headers).toMatchObject({ Authorization: 'Bearer FLWSECK_TEST-fixture' });
  });
  it('validates the stored reference with the entered code, including leading zeros', async () => {
    vi.mocked(fetch).mockResolvedValue(reply({ status: 'success', data: null }));
    expect(await new FlutterwaveOtpClient(config).validate('CF-qa-1', '001234')).toBe(true);
    expect(vi.mocked(fetch).mock.calls[0]![0]).toBe(
      'https://api.flutterwave.com/v3/otps/CF-qa-1/validate',
    );
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string)).toEqual({
      otp: '001234',
    });
  });
  it('rejects an incorrect provider code without treating it as verified', async () => {
    vi.mocked(fetch).mockResolvedValue(reply({ status: 'error', message: 'Invalid OTP' }, 400));
    expect(await new FlutterwaveOtpClient(config).validate('CF-qa-1', '111111')).toBe(false);
  });
  it.each([401, 403, 429, 500])(
    'fails closed on HTTP %s without leaking provider code or key',
    async (status) => {
      vi.mocked(fetch).mockResolvedValue(
        reply({ status: 'error', message: 'secret 654321 FLWSECK_TEST-fixture' }, status),
      );
      await expect(new FlutterwaveOtpClient(config).create(customer)).rejects.toThrow(
        new OtpSendError('Flutterwave OTP request failed (HTTP ' + status + ')'),
      );
    },
  );
  it.each([
    {},
    { status: 'success', data: [] },
    { status: 'success', data: [{ medium: 'email', reference: 'x' }] },
    { status: 'success', data: [{ medium: 'sms', reference: 'x', expiry: '2020-01-01' }] },
  ])('rejects malformed or expired challenge metadata', async (body) => {
    vi.mocked(fetch).mockResolvedValue(reply(body));
    await expect(new FlutterwaveOtpClient(config).create(customer)).rejects.toBeInstanceOf(
      OtpSendError,
    );
  });
  it('distinguishes provider funding failure from a wrong code without exposing response data', async () => {
    vi.mocked(fetch).mockResolvedValue(
      reply({ status: 'error', message: "Insufficient funds in merchant's NGN wallet" }, 400),
    );
    await expect(new FlutterwaveOtpClient(config).validate('CF-qa-1', '123456')).rejects.toThrow(
      'NGN balance is insufficient',
    );
  });
  it('fails closed on a timeout and when unconfigured', async () => {
    vi.mocked(fetch).mockRejectedValue(new Error('request contains secret'));
    await expect(new FlutterwaveOtpClient(config).create(customer)).rejects.toThrow(
      'temporarily unavailable',
    );
    const empty = { get: (key: string) => (key === 'finance' ? {} : { sender: 'Bonde' }) } as never;
    await expect(new FlutterwaveOtpClient(empty).create(customer)).rejects.toThrow(
      'not configured',
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('normalizes supported Nigerian and international numbers, rejecting arbitrary text', () => {
    expect(normalizeVerificationPhone('08000000003')).toBe('+2348000000003');
    expect(normalizeVerificationPhone('2348000000003')).toBe('+2348000000003');
    expect(normalizeVerificationPhone('+1 (650) 555-0123')).toBe('+16505550123');
    expect(() => normalizeVerificationPhone('abc')).toThrow();
  });
  it.each([
    ['production', 'FLWSECK_TEST-fixture'],
    ['sandbox', 'FLWSECK-live-fixture'],
  ])('refuses mismatched %s credentials before any provider request', async (environment, key) => {
    const cfg = {
      get: (name: string) =>
        name === 'finance' ? { environment, flutterwaveSecretKey: key } : { sender: 'Bonde' },
    } as never;
    await expect(new FlutterwaveOtpClient(cfg).create(customer)).rejects.toThrow('does not match');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('uses live credentials and actual delivery in production without returning a response OTP', async () => {
    const cfg = {
      get: (name: string) =>
        name === 'finance'
          ? { environment: 'production', flutterwaveSecretKey: 'FLWSECK-live-fixture' }
          : { sender: 'Bonde' },
    } as never;
    vi.mocked(fetch).mockResolvedValue(
      reply({
        status: 'success',
        data: [
          {
            medium: 'sms',
            reference: 'CF-live-fixture',
            otp: '654321',
            expiry: new Date(Date.now() + 300000).toISOString(),
          },
        ],
      }),
    );
    const result = await new FlutterwaveOtpClient(cfg).create(customer);
    expect(result).not.toHaveProperty('otp');
    expect(JSON.parse(vi.mocked(fetch).mock.calls[0]![1]!.body as string).send).toBe(true);
    expect(vi.mocked(fetch).mock.calls[0]![1]!.headers).toMatchObject({
      Authorization: 'Bearer FLWSECK-live-fixture',
    });
  });
});
