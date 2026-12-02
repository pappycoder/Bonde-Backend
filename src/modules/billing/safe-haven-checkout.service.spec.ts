import { describe, expect, it, vi } from 'vitest';
import { billingDate } from './billing.catalog.js';
import { SafeHavenCheckout } from './safe-haven-checkout.service.js';

function fixture(overrides: Record<string, unknown> = {}) {
  const finance = {
    environment: 'sandbox',
    safeHavenClientId: 'public-oauth-client',
    safeHavenIssuer: 'fixture-issuer',
    safeHavenPrivateKey: 'private-fixture-never-export',
    safeHavenBaseUrl: 'https://api.sandbox.safehavenmfb.com',
    safeHavenBankCode: '999240',
    treasuryAccountNumber: '0000000000',
    ...overrides,
  };
  const call = vi.fn();
  const provider = new SafeHavenCheckout(
    { get: (key: string) => (key === 'finance' ? finance : 'https://api.example.test') } as never,
    { call } as never,
  );
  return { provider, call };
}
const paid = () => ({
  referenceCode: 'owned-reference',
  currencyCode: 'NGN',
  amount: 5000,
  status: 'Paid',
  settlementStatus: '00',
  isDeleted: false,
  settlementAccount: { bankCode: '999240', accountNumber: '0000000000' },
  paymentDetails: { type: 'transfer', sessionId: '999240261202123456123456789012' },
});
describe('Safe Haven bank-transfer checkout', () => {
  it('returns only public Checkout.js configuration with the exact server-defined price and reference', () => {
    const { provider, call } = fixture();
    const config = provider.checkout(
      { id: 'owned-order', amount: '72000.00', currency: 'NGN' },
      { name: 'Test Buyer', email: 'test@example.test', phone: '+2348000000000' },
    );
    expect(config).toMatchObject({
      environment: 'sandbox',
      clientId: 'public-oauth-client',
      referenceCode: 'bonde-billing-owned-order',
      amount: 72000,
      currency: 'NGN',
      feeBearer: 'account',
      settlementAccount: { bankCode: '999240', accountNumber: '0000000000' },
      webhookUrl: 'https://api.example.test/api/billing/webhooks/safe-haven',
    });
    expect(JSON.stringify(config)).not.toContain('private-fixture');
    expect(JSON.stringify(config)).not.toContain('fixture-issuer');
    expect(call).not.toHaveBeenCalled();
  });
  it('requires customer contact details before opening checkout', () => {
    expect(() =>
      fixture().provider.checkout(
        { id: 'order', amount: '5000.00', currency: 'NGN' },
        { name: 'Test', email: 'test@example.test' },
      ),
    ).toThrow('phone number');
  });
  it.each([
    { safeHavenBaseUrl: 'https://api.safehavenmfb.com' },
    { safeHavenBankCode: '090286' },
    { safeHavenPrivateKey: '' },
    { treasuryAccountNumber: '' },
    {
      environment: 'production',
      safeHavenBaseUrl: 'https://api.safehavenmfb.com',
      safeHavenBankCode: '090286',
    },
  ])('fails closed for mismatched or unapproved banking configuration %j', (config) => {
    expect(fixture(config).provider.enabled()).toBe(false);
  });
  it('uses the authenticated Safe Haven verify endpoint and confirmed settlement evidence', async () => {
    const { provider, call } = fixture();
    call.mockResolvedValue(paid());
    expect(await provider.verify('owned-reference')).toEqual({
      id: '999240261202123456123456789012',
      reference: 'owned-reference',
      currency: 'NGN',
      amount: '5000',
      successful: true,
    });
    expect(call).toHaveBeenCalledWith('/checkout/owned-reference/verify');
  });
  it.each([
    { status: 'Pending' },
    { settlementStatus: '01' },
    { isDeleted: true },
    { settlementAccount: { bankCode: '999240', accountNumber: '1111111111' } },
    { settlementAccount: { bankCode: '090286', accountNumber: '0000000000' } },
    { paymentDetails: { type: 'card' } },
  ])('does not grant value without matching settled bank-transfer evidence %j', async (change) => {
    const { provider, call } = fixture();
    call.mockResolvedValue({ ...paid(), ...change });
    expect((await provider.verify('owned-reference')).successful).toBe(false);
  });
  it('does not mistake a provider outage for a successful or cancelled payment', async () => {
    const { provider, call } = fixture();
    call.mockRejectedValue(new Error('timeout'));
    await expect(provider.verify('owned-reference')).rejects.toThrow('could not be confirmed');
  });
});
describe('calendar billing boundaries', () => {
  it.each([
    ['2026-01-31T12:00:00Z', 1, '2026-02-28T12:00:00.000Z'],
    ['2026-01-31T12:00:00Z', 2, '2026-03-31T12:00:00.000Z'],
    ['2024-02-29T12:00:00Z', 12, '2025-02-28T12:00:00.000Z'],
  ])('clamps %s plus %s months without changing the original anchor', (start, months, end) => {
    expect(billingDate(new Date(start), months as number).toISOString()).toBe(end);
  });
});
