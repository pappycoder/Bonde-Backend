import { describe, expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { allocateDeposit, checkoutQuote, depositQuote, depositTariff } from './deposit-pricing.js';
const d = (value: string) => new Prisma.Decimal(value);
describe('customer-paid deposit pricing', () => {
  it('grosses up the requested wallet credit, including fees on the added fee amount', () => {
    const q = depositQuote('10000');
    expect(q).toMatchObject({
      walletCredit: '10000.00',
      bondeFee: '200.00',
      totalToSend: '10424.12',
      flutterwaveFee: '208.48',
      vat: '15.64',
    });
    expect(d(q.totalToSend).sub(q.providerFee).sub(q.bondeFee).toFixed(2)).toBe(q.walletCredit);
  });
  it.each(['0.01', '0.99', '1', '100', '1000', '10000', '50000', '1000000', '999999999999.99'])(
    'quotes and reconciles exactly in kobo: %s',
    (amount) => {
      const q = depositQuote(amount),
        gross = d(q.totalToSend),
        tariff = depositTariff(gross);
      const a = allocateDeposit(gross, tariff.providerFee, gross.sub(tariff.providerFee));
      expect(a.walletCredit.toFixed(2)).toBe(q.walletCredit);
      expect(a.bondeFee.toFixed(2)).toBe(q.bondeFee);
      expect(a.walletCredit.add(a.bondeFee).add(a.providerFeePayable).equals(a.settled)).toBe(true);
    },
  );
  it.each([
    '0',
    '-1',
    '1e5',
    '1.001',
    'NaN',
    'Infinity',
    '001',
    '9999999999999',
    undefined,
    ['100'],
  ])('rejects invalid wallet amounts: %s', (value) =>
    expect(() => depositQuote(value as string)).toThrow(),
  );
  it('nets any unquoted amount received rather than crediting the requested amount', () => {
    const a = allocateDeposit(d('10000'), d('215'), d('9785'));
    expect(a.walletCredit.toFixed(2)).toBe('9593.13');
    expect(a.bondeFee.toFixed(2)).toBe('191.87');
    expect(a.providerFeePayable.toFixed(2)).toBe('0.00');
  });
  it('does not deduct VAT twice when the verified settlement already includes it', () => {
    const a = allocateDeposit(d('10000'), d('200'), d('9785'));
    expect(a.providerFee.toFixed(2)).toBe('215.00');
    expect(a.providerFeePayable.isZero()).toBe(true);
  });
  it('reserves unmatched provider fees as a liability, not Bonde revenue', () => {
    const a = allocateDeposit(d('10000'), d('200'), d('9800'));
    expect(a.providerFeePayable.toFixed(2)).toBe('15.00');
    expect(a.walletCredit.toFixed(2)).toBe('9593.13');
    expect(a.bondeFee.toFixed(2)).toBe('191.87');
  });
  it('recovers higher verified charges without inventing provider income or unbacked wallet value', () => {
    const a = allocateDeposit(d('10000'), d('225'), d('9775'));
    expect(a.providerFee.toFixed(2)).toBe('225.00');
    expect(a.walletCredit.add(a.bondeFee).equals(a.settled)).toBe(true);
  });
  it.each([
    ['100', '0', '101'],
    ['100', '101', '99'],
    ['100', '0', '0'],
    ['100', '100', '99'],
  ])('refuses inconsistent settlement evidence: %j', (gross, fee, settled) =>
    expect(() => allocateDeposit(d(gross), d(fee), d(settled))).toThrow(),
  );
});

describe('customer-paid hosted checkout pricing', () => {
  it.each(['0.01', '1000', '5000', '6000', '72000'])(
    'recovers provider fees without a Bonde deposit fee: %s',
    (amount) => {
      const q = checkoutQuote(amount);
      expect(d(q.totalToSend).sub(q.providerFee).equals(amount)).toBe(true);
      expect(q).not.toHaveProperty('bondeFee');
      expect(q.productAmount).toBe(d(amount).toFixed(2));
    },
  );
});
