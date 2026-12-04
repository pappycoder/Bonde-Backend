import { BillingRenewalService } from './billing-renewal.service.js';
import { AiCreditsModule } from './ai-credits.module.js';
import { Module } from '@nestjs/common';
import { PasscodeModule } from '../passcode/passcode.module.js';
import { BillingController } from './billing.controller.js';
import { BillingService } from './billing.service.js';
import { PaystackCheckout } from './paystack-checkout.service.js';
import { PaystackWebhookController } from './paystack-webhook.controller.js';
@Module({
  imports: [PasscodeModule, AiCreditsModule],
  controllers: [BillingController, PaystackWebhookController],
  providers: [PaystackCheckout, BillingService, BillingRenewalService],
  exports: [BillingService],
})
export class BillingModule {}
