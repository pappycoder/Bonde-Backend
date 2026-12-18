import Joi from 'joi';

/**
 * Joi validation schema for environment variables.
 *
 * The application fails fast at boot if required variables are missing or
 * malformed, so misconfiguration never silently reaches a request handler.
 */
export const envValidationSchema = Joi.object({
  BONDE_KPI_SHOW_AI_USAGE: Joi.boolean().default(false),
  BONDE_KPI_SHOW_FINANCIAL_EFFICIENCY: Joi.boolean().default(false),
  FINANCE_ENABLED: Joi.forbidden().description('Renamed to BONDE_PAYMENTS_ENABLED'),
  FINANCE_ENVIRONMENT: Joi.forbidden().description('Renamed to BONDE_PAYMENTS_ENVIRONMENT'),
  FINANCE_FEES_VERIFIED: Joi.forbidden().description('Renamed to BONDE_PAYMENTS_FEES_VERIFIED'),
  FINANCE_TREASURY_VERIFIED: Joi.forbidden().description(
    'Renamed to BONDE_PAYMENTS_LIQUIDITY_VERIFIED',
  ),
  FINANCE_NGN_ENABLED: Joi.forbidden().description(
    'NGN Verve is fixed in code; remove this variable',
  ),
  FINANCE_JOB_TOKEN: Joi.forbidden().description('Renamed to BONDE_JOBS_AUTH_TOKEN'),
  FINANCE_API_URL: Joi.forbidden().description('Renamed to BONDE_JOBS_API_URL'),
  SUDO_WEBHOOK_TOKEN: Joi.forbidden().description('Renamed to SUDO_WEBHOOK_AUTH_TOKEN'),
  SUDO_NGN_FUNDING_SOURCE_ID: Joi.forbidden().description(
    'Renamed to SUDO_NGN_CARD_FUNDING_SOURCE_ID',
  ),
  SUDO_USD_FUNDING_SOURCE_ID: Joi.forbidden().description(
    'Renamed to SUDO_USD_CARD_FUNDING_SOURCE_ID',
  ),
  SUDO_NGN_SETTLEMENT_ID: Joi.forbidden().description('Renamed to SUDO_NGN_SETTLEMENT_ACCOUNT_ID'),
  SUDO_USD_SETTLEMENT_ID: Joi.forbidden().description('Renamed to SUDO_USD_SETTLEMENT_ACCOUNT_ID'),
  SUDO_NGN_BRAND: Joi.forbidden().description('Fixed in code; remove this environment variable'),
  SUDO_USD_BRAND: Joi.forbidden().description('Fixed in code; remove this environment variable'),
  SUDO_NGN_ISSUE_FEE: Joi.forbidden().description('Renamed to SUDO_NGN_CARD_ISSUANCE_FEE'),
  SUDO_USD_ISSUE_FEE: Joi.forbidden().description('Renamed to SUDO_USD_CARD_ISSUANCE_FEE'),
  FLUTTERWAVE_PREFERRED_BANK: Joi.forbidden().description(
    'Renamed to FLUTTERWAVE_DVA_PREFERRED_BANK',
  ),
  FLUTTERWAVE_USE_CASE_APPROVED: Joi.forbidden().description(
    'Renamed to FLUTTERWAVE_WALLET_CARD_FUNDING_APPROVED',
  ),
  FLUTTERWAVE_DEPOSIT_FEE_BEARER: Joi.forbidden().description(
    'Renamed to FLUTTERWAVE_WALLET_DEPOSIT_FEE_BEARER',
  ),
  FINANCE_USD_ENABLED: Joi.forbidden().description(
    'Removed; no active integration consumes this setting',
  ),
  FINANCE_BANKING_PROVIDER: Joi.forbidden().description(
    'Removed; no active integration consumes this setting',
  ),
  FINANCE_TREASURY_ACCOUNT_NUMBER: Joi.forbidden().description(
    'Removed; no active integration consumes this setting',
  ),
  SERVICE_PURCHASES_ENABLED: Joi.forbidden().description(
    'Removed; no active integration consumes this setting',
  ),
  SERVICE_PURCHASE_FEE: Joi.forbidden().description(
    'Removed; no active integration consumes this setting',
  ),
  BONDE_JOB_MODE: Joi.forbidden().description(
    'Retired; queue dispatch and transcription defaults are fixed in code',
  ),
  BONDE_QUEUE_REGION: Joi.forbidden().description(
    'Retired; queue dispatch and transcription defaults are fixed in code',
  ),
  OPENAI_TRANSCRIPTION_MODEL: Joi.forbidden().description(
    'Retired; queue dispatch and transcription defaults are fixed in code',
  ),
  BONDE_ENABLE_BACKGROUND_JOBS: Joi.forbidden().description(
    'Retired; queue dispatch and transcription defaults are fixed in code',
  ),
  BONDE_JOBS_API_URL: Joi.forbidden().description(
    'Retired; queue dispatch and transcription defaults are fixed in code',
  ),
  AI_USAGE_MONITORING_ENABLED: Joi.forbidden().description(
    'Retired; AI features are enabled in code without a pricing-approval gate',
  ),
  AI_SHOPPING_ENABLED: Joi.forbidden().description(
    'Retired; AI features are enabled in code without a pricing-approval gate',
  ),
  AI_PRICING_APPROVED: Joi.forbidden().description(
    'Retired; AI features are enabled in code without a pricing-approval gate',
  ),
  OPENAI_API_KEY: Joi.string().allow('').default(''),
  OPENAI_SHOPPING_MODEL: Joi.forbidden().description(
    'Shopping uses the default model fixed in code',
  ),
  BRAVE_SEARCH_API_KEY: Joi.string().allow('').default(''),
  SHOPPING_MERCHANT_HOSTS: Joi.string().allow('').default(''),
  FLUTTERWAVE_WEBHOOK_SIGNING_SECRET: Joi.string().min(16).max(1024).allow('').default(''),
  PAYSTACK_SECRET_KEY: Joi.forbidden().description(
    'Retired provider; configure Flutterwave explicitly',
  ),
  PAYSTACK_WEBHOOK_SIGNING_SECRET: Joi.forbidden().description(
    'Retired provider; configure Flutterwave explicitly',
  ),
  PAYSTACK_DVA_PREFERRED_BANK: Joi.forbidden().description(
    'Retired provider; configure Flutterwave explicitly',
  ),
  PAYSTACK_WALLET_CARD_FUNDING_APPROVED: Joi.forbidden().description(
    'Retired provider; configure Flutterwave explicitly',
  ),
  PAYSTACK_WALLET_DEPOSIT_FEE_BEARER: Joi.forbidden().description(
    'Retired provider; configure Flutterwave explicitly',
  ),
  FLUTTERWAVE_SECRET_KEY: Joi.string()
    .pattern(/^FLWSECK(?:_TEST)?-[A-Za-z0-9-]+$/)
    .allow('')
    .default(''),
  FLUTTERWAVE_DVA_PREFERRED_BANK: Joi.string()
    .pattern(/^\d{3,6}$/)
    .default('090567'),
  FLUTTERWAVE_WALLET_CARD_FUNDING_APPROVED: Joi.boolean().default(false),
  FLUTTERWAVE_WALLET_DEPOSIT_FEE_BEARER: Joi.string()
    .valid('business', 'customer')
    .default('customer')
    .description(
      'Legacy setting; deposits always charge the customer under the current product policy',
    ),
  BONDE_PAYMENTS_ENVIRONMENT: Joi.string().valid('sandbox', 'production').default('sandbox'),
  BONDE_PAYMENTS_ENABLED: Joi.boolean().default(false),
  SUDO_NGN_CARDS_ENABLED: Joi.forbidden().description(
    'NGN Verve is always available subject to payment prerequisites',
  ),
  BONDE_PAYMENTS_FEES_VERIFIED: Joi.boolean().default(false),
  BONDE_PAYMENTS_LIQUIDITY_VERIFIED: Joi.boolean().default(false),
  SUDO_BASE_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .default('https://api.sandbox.sudo.cards'),
  SUDO_API_KEY: Joi.string().allow('').default(''),
  SUDO_BUSINESS_ID: Joi.string().allow('').default(''),
  SUDO_WEBHOOK_AUTH_TOKEN: Joi.string().allow('').default(''),
  SUDO_NGN_CARD_FUNDING_SOURCE_ID: Joi.string().allow('').default(''),
  SUDO_USD_CARD_FUNDING_SOURCE_ID: Joi.string().allow('').default(''),
  SUDO_NGN_SETTLEMENT_ACCOUNT_ID: Joi.string().allow('').default(''),
  SUDO_USD_SETTLEMENT_ACCOUNT_ID: Joi.string().allow('').default(''),
  SUDO_NGN_CARD_PROGRAMMES: Joi.forbidden().description(
    'Fixed in code; remove this environment variable',
  ),
  SUDO_NGN_CARD_BRAND: Joi.forbidden().description(
    'Fixed in code; remove this environment variable',
  ),
  SUDO_USD_CARD_BRAND: Joi.forbidden().description(
    'Fixed in code; remove this environment variable',
  ),
  SUDO_NGN_CARD_ISSUANCE_FEE: Joi.string()
    .empty('')
    .pattern(/^\d+(\.\d{1,2})?$/)
    .default('1000.00')
    .description(
      'Legacy setting; the total NGN Verve customer creation price is fixed at 1000 NGN',
    ),
  SUDO_USD_CARD_ISSUANCE_FEE: Joi.string().allow('').default('0.00'),
  BONDE_JOBS_AUTH_TOKEN: Joi.string().allow('').default(''),
  NODE_ENV: Joi.string().valid('development', 'production', 'test').default('development'),

  PROFILE_BILLING_ENABLED: Joi.forbidden().description(
    'Billing is enabled in code; remove this environment variable',
  ),
  TERMS_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .optional()
    .allow(''),
  PRIVACY_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .optional()
    .allow(''),
  SUBSCRIPTION_TERMS_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .optional()
    .allow(''),
  PORT: Joi.number().port().default(3001),

  CORS_ORIGINS: Joi.string()
    .optional()
    .allow('')
    .description('Comma-separated list of allowed origins. Empty blocks all CORS.'),

  PUBLIC_URL: Joi.string().uri().default('https://www.usebonde.com'),

  SUPABASE_URL: Joi.string().uri().required(),
  SUPABASE_ANON_KEY: Joi.string().required(),
  SUPABASE_SERVICE_ROLE_KEY: Joi.string().required(),

  // HS256 secret for short-lived registration/reset tokens (not Supabase JWTs).
  AUTH_TOKEN_SECRET: Joi.string().min(32).required(),

  DATABASE_URL: Joi.string().required(),
  DIRECT_URL: Joi.string().required(),

  REDIS_URL: Joi.string().uri().default('redis://localhost:6379'),

  THROTTLE_TTL: Joi.number().integer().min(1000).default(60_000),
  THROTTLE_LIMIT: Joi.number().integer().min(1).default(100),
  THROTTLE_BLOCK_DURATION: Joi.number().integer().min(0).default(60_000),
  THROTTLE_STRICT_TTL: Joi.number().integer().min(1000).default(60_000),
  THROTTLE_STRICT_LIMIT: Joi.number().integer().min(1).default(5),
  THROTTLE_STRICT_BLOCK_DURATION: Joi.number().integer().min(0).default(300_000),

  TERMII_API_KEY: Joi.forbidden(),
  TERMII_SENDER_ID: Joi.forbidden(),
  FLUTTERWAVE_OTP_SENDER: Joi.string().trim().min(1).max(11).default('Bonde'),
  RESEND_API_KEY: Joi.string().required(),
  RESEND_FROM_EMAIL: Joi.string().email().default('noreply@bonde.app'),
  MAIL_LOGO_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .optional()
    .allow(''),
  MAIL_ASSET_BASE_URL: Joi.string()
    .uri({ scheme: ['https'] })
    .optional()
    .allow(''),

  // FCM push delivery. Optional — when unset, `registerDevice` endpoints keep
  // working but `NotificationsService.create` skips push dispatch (in-app
  // notifications still record normally).
  //
  // Inline service-account JSON is the **primary** shape (works on stateless
  // hosts like Vercel serverless with no filesystem). The path forms are a
  // fallback for local dev and hosts that mount secrets. All three may be
  // empty — empty PATH/PROJECT_ID simply means "rely on the inline JSON".
  FIREBASE_SERVICE_ACCOUNT_JSON: Joi.string().optional().allow(''),
  FIREBASE_SERVICE_ACCOUNT_PATH: Joi.string().optional().allow(''),
  FIREBASE_PROJECT_ID: Joi.string().optional().default('bonde-notif'),

  CARD_ENCRYPTION_KEY: Joi.string().hex().length(64).required(),

  /// Key used to encrypt TOTP secrets; defaults to CARD_ENCRYPTION_KEY.
  MFA_ENCRYPTION_KEY: Joi.string().hex().length(64).optional(),

  /// Base URL of the admin console; invite emails link to <base>/accept-invite.
  ADMIN_APP_URL: Joi.string().uri().default('https://admin.usebonde.com'),

  /// Inbox that receives public website waitlist + contact notifications.
  CONTACT_INBOX_EMAIL: Joi.string().email().default('usebonde@gmail.com'),

  /// HMAC key for hashing identifiers at rest; defaults to CARD_ENCRYPTION_KEY.
  KYC_HASH_SECRET: Joi.string().hex().length(64).optional(),

  PASSCODE_MAX_ATTEMPTS: Joi.forbidden().description('Fixed at 5 failed attempts in code'),
  PASSCODE_LOCK_MINUTES: Joi.forbidden().description('Fixed at 15 minutes in code'),
}).pattern(/^(PAYSTACK|SAFE_?HAVEN)_/, Joi.forbidden());
