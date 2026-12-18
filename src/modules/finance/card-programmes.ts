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

// New issuance is NGN Verve only. Routing remains private; runtime customer pricing is fixed in configuration.
const brandsByCurrency = { NGN: ['Verve'] } as const;
export const defaultCardBrand = { NGN: 'Verve', USD: 'MasterCard' } as const;

export function cardProgrammes(c: FinanceConfig, currency: string): CardProgramme[] {
  if (currency !== 'NGN') return [];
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
