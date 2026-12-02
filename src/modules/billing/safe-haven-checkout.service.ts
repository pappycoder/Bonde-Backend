import {
  BadGatewayException,
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { SafeHavenClient } from '../finance/providers.js';

export interface VerifiedPayment {
  id: string;
  reference: string;
  amount: string;
  currency: string;
  successful: boolean;
}

/** Only public Checkout.js parameters leave the API. OAuth credentials stay server-side. */
@Injectable()
export class SafeHavenCheckout {
  constructor(
    private readonly config: ConfigService<AppConfig, true>,
    private readonly client: SafeHavenClient,
  ) {}
  enabled() {
    const c = this.config.get('finance', { infer: true });
    const sandbox = c.environment === 'sandbox';
    return !!(
      c.safeHavenClientId &&
      c.safeHavenIssuer &&
      c.safeHavenPrivateKey &&
      /^\d{10}$/.test(c.treasuryAccountNumber) &&
      c.safeHavenBaseUrl ===
        (sandbox ? 'https://api.sandbox.safehavenmfb.com' : 'https://api.safehavenmfb.com') &&
      c.safeHavenBankCode === (sandbox ? '999240' : '090286') &&
      (sandbox || (c.enabled && c.feesVerified && c.treasuryVerified)) &&
      this.config.get('publicUrl', { infer: true }).startsWith('https://')
    );
  }
  checkout(
    order: { id: string; amount: string; currency: string },
    customer: { email: string; name: string; phone?: string | null },
  ) {
    if (!this.enabled())
      throw new ServiceUnavailableException('Safe Haven checkout is not configured.');
    if (order.currency !== 'NGN')
      throw new BadRequestException('Safe Haven checkout supports NGN only.');
    if (!customer.phone || !/^\+[1-9]\d{7,14}$/.test(customer.phone))
      throw new BadRequestException(
        'Add your phone number to your profile before using bank-transfer checkout.',
      );
    const c = this.config.get('finance', { infer: true });
    const names = customer.name.trim().split(/\s+/);
    return {
      environment: c.environment,
      clientId: c.safeHavenClientId,
      referenceCode: `bonde-billing-${order.id}`,
      customer: {
        firstName: names[0] || 'Bonde',
        lastName: names.slice(1).join(' ') || 'Customer',
        emailAddress: customer.email,
        phoneNumber: customer.phone,
      },
      currency: order.currency,
      amount: Number(order.amount),
      // Bonde absorbs provider collection fees; the buyer pays the quoted price.
      feeBearer: 'account',
      settlementAccount: { bankCode: c.safeHavenBankCode, accountNumber: c.treasuryAccountNumber },
      redirectUrl: `${this.config.get('publicUrl', { infer: true }).replace(/\/$/, '')}/api/billing/checkout/return`,
      webhookUrl: `${this.config.get('publicUrl', { infer: true }).replace(/\/$/, '')}/api/billing/webhooks/safe-haven`,
    };
  }
  async verify(reference: string): Promise<VerifiedPayment> {
    if (!this.enabled())
      throw new ServiceUnavailableException('Safe Haven checkout is not configured.');
    try {
      const data = (await this.client.call(
        `/checkout/${encodeURIComponent(reference)}/verify`,
      )) as Record<string, unknown>;
      const settlement = data.settlementAccount as Record<string, unknown> | undefined;
      const payment = data.paymentDetails as Record<string, unknown> | undefined;
      const c = this.config.get('finance', { infer: true });
      return {
        id: typeof payment?.sessionId === 'string' ? payment.sessionId : '',
        reference: typeof data.referenceCode === 'string' ? data.referenceCode : '',
        amount: String(data.amount ?? ''),
        currency: typeof data.currencyCode === 'string' ? data.currencyCode : '',
        successful:
          data.status === 'Paid' &&
          data.settlementStatus === '00' &&
          data.isDeleted === false &&
          payment?.type === 'transfer' &&
          settlement?.bankCode === c.safeHavenBankCode &&
          settlement?.accountNumber === c.treasuryAccountNumber,
      };
    } catch {
      throw new BadGatewayException(
        'Bank-transfer payment status could not be confirmed. Check this purchase again before retrying.',
      );
    }
  }
}
