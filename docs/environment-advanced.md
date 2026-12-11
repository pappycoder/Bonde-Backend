# Advanced environment configuration

See [payment-environment.md](payment-environment.md) for the current names, ownership and release procedure.

Start with `.env.example`. This reference is not loaded automatically; copy only
needed overrides into `.env`. Existing secrets are never rewritten.

## Optional defaults and overrides

Application URLs, rate limits, mail branding, Flutterwave OTP sender, legal URLs and separate
MFA/KYC keys have defaults in code. Firebase is optional: use inline service-account
JSON or a file path; without either, in-app notifications still work.

```dotenv
PUBLIC_URL=http://localhost:3001
ADMIN_APP_URL=http://localhost:3000
FIREBASE_SERVICE_ACCOUNT_JSON=
FIREBASE_SERVICE_ACCOUNT_PATH=
FIREBASE_PROJECT_ID=
THROTTLE_TTL=60000
THROTTLE_LIMIT=100
THROTTLE_STRICT_TTL=60000
THROTTLE_STRICT_LIMIT=5
THROTTLE_STRICT_BLOCK_DURATION=300000
THROTTLE_BLOCK_DURATION=60000
MAIL_LOGO_URL=
MAIL_ASSET_BASE_URL=
FLUTTERWAVE_OTP_SENDER=Bonde
# MFA_ENCRYPTION_KEY=<optional separate 64-character hex key>
TERMS_URL=https://www.usebonde.com
PRIVACY_URL=https://www.usebonde.com
SUBSCRIPTION_TERMS_URL=https://www.usebonde.com
BONDE_PAYMENTS_FEES_VERIFIED=false
BONDE_PAYMENTS_LIQUIDITY_VERIFIED=false
SUDO_BASE_URL=https://api.sandbox.sudo.cards
SUDO_API_KEY=
SUDO_BUSINESS_ID=
SUDO_WEBHOOK_AUTH_TOKEN=
SUDO_NGN_CARD_FUNDING_SOURCE_ID=
SUDO_NGN_SETTLEMENT_ACCOUNT_ID=
SUDO_NGN_CARD_ISSUANCE_FEE=0.00
SUDO_USD_CARD_FUNDING_SOURCE_ID=
SUDO_USD_SETTLEMENT_ACCOUNT_ID=
SUDO_USD_CARD_ISSUANCE_FEE=0.00
BONDE_JOBS_AUTH_TOKEN=
```

Shopping uses the fixed default model `gpt-6-luna`; requests use reasoning `none`.
AI shopping and usage monitoring are enabled in code. Production has no separate
pricing-approval flag; review costs when releasing the pricing configuration.

Brave search needs its key and an explicit comma-separated list of official merchant
hostnames. Missing either disables the search tool while other AI flows still work.
`SHOPPING_SEARCH_ENABLED` is obsolete; remove it from deployment settings.

## Finance and production

Flutterwave banking and checkout use `FLUTTERWAVE_SECRET_KEY`, `FLUTTERWAVE_DVA_PREFERRED_BANK`,
`FLUTTERWAVE_WALLET_CARD_FUNDING_APPROVED` and `FLUTTERWAVE_WALLET_DEPOSIT_FEE_BEARER`. Provider secrets are
backend-only and environment-isolated. See [Flutterwave + Sudo](flutterwave-sudo.md).

Sandbox is the default. Live activation requires a separate live key, written approval,
verified fees, funded Sudo settlement accounts and the existing finance gates. USD cards
and FX remain disabled until their programme and funding route are validated.

Data/TV vending has no configured supplier. Its catalog is empty, purchase attempts fail
closed and historical receipts remain readable. No environment flag reactivates a retired
provider. Product-only AI discovery remains available through OpenAI and Brave.

## Fixed product and security defaults

NGN card issuance offers Verve only. USD defines Visa and Mastercard choices, with
Mastercard as default; USD issuance stays gated pending programme/funding validation.
Brand lists, programme JSON and the NGN per-currency enable switch are not env settings.
The master payment switch, configured provider credentials, and pricing/liquidity gates
still protect issuance. Funding-source IDs, settlement account IDs and customer fees
remain environment-specific.

Passcodes allow five failed attempts before a fifteen-minute lockout. These values
are fixed in code; there are no passcode attempt or lockout env overrides. This change
does not reset an existing passcode or clear a lockout already stored in the database.

AI shopping and usage monitoring have no environment switches. OpenAI and Brave
credentials remain server-only configuration; unavailable provider credentials still
prevent provider calls. Usage rates, funding estimates and alert recipients are managed
through the existing admin monitoring configuration, not assumed from a removed flag.

## Optional request throttling overrides

Empty throttle entries are omitted from deployment manifests. The runtime defaults are:

| Variable                         | Default  | Meaning                                                  |
| -------------------------------- | -------- | -------------------------------------------------------- |
| `THROTTLE_TTL`                   | `60000`  | General counter window: one minute.                      |
| `THROTTLE_LIMIT`                 | `100`    | General counter threshold per tracker/route.             |
| `THROTTLE_BLOCK_DURATION`        | `60000`  | One-minute block after exceeding the general threshold.  |
| `THROTTLE_STRICT_TTL`            | `60000`  | Strict counter window: one minute.                       |
| `THROTTLE_STRICT_LIMIT`          | `5`      | Strict threshold on marked security-sensitive endpoints. |
| `THROTTLE_STRICT_BLOCK_DURATION` | `300000` | Five-minute block after exceeding the strict threshold.  |

Durations are milliseconds. These remain supported optional overrides; populated
settings are preserved. Strict throttling is separate from the account passcode
lockout of five failed attempts for fifteen minutes. The former zero general block duration disabled enforcement. Its default is now
one minute so the general threshold is enforced. An explicitly configured zero
still disables general blocking and should only be used deliberately.

HTTP `Retry-After` and rate-limit reset headers use seconds. Internal window and
block configuration values remain milliseconds.

Queue dispatch, queue region `iad1`, and transcription model `gpt-transcribe` are
fixed in code. Their old env variables and polling opt-ins are rejected. The
production-sandbox exception remains an explicit environment-specific switch.

Profile billing is enabled in code with no environment switch. AI credit purchases,
Premium subscriptions and billing jobs still require their normal authorization,
payment-method availability, provider configuration and financial prerequisites.
