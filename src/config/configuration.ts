import { JOB_MODE, QUEUE_REGION } from '../common/jobs/job-defaults.js';
import type { FinanceConfig } from '../modules/finance/finance.config.js';
import { queueGeneration, type QueueGeneration } from '../common/jobs/queue-generation.js';
/**
 * Typed view over validated environment configuration.
 *
 * Consume via `ConfigService<AppConfig, true>` so lookups are type-checked at
 * compile time. Values are normalized here (e.g. splitting CSV origins), so
 * feature modules never touch raw `process.env` directly.
 */
export interface AppConfig {
  jobs: { mode: 'polling' | 'queue'; region: string; generation?: QueueGeneration };
  aiMonitoring: { enabled: boolean };
  kpi: { showAiUsage: boolean; showFinancialEfficiency: boolean };
  shopping: {
    aiEnabled: boolean;
    openaiKey: string;
    model: string;
    transcriptionModel: string;
    braveEnabled: boolean;
    braveKey: string;
    merchantHosts: string[];
    servicesEnabled: boolean;
    serviceFee: string;
  };
  finance: FinanceConfig;
  nodeEnv: string;
  profileHub: {
    billingEnabled: boolean;
    termsUrl: string | null;
    privacyUrl: string | null;
    subscriptionTermsUrl: string | null;
  };
  port: number;
  corsOrigins: string[];
  publicUrl: string;
  /** Base URL of the Next.js admin console (where invite links point). */
  adminAppUrl: string;
  /** Inbox that receives public website waitlist + contact notifications. */
  contactInboxEmail: string;
  supabase: {
    url: string;
    anonKey: string;
    serviceRoleKey: string;
  };
  auth: {
    tokenSecret: string;
  };
  database: {
    url: string;
    directUrl: string;
  };
  redis: {
    url: string;
  };
  throttle: {
    ttl: number;
    limit: number;
    blockDuration: number;
    strict: {
      ttl: number;
      limit: number;
      blockDuration: number;
    };
  };
  resend: {
    apiKey: string;
    fromEmail: string;
    logoUrl?: string;
    assetBaseUrl?: string;
  };
  flutterwaveOtp: { sender: string };
  push: {
    /// Path to the FCM service-account JSON. Empty/absent disables push
    /// delivery (dev-local apps still get in-app notifications).
    fcmServiceAccountPath?: string;
    /// Inline content of the FCM service-account JSON. Preferred on hosts
    /// with no persistent filesystem (e.g. Vercel serverless functions, which
    /// cannot read a service-account file). Takes precedence over the path.
    fcmServiceAccountJson?: string;
    /// Firebase project id used when initializing the FCM app (also present
    /// inside the service-account JSON).
    fcmProjectId?: string;
  };
  encryption: {
    cardKey: string;
    mfaKey: string;
  };
  kyc: {
    /// HMAC key used to digest BVN/NIN before storage (never the raw value).
    hashSecret: string;
  };
  passcode: {
    maxAttempts: number;
    lockMinutes: number;
  };
}

export default (): AppConfig => ({
  jobs: {
    mode: JOB_MODE,
    region: QUEUE_REGION,
    generation: queueGeneration(process.env),
  },
  aiMonitoring: { enabled: true },
  kpi: {
    showAiUsage: process.env.BONDE_KPI_SHOW_AI_USAGE === 'true',
    showFinancialEfficiency: process.env.BONDE_KPI_SHOW_FINANCIAL_EFFICIENCY === 'true',
  },
  shopping: {
    aiEnabled: true,
    openaiKey: process.env.OPENAI_API_KEY ?? '',
    model: 'gpt-6-luna',
    transcriptionModel: 'gpt-transcribe',
    braveEnabled:
      !!process.env.BRAVE_SEARCH_API_KEY?.trim() && !!process.env.SHOPPING_MERCHANT_HOSTS?.trim(),
    braveKey: process.env.BRAVE_SEARCH_API_KEY ?? '',
    merchantHosts: (process.env.SHOPPING_MERCHANT_HOSTS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    // Bill discovery and quoting are part of AI chat; provider and purchase checks fail closed.
    servicesEnabled: true,
    serviceFee: '0.00',
  },
  finance: {
    bankingProvider: 'flutterwave',
    flutterwaveSecretKey: process.env.FLUTTERWAVE_SECRET_KEY ?? '',
    flutterwaveWebhookSigningSecret: process.env.FLUTTERWAVE_WEBHOOK_SIGNING_SECRET ?? '',
    flutterwavePreferredBank: process.env.FLUTTERWAVE_DVA_PREFERRED_BANK ?? '090567',
    flutterwaveApproved: process.env.FLUTTERWAVE_WALLET_CARD_FUNDING_APPROVED === 'true',
    flutterwaveDepositFeeBearer:
      process.env.FLUTTERWAVE_WALLET_DEPOSIT_FEE_BEARER === 'customer' ? 'customer' : 'business',
    environment: process.env.BONDE_PAYMENTS_ENVIRONMENT === 'production' ? 'production' : 'sandbox',
    enabled: process.env.BONDE_PAYMENTS_ENABLED === 'true',
    ngnEnabled: true,
    feesVerified: process.env.BONDE_PAYMENTS_FEES_VERIFIED === 'true',
    treasuryVerified: process.env.BONDE_PAYMENTS_LIQUIDITY_VERIFIED === 'true',
    sudoBaseUrl: process.env.SUDO_BASE_URL ?? 'https://api.sandbox.sudo.cards',
    sudoKey: process.env.SUDO_API_KEY ?? '',
    sudoBusinessId: process.env.SUDO_BUSINESS_ID ?? '',
    sudoWebhookToken: process.env.SUDO_WEBHOOK_AUTH_TOKEN ?? '',
    ngnFundingSourceId: process.env.SUDO_NGN_CARD_FUNDING_SOURCE_ID ?? '',
    usdFundingSourceId: process.env.SUDO_USD_CARD_FUNDING_SOURCE_ID ?? '',
    ngnSettlementId: process.env.SUDO_NGN_SETTLEMENT_ACCOUNT_ID ?? '',
    usdSettlementId: process.env.SUDO_USD_SETTLEMENT_ACCOUNT_ID ?? '',
    ngnIssueFee: process.env.SUDO_NGN_CARD_ISSUANCE_FEE ?? '0.00',
    usdIssueFee: process.env.SUDO_USD_CARD_ISSUANCE_FEE ?? '0.00',
    jobToken: process.env.BONDE_JOBS_AUTH_TOKEN ?? '',
  },
  nodeEnv: process.env.NODE_ENV ?? 'development',
  profileHub: {
    billingEnabled: true,
    termsUrl: process.env.TERMS_URL || 'https://www.usebonde.com/terms',
    privacyUrl: process.env.PRIVACY_URL || 'https://www.usebonde.com/privacy',
    subscriptionTermsUrl: process.env.SUBSCRIPTION_TERMS_URL || 'https://www.usebonde.com',
  },
  port: Number(process.env.PORT ?? 3001),
  corsOrigins: (process.env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  publicUrl: process.env.PUBLIC_URL ?? 'http://localhost:3001',
  adminAppUrl: process.env.ADMIN_APP_URL ?? 'http://localhost:3000',
  contactInboxEmail: process.env.CONTACT_INBOX_EMAIL ?? 'usebonde@gmail.com',
  supabase: {
    url: process.env.SUPABASE_URL!,
    anonKey: process.env.SUPABASE_ANON_KEY!,
    serviceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY!,
  },
  auth: {
    tokenSecret: process.env.AUTH_TOKEN_SECRET!,
  },
  database: {
    url: process.env.DATABASE_URL!,
    directUrl: process.env.DIRECT_URL!,
  },
  redis: {
    url: process.env.REDIS_URL ?? 'redis://localhost:6379',
  },
  throttle: {
    ttl: Number(process.env.THROTTLE_TTL ?? 60_000),
    limit: Number(process.env.THROTTLE_LIMIT ?? 100),
    blockDuration: Number(process.env.THROTTLE_BLOCK_DURATION ?? 60_000),
    strict: {
      ttl: Number(process.env.THROTTLE_STRICT_TTL ?? 60_000),
      limit: Number(process.env.THROTTLE_STRICT_LIMIT ?? 5),
      blockDuration: Number(process.env.THROTTLE_STRICT_BLOCK_DURATION ?? 300_000),
    },
  },
  resend: {
    apiKey: process.env.RESEND_API_KEY!,
    fromEmail: process.env.RESEND_FROM_EMAIL ?? 'noreply@bonde.app',
    logoUrl: process.env.MAIL_LOGO_URL,
    assetBaseUrl: process.env.MAIL_ASSET_BASE_URL,
  },
  flutterwaveOtp: { sender: process.env.FLUTTERWAVE_OTP_SENDER ?? 'Bonde' },
  encryption: {
    cardKey: process.env.CARD_ENCRYPTION_KEY!,
    // Separate key for authenticator secrets; falls back to the app-wide key so
    // existing deployments keep working until MFA_ENCRYPTION_KEY is set.
    mfaKey: process.env.MFA_ENCRYPTION_KEY ?? process.env.CARD_ENCRYPTION_KEY!,
  },
  kyc: {
    // Pepper for the one-way identifiers. Falls back to the app-wide encryption
    // key so existing deployments keep booting until KYC_HASH_SECRET is set.
    hashSecret: process.env.KYC_HASH_SECRET ?? process.env.CARD_ENCRYPTION_KEY!,
  },
  push: {
    fcmServiceAccountPath: process.env.FIREBASE_SERVICE_ACCOUNT_PATH,
    fcmServiceAccountJson: process.env.FIREBASE_SERVICE_ACCOUNT_JSON,
    fcmProjectId: process.env.FIREBASE_PROJECT_ID,
  },
  passcode: {
    maxAttempts: 5,
    lockMinutes: 15,
  },
});
