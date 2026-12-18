import { FlutterwaveClient } from './flutterwave.client.js';
import { cardProgrammes, defaultCardBrand } from './card-programmes.js';
import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import type { Currency } from './finance.types.js';

@Injectable()
export class FinanceCapabilities {
  constructor(private readonly config: ConfigService<AppConfig, true>) {}
  private flutterwave() {
    return new FlutterwaveClient(this.config).enabled();
  }
  get enabled() {
    return this.config.get('finance').enabled;
  }
  assertEnabled() {
    if (!this.enabled) throw new ServiceUnavailableException('Live finance is not enabled');
  }
  assertCurrency(currency: Currency) {
    this.assertEnabled();
    if (!this.view().currencies[currency].enabled)
      throw new ServiceUnavailableException(`${currency} cards are not available yet`);
  }
  /** Bank lookups do not require a configured card issuer or card programme. */
  assertBanking() {
    this.assertEnabled();
    if (!this.flutterwave())
      throw new ServiceUnavailableException('Flutterwave banking is not configured or approved');
  }
  view() {
    const c = this.config.get('finance');
    const bankConfigured = this.flutterwave();
    const environmentValid =
      c.sudoBaseUrl ===
      (c.environment === 'production'
        ? 'https://api.sudo.cards'
        : 'https://api.sandbox.sudo.cards');
    const configured =
      c.enabled &&
      environmentValid &&
      !!c.sudoKey &&
      !!c.sudoBusinessId &&
      !!c.sudoWebhookToken &&
      bankConfigured &&
      !!c.jobToken &&
      c.feesVerified &&
      c.treasuryVerified;
    const programmes = cardProgrammes(c, 'NGN').filter(
      (p) => p.brand && p.fundingSourceId && p.settlementId,
    );
    const defaultProgramme = programmes[0];
    const ngn = configured && c.ngnEnabled && programmes.length > 0;
    // USD stays gated: a rate endpoint is not an executable, guaranteed two-way FX contract.
    return {
      bankingProvider: 'flutterwave',
      bankSetup: 'BVN_BANK_ACCOUNT',
      depositFeeBearer: 'customer',
      depositPricing: {
        bondeRate: '0.02',
        flutterwaveRate: '0.02',
        vatRate: '0.075',
        quoteRequired: true,
      },
      withdrawalFeeMode: 'FLUTTERWAVE_QUOTE',
      cardControlsVersion: 2,
      normalClosureSupported: false,
      enabled: c.enabled,
      bankingConfigured: c.enabled && bankConfigured,
      environment: c.environment,
      configured,
      allocationMode: 'SEPARATE',
      currencies: {
        NGN: {
          enabled: ngn,
          issueFee: defaultProgramme?.issueFee ?? c.ngnIssueFee,
          defaultBrand: defaultCardBrand.NGN,
          programmes: ngn ? programmes.map(({ brand, issueFee }) => ({ brand, issueFee })) : [],
        },
        USD: {
          enabled: false,
          defaultBrand: defaultCardBrand.USD,
          programmes: [],
          issueFee: c.usdIssueFee,
          reason: 'USD_PROGRAMME_VALIDATION_REQUIRED',
        },
      },
      fx: { enabled: false, reason: 'EXECUTABLE_TWO_WAY_FX_NOT_VERIFIED' },

      markup: '0.00',
    };
  }
}
