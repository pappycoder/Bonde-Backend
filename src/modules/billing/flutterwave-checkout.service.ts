import { Injectable, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { FlutterwaveClient, fromFlutterwaveAmount } from '../finance/flutterwave.client.js';
import { object, string, ProviderError } from '../finance/providers.js';
export interface VerifiedPayment {
  id: string;
  reference: string;
  amount: string;
  currency: string;
  successful: boolean;
  settledAmount?: string;
  chargedAmount?: string;
}

@Injectable()
export class FlutterwaveCheckout {
  constructor(
    private readonly client: FlutterwaveClient,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}
  enabled() {
    const finance = this.config.get('finance');
    return (
      (finance.environment === 'sandbox' ||
        (finance.enabled && finance.feesVerified && finance.treasuryVerified)) &&
      this.client.enabled() &&
      this.config.get('publicUrl', { infer: true }).startsWith('https://')
    );
  }
  async checkout(
    order: { id: string; amount: string; currency: string; checkoutPricing?: unknown },
    customer: { email: string },
  ) {
    if (!this.enabled())
      throw new ServiceUnavailableException('Flutterwave checkout is not configured');
    if (order.currency !== 'NGN')
      throw new BadRequestException('Bank-transfer checkout supports NGN only');
    if (order.checkoutPricing) {
      // The app already includes processing fees. Refuse a gateway setting that
      // would add another surcharge, or an estimate above the approved maximum.
      let quote: Record<string, unknown>;
      try {
        quote = object(
          await this.client.call(
            `/transactions/fee?amount=${encodeURIComponent(order.amount)}&currency=NGN&payment_type=bank_transfer`,
          ),
        );
      } catch {
        throw new ProviderError(true, 503);
      }
      const pricing = object(order.checkoutPricing);
      if (
        quote.currency !== 'NGN' ||
        !fromFlutterwaveAmount(quote.charge_amount).equals(order.amount) ||
        fromFlutterwaveAmount(quote.fee).gt(fromFlutterwaveAmount(pricing.providerFee))
      )
        throw new ProviderError(true, 409);
    }
    const data = object(
      await this.client.call('/payments', 'POST', {
        customer: { email: customer.email },
        amount: order.amount,
        currency: 'NGN',
        tx_ref: `bonde-billing-${order.id}`,
        payment_options: 'banktransfer',
        redirect_url: `${this.config.get('publicUrl', { infer: true }).replace(/\/$/, '')}/api/billing/checkout/return`,
      }),
    );
    const authorizationUrl = string(data.link),
      url = new URL(authorizationUrl);
    if (
      url.protocol !== 'https:' ||
      !(
        url.hostname === 'checkout.flutterwave.com' ||
        (this.client.domain === 'test' && url.hostname === 'checkout-v2.dev-flutterwave.com')
      ) ||
      url.username ||
      url.password ||
      url.port
    )
      throw new ServiceUnavailableException('Invalid checkout destination');
    return { provider: 'flutterwave', environment: this.client.domain, authorizationUrl };
  }
  async verify(reference: string): Promise<VerifiedPayment> {
    const d = object(
      await this.client.call(
        `/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`,
      ),
    );
    if (!Number.isSafeInteger(d.id) || Number(d.id) <= 0)
      throw new ServiceUnavailableException('Invalid provider transaction identifier');
    return {
      id: `flutterwave:${String(d.id ?? '')}`,
      reference: string(d.tx_ref),
      amount: fromFlutterwaveAmount(d.amount).toFixed(2),
      ...(d.amount_settled == null
        ? {}
        : { settledAmount: fromFlutterwaveAmount(d.amount_settled).toFixed(2) }),
      ...(d.charged_amount == null
        ? {}
        : { chargedAmount: fromFlutterwaveAmount(d.charged_amount).toFixed(2) }),
      currency: string(d.currency),
      successful: d.status === 'successful' && d.payment_type === 'bank_transfer',
    };
  }
}
