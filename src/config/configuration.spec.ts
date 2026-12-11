import { MemoryThrottlerStorage } from '../common/throttling/memory-throttler.storage.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import configuration from './configuration.js';
import { envValidationSchema } from './env.validation.js';

afterEach(() => vi.unstubAllEnvs());
describe('simple shopping configuration', () => {
  it('enables AI and monitoring by default while keeping missing provider credentials empty', () => {
    for (const key of ['BRAVE_SEARCH_API_KEY', 'SHOPPING_MERCHANT_HOSTS']) vi.stubEnv(key, '');
    expect(configuration().shopping).toMatchObject({
      model: 'gpt-6-luna',
      aiEnabled: true,
      braveEnabled: false,
      servicesEnabled: false,
    });
  });
  it('infers search from key and allowlist, independent of the retired switch', () => {
    vi.stubEnv('BRAVE_SEARCH_API_KEY', 'test-key');
    vi.stubEnv('SHOPPING_MERCHANT_HOSTS', ' Shop.Example , second.example ');
    vi.stubEnv('SHOPPING_SEARCH_ENABLED', 'false');
    expect(configuration().shopping).toMatchObject({
      braveEnabled: true,
      merchantHosts: ['shop.example', 'second.example'],
    });
    vi.stubEnv('SHOPPING_MERCHANT_HOSTS', '');
    expect(configuration().shopping.braveEnabled).toBe(false);
  });
  it('validates a minimal setup with optional integrations absent and consistent defaults', () => {
    const result = envValidationSchema.validate({
      SUPABASE_URL: 'https://project.supabase.co',
      SUPABASE_ANON_KEY: 'test-anon',
      SUPABASE_SERVICE_ROLE_KEY: 'test-role',
      AUTH_TOKEN_SECRET: 'x'.repeat(32),
      DATABASE_URL: 'postgresql://test',
      DIRECT_URL: 'postgresql://test',
      RESEND_API_KEY: 'test-mail',
      FLUTTERWAVE_OTP_SENDER: 'Bonde',
      CARD_ENCRYPTION_KEY: 'a'.repeat(64),
    });
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({
      BONDE_PAYMENTS_ENABLED: false,
    });
    expect(envValidationSchema.validate({}).error).toBeDefined();
  });
});

describe('provider and purpose-specific payment environment', () => {
  it('maps the new names to payment controls and both providers without changing values', () => {
    const vars = {
      BONDE_PAYMENTS_ENABLED: 'true',
      BONDE_PAYMENTS_ENVIRONMENT: 'production',
      BONDE_PAYMENTS_FEES_VERIFIED: 'true',
      BONDE_PAYMENTS_LIQUIDITY_VERIFIED: 'true',
      BONDE_JOBS_AUTH_TOKEN: 'job-auth-fixture',
      SUDO_WEBHOOK_AUTH_TOKEN: 'issuer-auth-fixture',
      SUDO_NGN_CARD_FUNDING_SOURCE_ID: 'ngn-source',
      SUDO_USD_CARD_FUNDING_SOURCE_ID: 'usd-source',
      SUDO_NGN_SETTLEMENT_ACCOUNT_ID: 'ngn-account',
      SUDO_USD_SETTLEMENT_ACCOUNT_ID: 'usd-account',
      SUDO_NGN_CARD_ISSUANCE_FEE: '200.00',
      SUDO_USD_CARD_ISSUANCE_FEE: '2.00',
      FLUTTERWAVE_SECRET_KEY: 'FLWSECK-fixture-X',
      FLUTTERWAVE_DVA_PREFERRED_BANK: '090567',
      FLUTTERWAVE_WALLET_CARD_FUNDING_APPROVED: 'true',
      FLUTTERWAVE_WALLET_DEPOSIT_FEE_BEARER: 'customer',
    };
    for (const [key, value] of Object.entries(vars)) vi.stubEnv(key, value);
    expect(configuration().finance).toMatchObject({
      enabled: true,
      environment: 'production',
      feesVerified: true,
      treasuryVerified: true,
      jobToken: 'job-auth-fixture',
      ngnEnabled: true,
      sudoWebhookToken: 'issuer-auth-fixture',
      ngnFundingSourceId: 'ngn-source',
      usdFundingSourceId: 'usd-source',
      ngnSettlementId: 'ngn-account',
      usdSettlementId: 'usd-account',
      ngnIssueFee: '200.00',
      usdIssueFee: '2.00',
      flutterwaveSecretKey: 'FLWSECK-fixture-X',
      flutterwavePreferredBank: '090567',
      flutterwaveApproved: true,
      flutterwaveDepositFeeBearer: 'customer',
    });
    expect(configuration().shopping).toMatchObject({ servicesEnabled: false, serviceFee: '0.00' });
  });
  it('refuses retired names at boot, even when unknown system environment variables are allowed', () => {
    for (const key of [
      'FINANCE_ENABLED',
      'FINANCE_BANKING_PROVIDER',
      'FINANCE_USD_ENABLED',
      'FINANCE_TREASURY_ACCOUNT_NUMBER',
      'SUDO_NGN_SETTLEMENT_ID',
      'FLUTTERWAVE_PREFERRED_BANK',
      'SERVICE_PURCHASES_ENABLED',
      'SERVICE_PURCHASE_FEE',
      'SUDO_NGN_CARD_PROGRAMMES',
      'SUDO_NGN_CARD_BRAND',
      'SUDO_USD_CARD_BRAND',
      'SUDO_NGN_CARDS_ENABLED',
      'PASSCODE_LOCK_MINUTES',
      'PASSCODE_MAX_ATTEMPTS',
      'PROFILE_BILLING_ENABLED',
      'BONDE_JOB_MODE',
      'BONDE_QUEUE_REGION',
      'OPENAI_TRANSCRIPTION_MODEL',
      'BONDE_ENABLE_BACKGROUND_JOBS',
      'BONDE_JOBS_API_URL',
      'OPENAI_SHOPPING_MODEL',
      'AI_PRICING_APPROVED',
      'AI_SHOPPING_ENABLED',
      'AI_USAGE_MONITORING_ENABLED',
    ]) {
      const result = envValidationSchema.validate(
        { [key]: 'stale-value' },
        { allowUnknown: true, abortEarly: false },
      );
      expect(result.error?.details.some((d) => d.path[0] === key && d.type === 'any.unknown')).toBe(
        true,
      );
    }
  });
});

describe('fixed product and passcode defaults', () => {
  it('keeps NGN available and locks passcodes after five failures for fifteen minutes', () => {
    // Stale process values do not override policy; schema rejects them at application boot.
    vi.stubEnv('SUDO_NGN_CARDS_ENABLED', 'false');
    vi.stubEnv('PASSCODE_MAX_ATTEMPTS', '999');
    vi.stubEnv('PASSCODE_LOCK_MINUTES', '0');
    expect(configuration().finance.ngnEnabled).toBe(true);
    expect(configuration().passcode).toEqual({ maxAttempts: 5, lockMinutes: 15 });
  });
});

describe('fixed AI feature defaults', () => {
  it('enables shopping and usage monitoring without env switches or a pricing approval field', () => {
    vi.stubEnv('AI_SHOPPING_ENABLED', 'false');
    vi.stubEnv('AI_USAGE_MONITORING_ENABLED', 'false');
    vi.stubEnv('AI_PRICING_APPROVED', 'false');
    vi.stubEnv('OPENAI_API_KEY', '');
    expect(configuration().shopping).toMatchObject({ aiEnabled: true, openaiKey: '' });
    expect(configuration().shopping).not.toHaveProperty('pricingApproved');
    expect(configuration().aiMonitoring.enabled).toBe(true);
  });
});

describe('shopping model and throttle defaults', () => {
  it('uses the fixed shopping model despite stale process overrides', () => {
    vi.stubEnv('OPENAI_SHOPPING_MODEL', 'old-override');
    expect(configuration().shopping.model).toBe('gpt-6-luna');
  });
  it('uses the existing throttle defaults when optional overrides are absent', () => {
    for (const key of [
      'THROTTLE_TTL',
      'THROTTLE_LIMIT',
      'THROTTLE_BLOCK_DURATION',
      'THROTTLE_STRICT_TTL',
      'THROTTLE_STRICT_LIMIT',
      'THROTTLE_STRICT_BLOCK_DURATION',
    ])
      vi.stubEnv(key, undefined);
    expect(configuration().throttle).toEqual({
      ttl: 60000,
      limit: 100,
      blockDuration: 60000,
      strict: { ttl: 60000, limit: 5, blockDuration: 300000 },
    });
  });
});

describe('general rate limit enforcement', () => {
  it('blocks the 101st request for one minute using the actual default configuration', async () => {
    for (const key of ['THROTTLE_TTL', 'THROTTLE_LIMIT', 'THROTTLE_BLOCK_DURATION'])
      vi.stubEnv(key, undefined);
    const c = configuration().throttle;
    const store = new MemoryThrottlerStorage();
    for (let hit = 0; hit < c.limit; hit++)
      expect(
        (await store.increment('client', c.ttl, c.limit, c.blockDuration, 'default')).isBlocked,
      ).toBe(false);
    const exceeded = await store.increment('client', c.ttl, c.limit, c.blockDuration, 'default');
    expect(exceeded.isBlocked).toBe(true);
    expect(exceeded.timeToBlockExpire).toBe(60);
  });
});

describe('fixed queue and transcription defaults', () => {
  it('uses queue dispatch in iad1 and the default transcription model despite stale overrides', () => {
    vi.stubEnv('BONDE_JOB_MODE', 'polling');
    vi.stubEnv('BONDE_QUEUE_REGION', 'fra1');
    vi.stubEnv('OPENAI_TRANSCRIPTION_MODEL', 'old-transcriber');
    expect(configuration().jobs).toMatchObject({ mode: 'queue', region: 'iad1' });
    expect(configuration().shopping.transcriptionModel).toBe('gpt-transcribe');
  });
});

describe('fixed billing default', () => {
  it('links to the published terms and privacy pages when overrides are empty', () => {
    vi.stubEnv('TERMS_URL', '');
    vi.stubEnv('PRIVACY_URL', '');
    expect(configuration().profileHub).toMatchObject({
      termsUrl: 'https://www.usebonde.com/terms',
      privacyUrl: 'https://www.usebonde.com/privacy',
    });
  });
  it('keeps billing enabled without an environment switch', () => {
    vi.stubEnv('PROFILE_BILLING_ENABLED', 'false');
    expect(configuration().profileHub.billingEnabled).toBe(true);
  });
});
