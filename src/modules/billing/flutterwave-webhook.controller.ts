import {
  BadRequestException,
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
    let type: string;
    let data: Record<string, unknown>;
    if (typeof body.event === 'string' && body.event) {
      type = body.event;
      data = object(body.data);
    } else if (
      body.data === undefined &&
      (body['event.type'] === 'BANK_TRANSFER_TRANSACTION' ||
        body['event.type'] === 'CARD_TRANSACTION')
    ) {
      // Some accounts deliver the flat legacy envelope even for v3 payments.
      // These fields locate a payment; all value still comes from provider verification.
      type = 'charge.completed';
      data = { id: body.id, tx_ref: body.tx_ref ?? body.txRef };
      if (
        !(
          (typeof data.id === 'number' && Number.isSafeInteger(data.id) && data.id > 0) ||
          (typeof data.id === 'string' && /^\d+$/.test(data.id))
        ) ||
        typeof data.tx_ref !== 'string' ||
        !data.tx_ref
      )
        throw new BadRequestException('Invalid Flutterwave payment notification');
    } else {
      this.logger.warn(
        {
          eventPresent: typeof body.event === 'string',
          eventTypePresent: typeof body['event.type'] === 'string',
          dataPresent: !!body.data,
        },
        'Unexpected authenticated Flutterwave webhook envelope',
      );
      throw new BadRequestException('Unsupported Flutterwave notification format');
    }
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
