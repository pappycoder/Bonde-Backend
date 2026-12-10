import {
  Injectable,
  Optional,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { CacheService } from '../../common/cache/cache.service.js';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import type { AppConfig } from '../../config/configuration.js';
import { object, ProviderError } from './providers.js';

/** Keep provider diagnostics to a fixed vocabulary; never persist response messages. */
export function flutterwaveFailureCode(message: unknown) {
  if (typeof message !== 'string') return 'PROVIDER_REJECTED';
  if (/insufficient.*(balance|funds)|(balance|funds).*insufficient/i.test(message))
    return 'INSUFFICIENT_PROVIDER_BALANCE';
  if (/transfer.*(not enabled|disabled)|enable.*transfer/i.test(message))
    return 'TRANSFERS_NOT_ENABLED';
  if (/not.*(authori[sz]ed|permitted)|permission|access denied/i.test(message))
    return 'PROVIDER_PERMISSION_REQUIRED';
  return 'PROVIDER_REJECTED';
}

export function flutterwaveTransferReference(id: string, domain: string) {
  return domain === 'test' ? `${id}_PMCKDU_1` : id;
}

export function flutterwaveTransferOperationId(reference: string, domain: string) {
  const id = domain === 'test' ? reference.replace(/_PMCKDU_1$/, '') : reference;
  return /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id) ? id : null;
}

@Injectable()
export class FlutterwaveClient {
  constructor(
    private readonly config: ConfigService<AppConfig, true>,
    @Optional() private readonly cache?: CacheService,
  ) {}
  get domain() {
    return this.config.get('finance').environment === 'sandbox' ? 'test' : 'live';
  }
  enabled() {
    const c = this.config.get('finance');
    return (
      !!c.flutterwaveSecretKey &&
      (this.domain === 'test'
        ? c.flutterwaveSecretKey.startsWith('FLWSECK_TEST-')
        : c.flutterwaveSecretKey.startsWith('FLWSECK-') && c.flutterwaveApproved)
    );
  }

  assertConfigured() {
    if (!this.enabled())
      throw new ServiceUnavailableException('Flutterwave banking is not configured or approved');
  }
  verifySignature(
    body: Buffer | undefined,
    legacySignature: string | undefined,
    signedHeader?: string,
  ) {
    const secret = this.config.get('finance').flutterwaveWebhookSigningSecret;
    if (!secret)
      throw new ServiceUnavailableException('Flutterwave webhook secret hash is not configured');
    if (!Buffer.isBuffer(body)) throw new UnauthorizedException('Invalid provider webhook');
    const expected =
      signedHeader === undefined
        ? secret
        : createHmac('sha256', secret).update(body).digest('base64');
    const supplied = signedHeader ?? legacySignature;
    if (
      typeof supplied !== 'string' ||
      Buffer.byteLength(supplied) !== Buffer.byteLength(expected) ||
      !timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))
    )
      throw new UnauthorizedException('Invalid provider webhook');
  }

  async call(path: string, method = 'GET', body?: unknown): Promise<unknown> {
    this.assertConfigured();
    if (!path.startsWith('/') || path.startsWith('//')) throw new ProviderError(true, 400);
    let response: Response;
    try {
      response = await fetch(`https://api.flutterwave.com/v3${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Bearer ${this.config.get('finance').flutterwaveSecretKey}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ProviderError(false, 0);
    }
    if (!response.ok) {
      let code = 'PROVIDER_REJECTED';
      try {
        code = flutterwaveFailureCode(object(await response.json()).message);
      } catch {
        // A missing error body does not change whether the rejection was definitive.
      }
      throw new ProviderError(
        [400, 401, 402, 403, 404, 422].includes(response.status),
        response.status,
        code,
      );
    }
    let data: Record<string, unknown>;
    try {
      data = object(await response.json());
    } catch {
      throw new ProviderError(false, 502);
    }
    if (data.status !== 'success') throw new ProviderError(false, 502);
    return data.data ?? {};
  }
  async banks() {
    const load = async () => {
      const result: Array<{ name: string; code: string }> = [];
      // Flutterwave returns the country bank catalog in one response.
      const rows = await this.call('/banks/NG');
      if (!Array.isArray(rows) || rows.length > 10000) throw new ProviderError(false, 502);
      for (const b of rows.map(object)) {
        if (typeof b.name !== 'string' || typeof b.code !== 'string')
          throw new ProviderError(false, 502);
        if (!result.some((v) => v.code === b.code)) result.push({ name: b.name, code: b.code });
      }
      return result;
    };
    return this.cache
      ? this.cache.getOrSet(`flutterwave:banks:${this.domain}`, 86400000, load)
      : load();
  }
  async withdrawalFee(amount: string) {
    const rows = await this.call(
      `/transfers/fee?amount=${encodeURIComponent(amount)}&currency=NGN&type=account`,
    );
    if (!Array.isArray(rows) || rows.length !== 1) throw new ProviderError(false, 502);
    const row = object(rows[0]);
    if (row.currency !== 'NGN') throw new ProviderError(false, 502);
    return fromFlutterwaveAmount(row.fee).toFixed(2);
  }
  resolve(bankCode: string, accountNumber: string) {
    return this.call('/accounts/resolve', 'POST', {
      account_number: accountNumber,
      account_bank: bankCode,
    });
  }
}

/** Flutterwave v3 uses major currency units. */
export function fromFlutterwaveAmount(value: unknown): Prisma.Decimal {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    !/^\d+(\.\d{1,2})?$/.test(String(value))
  )
    throw new ProviderError(false, 502);
  const amount = new Prisma.Decimal(value);
  if (!amount.isFinite() || amount.lt(0)) throw new ProviderError(false, 502);
  return amount;
}
