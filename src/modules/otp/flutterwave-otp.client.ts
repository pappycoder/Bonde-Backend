import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { AppConfig } from '../../config/configuration.js';
import { OtpSendError } from './otp-sender.interface.js';

export const PHONE_OTP_LENGTH = 6;
export const PHONE_OTP_TTL_MS = 5 * 60 * 1000;
const BASE = 'https://api.flutterwave.com/v3/otps';

@Injectable()
export class FlutterwaveOtpClient {
  private readonly key: string;
  private readonly sender: string;
  private readonly environment: 'sandbox' | 'production';

  constructor(config: ConfigService<AppConfig, true>) {
    const finance = config.get('finance', { infer: true });
    this.key = finance.flutterwaveSecretKey ?? '';
    this.environment = finance.environment ?? 'sandbox';
    this.sender = config.get('flutterwaveOtp', { infer: true }).sender;
  }

  async create(customer: {
    name: string;
    email: string;
    phone: string;
  }): Promise<{ reference: string; expiresAt: Date }> {
    const result = await this.request(BASE, {
      length: PHONE_OTP_LENGTH,
      customer: {
        ...customer,
        name: customer.name.slice(0, 10),
        phone: customer.phone.replace(/^\+/, ''),
      },
      sender: this.sender,
      send: true,
      medium: ['sms'],
      expiry: PHONE_OTP_TTL_MS / 60000,
    });
    const rows = Array.isArray(result.data) ? (result.data as Record<string, unknown>[]) : [];
    const sms = rows.filter((row) => row.medium === 'sms');
    if (result.status !== 'success' || sms.length !== 1)
      throw new OtpSendError('Flutterwave did not accept SMS verification');
    const row = sms[0]!;
    const expiresAt = new Date(typeof row.expiry === 'string' ? row.expiry : '');
    if (
      typeof row.reference !== 'string' ||
      !row.reference.trim() ||
      row.reference.length > 128 ||
      !Number.isFinite(expiresAt.getTime()) ||
      expiresAt.getTime() <= Date.now()
    ) {
      throw new OtpSendError('Flutterwave returned an invalid verification challenge');
    }
    // The provider may include a plaintext OTP. Never read, return, persist or log it.
    return { reference: row.reference, expiresAt };
  }

  async validate(reference: string, code: string): Promise<boolean> {
    const result = await this.request(
      BASE + '/' + encodeURIComponent(reference) + '/validate',
      { otp: code },
      true,
    );
    return result.status === 'success';
  }

  private async request(
    url: string,
    body: object,
    verification = false,
  ): Promise<Record<string, unknown>> {
    if (!this.key) throw new OtpSendError('Flutterwave OTP is not configured');
    const expectedPrefix = this.environment === 'sandbox' ? 'FLWSECK_TEST-' : 'FLWSECK-';
    if (!this.key.startsWith(expectedPrefix))
      throw new OtpSendError(
        'Flutterwave OTP credential does not match the configured environment',
      );
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + this.key,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(10000),
      });
      const value: unknown = await response.json();
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new OtpSendError('Flutterwave returned an invalid OTP response');
      const result = value as Record<string, unknown>;
      const message = typeof result.message === 'string' ? result.message : '';
      if (/insufficient funds.*NGN/i.test(message))
        throw new OtpSendError('Flutterwave OTP merchant NGN balance is insufficient');
      if (
        verification &&
        (response.ok || response.status === 400) &&
        result.status === 'error' &&
        /invalid|incorrect|wrong|expired|not found|does not exist|not valid/i.test(message)
      )
        return { status: 'invalid' };
      if (!response.ok)
        throw new OtpSendError('Flutterwave OTP request failed (HTTP ' + response.status + ')');
      if (result.status !== 'success')
        throw new OtpSendError('Flutterwave rejected the OTP request');
      return result;
    } catch (error) {
      if (error instanceof OtpSendError) throw error;
      // Provider responses and transport errors can contain sensitive request data.
      throw new OtpSendError('Flutterwave OTP is temporarily unavailable');
    }
  }
}
