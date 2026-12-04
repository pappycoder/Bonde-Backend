import {
  Body,
  Controller,
  Headers,
  HttpCode,
  Post,
  Req,
  type RawBodyRequest,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { Public } from '../auth/decorators/public.decorator.js';
import { PaystackClient } from '../finance/paystack.client.js';
import { FinanceEvents } from '../finance/finance-events.service.js';
import { object, string } from '../finance/providers.js';
import { BillingService } from './billing.service.js';

@ApiTags('finance-webhooks')
@Controller('finance/webhooks')
export class PaystackWebhookController {
  constructor(
    private readonly client: PaystackClient,
    private readonly events: FinanceEvents,
    private readonly billing: BillingService,
  ) {}
  @Post('paystack')
  @Public()
  @SkipThrottle()
  @HttpCode(200)
  async receive(
    @Req() request: RawBodyRequest<Request>,
    @Headers('x-paystack-signature') signature: string | undefined,
    @Headers('paystack-signature') signedHeader: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    this.client.verifySignature(request.rawBody, signature, signedHeader);
    const type = string(body.event),
      data = object(body.data);
    if (['charge.dispute.create', 'refund.processed'].includes(type)) {
      const transaction = data.transaction;
      const ref =
        typeof transaction === 'number'
          ? `id:${transaction}`
          : string(object(transaction).reference);
      await this.events.receive('paystack', type, ref, { deliveryId: String(data.id ?? '') }, true);
    } else if (type === 'charge.success') {
      const reference = string(data.reference);
      if (reference.startsWith('bonde-billing-'))
        await this.billing.providerEvent(reference, 'paystack');
      else await this.events.receive('paystack', type, reference, {}, true);
    } else if (['transfer.success', 'transfer.failed', 'transfer.reversed'].includes(type)) {
      const reference = string(data.reference);
      if (/^[a-f0-9-]{36}$/.test(reference))
        await this.events.receive('paystack', type, reference, {}, true);
    } else if (
      [
        'customeridentification.success',
        'customeridentification.failed',
        'dedicatedaccount.assign.success',
        'dedicatedaccount.assign.failed',
      ].includes(type)
    ) {
      const customer = data.customer ? object(data.customer) : data;
      await this.events.receive('paystack', type, string(customer.customer_code), {}, true);
    }
    return { received: true };
  }
}
