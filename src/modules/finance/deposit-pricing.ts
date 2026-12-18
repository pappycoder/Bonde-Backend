import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ProviderError } from './providers.js';

export const depositPricingVersion = 'ngn-deposit-v1';
const BONDE_RATE = new Prisma.Decimal('0.02');
const FLUTTERWAVE_RATE = new Prisma.Decimal('0.02');
const VAT_RATE = new Prisma.Decimal('0.075');
const cent = new Prisma.Decimal('0.01');
const round = (value: Prisma.Decimal) => value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);

export function depositTariff(gross: Prisma.Decimal) {
  const flutterwaveFee = round(gross.mul(FLUTTERWAVE_RATE));
  const vat = round(flutterwaveFee.mul(VAT_RATE));
  return { flutterwaveFee, vat, providerFee: flutterwaveFee.add(vat) };
}

/** The requested amount is wallet value. Both charges are added, never taken from that quote. */
function incomingQuote(value: string, includeBondeFee: boolean) {
  if (typeof value !== 'string' || !/^(0|[1-9]\d{0,11})(\.\d{1,2})?$/.test(value))
    throw new BadRequestException(
      'Enter a valid NGN wallet amount with at most two decimal places',
    );
  const walletCredit = new Prisma.Decimal(value);
  if (walletCredit.lte(0)) throw new BadRequestException('Wallet amount must be greater than zero');
  const bondeFee = walletCredit
    .mul(includeBondeFee ? BONDE_RATE : 0)
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_CEIL);
  const required = walletCredit.add(bondeFee);
  let totalToSend = required.div('0.9785').toDecimalPlaces(2, Prisma.Decimal.ROUND_CEIL);
  while (totalToSend.sub(depositTariff(totalToSend).providerFee).lt(required))
    totalToSend = totalToSend.add(cent);
  while (
    totalToSend
      .sub(cent)
      .sub(depositTariff(totalToSend.sub(cent)).providerFee)
      .gte(required)
  )
    totalToSend = totalToSend.sub(cent);
  const tariff = depositTariff(totalToSend);
  return {
    version: depositPricingVersion,
    currency: 'NGN',
    feeBearer: 'customer',
    walletCredit: walletCredit.toFixed(2),
    bondeFee: bondeFee.toFixed(2),
    flutterwaveFee: tariff.flutterwaveFee.toFixed(2),
    vat: tariff.vat.toFixed(2),
    providerFee: tariff.providerFee.toFixed(2),
    totalFees: totalToSend.sub(walletCredit).toFixed(2),
    totalToSend: totalToSend.toFixed(2),
    bondeRate: includeBondeFee ? '0.02' : '0.00',
    flutterwaveRate: '0.02',
    vatRate: '0.075',
    estimated: true,
  };
}

export function depositQuote(value: string) {
  return incomingQuote(value, true);
}
export function checkoutQuote(value: string) {
  const {
    walletCredit,
    bondeFee: _bondeFee,
    bondeRate: _bondeRate,
    ...quote
  } = incomingQuote(value, false);
  return { ...quote, version: 'ngn-checkout-v1', productAmount: walletCredit };
}

/** Net every received transfer independently, including unquoted, partial and excess transfers. */
export function allocateDeposit(
  gross: Prisma.Decimal,
  reportedFee: Prisma.Decimal,
  settled: Prisma.Decimal,
) {
  if (
    [gross, reportedFee, settled].some(
      (v) => !v.isFinite() || v.isNegative() || v.decimalPlaces() > 2,
    ) ||
    gross.lte(0) ||
    settled.lte(0) ||
    settled.gt(gross) ||
    reportedFee.gt(gross)
  )
    throw new ProviderError(false, 502);
  const tariff = depositTariff(gross);
  const deducted = gross.sub(settled);
  // Recover all independently verified costs. Reserve any quoted provider charge
  // not yet reflected in settlement; it is a liability, never Bonde revenue.
  const providerFee = Prisma.Decimal.max(tariff.providerFee, reportedFee, deducted);
  const providerFeePayable = providerFee.sub(deducted);
  const available = gross.sub(providerFee);
  if (available.lte(0)) throw new ProviderError(false, 409);
  const walletCredit = available
    .div(BONDE_RATE.add(1))
    .toDecimalPlaces(2, Prisma.Decimal.ROUND_FLOOR);
  if (walletCredit.lte(0)) throw new ProviderError(false, 409);
  const bondeFee = available.sub(walletCredit);
  return { ...tariff, providerFee, providerFeePayable, walletCredit, bondeFee, settled };
}
