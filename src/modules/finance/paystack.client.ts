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

/** All provider amounts are integer kobo; never round money through floating point. */
export function toKobo(amount: Prisma.Decimal | string): number {
  const value = new Prisma.Decimal(amount).mul(100);
  if (!value.isFinite() || !value.isInteger() || value.lt(0) || value.gt(Number.MAX_SAFE_INTEGER))
    throw new ProviderError(true, 400);
  return value.toNumber();
}
export function fromKobo(value: unknown): Prisma.Decimal {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new ProviderError(false, 502);
  return new Prisma.Decimal(value).div(100);
}
export function paystackWithdrawalFee(amount: string): string {
  const n = new Prisma.Decimal(amount);
  return new Prisma.Decimal(n.lte(5000) ? 10 : n.lte(50000) ? 25 : 50)
    .add(n.gte(10000) ? 50 : 0)
    .toFixed(2);
}

@Injectable()
export class PaystackClient {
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
      !!c.paystackSecretKey?.startsWith(`sk_${this.domain}_`) &&
      (this.domain === 'test'
        ? c.paystackPreferredBank === 'test-bank'
        : !!c.paystackApproved &&
          ['titan-paystack', 'wema-bank'].includes(c.paystackPreferredBank ?? ''))
    );
  }
  assertConfigured() {
    if (!this.enabled())
      throw new ServiceUnavailableException('Paystack banking is not configured or approved');
  }
  verifySignature(
    body: Buffer | undefined,
    legacySignature: string | undefined,
    signedHeader?: string,
  ) {
    this.assertConfigured();
    if (!Buffer.isBuffer(body)) throw new UnauthorizedException('Invalid provider webhook');
    const secret = this.config.get('finance').paystackWebhookSigningSecret;
    if (signedHeader !== undefined) {
      // A modern header must never fall back to the legacy header on failure.
      if (!secret)
        throw new ServiceUnavailableException('Paystack webhook signing is not configured');
      if (typeof signedHeader !== 'string' || signedHeader.length > 8192)
        throw new UnauthorizedException('Invalid provider webhook');
      let timestamp: number | undefined;
      const signatures: Buffer[] = [];
      for (const field of signedHeader.split(',')) {
        const separator = field.indexOf('=');
        if (separator < 0) continue;
        const name = field.slice(0, separator).trim();
        const value = field.slice(separator + 1).trim();
        if (name === 't') {
          if (timestamp !== undefined || !/^\d+$/.test(value))
            throw new UnauthorizedException('Invalid provider webhook');
          timestamp = Number(value);
          if (!Number.isSafeInteger(timestamp))
            throw new UnauthorizedException('Invalid provider webhook');
        } else if (name === 'v1') {
          const match = /^whk_[A-Za-z0-9_-]+:([0-9a-f]{128})$/.exec(value);
          if (match) signatures.push(Buffer.from(match[1], 'hex'));
        }
      }
      if (
        timestamp === undefined ||
        Math.abs(Math.floor(Date.now() / 1000) - timestamp) > 300 ||
        !signatures.length
      )
        throw new UnauthorizedException('Invalid provider webhook');
      const expected = createHmac('sha512', secret).update(`${timestamp}.`).update(body).digest();
      if (!signatures.some((signature) => timingSafeEqual(expected, signature)))
        throw new UnauthorizedException('Invalid provider webhook');
      return;
    }
    // Migration compatibility only: configuring a signing secret disables legacy-only delivery.
    if (
      secret ||
      typeof legacySignature !== 'string' ||
      !/^[a-fA-F0-9]{128}$/.test(legacySignature)
    )
      throw new UnauthorizedException('Invalid provider webhook');
    const expected = createHmac('sha512', this.config.get('finance').paystackSecretKey!)
      .update(body)
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(legacySignature, 'hex')))
      throw new UnauthorizedException('Invalid provider webhook');
  }
  async call(path: string, method = 'GET', body?: unknown): Promise<unknown> {
    this.assertConfigured();
    if (!path.startsWith('/') || path.startsWith('//')) throw new ProviderError(true, 400);
    let response: Response;
    try {
      response = await fetch(`https://api.paystack.co${path}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Bearer ${this.config.get('finance').paystackSecretKey}`,
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new ProviderError(false, 0);
    }
    if (!response.ok)
      throw new ProviderError(
        [400, 401, 402, 403, 404, 422].includes(response.status),
        response.status,
      );
    let data: Record<string, unknown>;
    try {
      data = object(await response.json());
    } catch {
      throw new ProviderError(false, 502);
    }
    if (data.status !== true) throw new ProviderError(false, 502);
    return data.data ?? {};
  }
  async banks() {
    const load = async () => {
      const result: Array<{ name: string; code: string }> = [];
      for (let page = 1; page <= 20; page++) {
        const rows = await this.call(
          `/bank?country=nigeria&currency=NGN&perPage=100&use_cursor=false&page=${page}`,
        );
        if (!Array.isArray(rows)) throw new ProviderError(false, 502);
        for (const b of rows.map(object)) {
          if (typeof b.name !== 'string' || typeof b.code !== 'string')
            throw new ProviderError(false, 502);
          if (!result.some((v) => v.code === b.code)) result.push({ name: b.name, code: b.code });
        }
        if (rows.length < 100) return result;
      }
      throw new ProviderError(false, 502);
    };
    return this.cache
      ? this.cache.getOrSet(`paystack:banks:${this.domain}`, 86400000, load)
      : load();
  }
  resolve(bankCode: string, accountNumber: string) {
    return this.call(
      `/bank/resolve?account_number=${encodeURIComponent(accountNumber)}&bank_code=${encodeURIComponent(bankCode)}`,
    );
  }
}
