import { Injectable, BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { PaystackClient, fromKobo, toKobo } from '../finance/paystack.client.js';
import { object, string } from '../finance/providers.js';
export interface VerifiedPayment {
  id: string;
  reference: string;
  amount: string;
  currency: string;
  successful: boolean;
}

@Injectable()
export class PaystackCheckout {
  constructor(
    private readonly client: PaystackClient,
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
    order: { id: string; amount: string; currency: string },
    customer: { email: string },
  ) {
    if (!this.enabled())
      throw new ServiceUnavailableException('Paystack checkout is not configured');
    if (order.currency !== 'NGN')
      throw new BadRequestException('Bank-transfer checkout supports NGN only');
    const data = object(
      await this.client.call('/transaction/initialize', 'POST', {
        email: customer.email,
        amount: toKobo(order.amount),
        currency: 'NGN',
        reference: `bonde-billing-${order.id}`,
        channels: ['bank_transfer'],
        callback_url: `${this.config.get('publicUrl', { infer: true }).replace(/\/$/, '')}/api/billing/checkout/return`,
      }),
    );
    const authorizationUrl = string(data.authorization_url),
      url = new URL(authorizationUrl);
    if (
      url.protocol !== 'https:' ||
      url.hostname !== 'checkout.paystack.com' ||
      url.username ||
      url.password ||
      url.port
    )
      throw new ServiceUnavailableException('Invalid checkout destination');
    return { provider: 'paystack', authorizationUrl };
  }
  async verify(reference: string): Promise<VerifiedPayment> {
    const d = object(
      await this.client.call(`/transaction/verify/${encodeURIComponent(reference)}`),
    );
    if (!Number.isSafeInteger(d.id) || Number(d.id) <= 0)
      throw new ServiceUnavailableException('Invalid provider transaction identifier');
    return {
      id: `paystack:${String(d.id ?? '')}`,
      reference: string(d.reference),
      amount: fromKobo(d.amount).toFixed(2),
      currency: string(d.currency),
      successful:
        d.status === 'success' && d.domain === this.client.domain && d.channel === 'bank_transfer',
    };
  }
}
