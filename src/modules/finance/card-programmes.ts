import { BadRequestException } from '@nestjs/common';
import type { FinanceConfig } from './finance.config.js';

// Retain historical brands for stored snapshots and reconciliation.
export const cardBrands = ['Verve', 'AfriGo', 'MasterCard', 'Visa'] as const;
export type CardBrand = (typeof cardBrands)[number];
export interface CardProgramme {
  brand: CardBrand;
  issueFee: string;
  fundingSourceId: string;
  settlementId: string;
}

// Product policy is fixed in code; credentials, pricing and account IDs remain private config.
const brandsByCurrency = { NGN: ['Verve'], USD: ['Visa', 'MasterCard'] } as const;
export const defaultCardBrand = { NGN: 'Verve', USD: 'MasterCard' } as const;

export function cardProgrammes(c: FinanceConfig, currency: string): CardProgramme[] {
  if (currency !== 'NGN' && currency !== 'USD') return [];
  return brandsByCurrency[currency].map((brand) => ({
    brand,
    issueFee: currency === 'NGN' ? c.ngnIssueFee : c.usdIssueFee,
    fundingSourceId: currency === 'NGN' ? c.ngnFundingSourceId : c.usdFundingSourceId,
    settlementId: currency === 'NGN' ? c.ngnSettlementId : c.usdSettlementId,
  }));
}

export function selectCardProgramme(
  c: FinanceConfig,
  currency: string,
  brand?: string,
): CardProgramme {
  const selected = brand ?? defaultCardBrand[currency as keyof typeof defaultCardBrand];
  const programme = cardProgrammes(c, currency).find((p) => p.brand === selected);
  if (!programme)
    throw new BadRequestException('This card brand is not available for this currency');
  return programme;
}
