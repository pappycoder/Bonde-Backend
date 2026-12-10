import { BillingRenewalService } from './billing-renewal.service.js';
import { AiCreditsModule } from './ai-credits.module.js';
import { Module } from '@nestjs/common';
import { PasscodeModule } from '../passcode/passcode.module.js';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { FlutterwaveCheckout } from './flutterwave-checkout.service.js';
import { FlutterwaveWebhookController } from './flutterwave-webhook.controller.js';
@Module({
  imports: [PasscodeModule, AiCreditsModule],
  controllers: [BillingController, FlutterwaveWebhookController],
  providers: [FlutterwaveCheckout, BillingService, BillingRenewalService],
  exports: [BillingService],
})
export class BillingModule {}
