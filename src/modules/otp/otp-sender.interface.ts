import type { OtpChannel } from '@prisma/client';
import type { VerificationPurpose } from '../../common/mail/templates/verification-code.js';

/**
 * Delivery boundary for one-time codes. The OTP service only talks to this
 * interface — email delivery through Resend happens
 * behind the `OTP_SENDER` token (phone verification uses Flutterwave separately), and tests stub the token to capture codes.
 * Implementations must fail closed: any delivery failure throws `OtpSendError`.
 */
export interface OtpSendRequest {
  channel: OtpChannel;
  target: string;
  code: string;
  /**
   * What the code authorises. Only the email channel cares — it selects the
   * subject and body, so a password-reset code no longer arrives worded as an
   * email-verification confirmation. Ignored by SMS.
   */
  purpose?: VerificationPurpose;
}

export interface OtpSender {
  send(request: OtpSendRequest): Promise<void>;
}

/** Internal token marking a delivery failure (mapped to a 503 by OtpService). */
export class OtpSendError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OtpSendError';
  }
}

export const OTP_SENDER = Symbol('OTP_SENDER');
