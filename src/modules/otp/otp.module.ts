import { Module } from '@nestjs/common';
import { OtpController } from './otp.controller.js';
import { OtpService } from './otp.service.js';
import { PhoneVerificationService } from './phone-verification.service.js';
import { FlutterwaveOtpClient } from './flutterwave-otp.client.js';
import { ResendOtpSender } from './resend-otp.sender.js';
import { OTP_SENDER } from './otp-sender.interface.js';

@Module({
  controllers: [OtpController],
  providers: [
    OtpService,
    FlutterwaveOtpClient,
    PhoneVerificationService,
    ResendOtpSender,
    {
      provide: OTP_SENDER,
      useExisting: ResendOtpSender,
    },
  ],
  exports: [OtpService, OTP_SENDER],
})
export class OtpModule {}
