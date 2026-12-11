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
import { PinoLogger } from 'nestjs-pino';
import type { Request } from 'express';
import { Public } from '../auth/decorators/public.decorator.js';
import {
  FlutterwaveClient,
  flutterwaveTransferOperationId,
} from '../finance/flutterwave.client.js';
import { FinanceEvents } from '../finance/finance-events.service.js';
import { object, string } from '../finance/providers.js';
import { BillingService } from './billing.service.js';

@ApiTags('finance-webhooks')
@Controller('finance/webhooks')
export class FlutterwaveWebhookController {
  constructor(
    private readonly client: FlutterwaveClient,
    private readonly events: FinanceEvents,
    private readonly billing: BillingService,
    private readonly logger: PinoLogger,
  ) {}
  @Post('flutterwave')
  @Public()
  @SkipThrottle()
  @HttpCode(200)
  async receive(
    @Req() request: RawBodyRequest<Request>,
    @Headers('verif-hash') signature: string | undefined,
    @Headers('flutterwave-signature') signedHeader: string | undefined,
    @Body() body: Record<string, unknown>,
  ) {
    this.client.verifySignature(request.rawBody, signature, signedHeader);
    // Diagnose authenticated provider envelope changes without logging payment data.
    if (
      typeof body.event !== 'string' ||
      !body.event ||
      !body.data ||
      typeof body.data !== 'object' ||
      Array.isArray(body.data) ||
      (body.event === 'charge.completed' &&
        typeof (body.data as Record<string, unknown>).tx_ref !== 'string')
    ) {
      const data =
        body.data && typeof body.data === 'object' ? (body.data as Record<string, unknown>) : {};
      this.logger.warn({
        message: 'Unexpected authenticated Flutterwave webhook envelope',
        eventPresent: typeof body.event === 'string',
        eventTypePresent: typeof body['event.type'] === 'string',
        typePresent: typeof body.type === 'string',
        flatIdPresent: typeof body.id === 'string' || typeof body.id === 'number',
        dataIdPresent: typeof data.id === 'string' || typeof data.id === 'number',
        bodyIsArray: Array.isArray(body),
        bodyType: typeof body,
        dataPresent: !!body.data,
        referencePresent: typeof data.tx_ref === 'string',
        legacyReferencePresent: typeof data.txRef === 'string',
        flatReferencePresent: typeof body.txRef === 'string' || typeof body.tx_ref === 'string',
      });
    }
    const type = string(body.event),
      data = object(body.data);
    if (type.startsWith('chargeback.')) {
      await this.events.receive('flutterwave', type, String(data.id), {}, true);
    } else if (type === 'charge.completed') {
      const reference = string(data.tx_ref);
      if (reference.startsWith('bonde-billing-'))
        await this.billing.providerEvent(reference, 'flutterwave');
      else await this.events.receive('flutterwave', type, String(data.id), {}, true);
    } else if (type === 'transfer.completed') {
      const reference = string(data.reference);
      const operationId = flutterwaveTransferOperationId(reference, this.client.domain);
      if (operationId) await this.events.receive('flutterwave', type, operationId, {}, true);
    }
    return { received: true };
  }
}
