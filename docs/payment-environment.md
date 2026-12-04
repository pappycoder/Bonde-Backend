# Payment environment variables

Payment configuration is server-only. The names identify the provider or the Bonde
component that owns the setting. `.env.vercel.json` is the private source of truth;
`.env.vercel.example.json` contains empty credentials. Keep Preview and Production
values separate. No credential values belong in this guide.

## Bonde controls shared by Paystack and Sudo

| Variable | Purpose and source |
| --- | --- |
| `BONDE_PAYMENTS_ENABLED` | Bonde's master switch for financial operations. Keep false until setup is verified. |
| `BONDE_PAYMENTS_ENVIRONMENT` | `sandbox` or `production` for both providers and the immutable ledger installation. |
| `BONDE_PAYMENTS_FEES_VERIFIED` | Operator confirmation that customer issuance and payout pricing has been checked. |
| `BONDE_PAYMENTS_LIQUIDITY_VERIFIED` | Operator confirmation that Paystack payout balance and Sudo prefunding/replenishment are verified. |

These controls belong to Bonde because they span both providers. Renaming them does
not enable payments, change prices or rotate keys.

## Paystack: banking, deposits, payouts and checkout

| Variable | Purpose and source |
| --- | --- |
| `PAYSTACK_SECRET_KEY` | Paystack dashboard test/live secret; backend only. |
| `PAYSTACK_WEBHOOK_SIGNING_SECRET` | Separate Test/Live `whsec_…` from Paystack API configuration. Leave blank if unavailable; the documented legacy webhook signature uses the normal API secret until modern delivery is enabled. Backend only. |
| `PAYSTACK_DVA_PREFERRED_BANK` | Bank for dedicated virtual deposit accounts: `test-bank` in sandbox; approved `titan-paystack` or `wema-bank` in production. |
| `PAYSTACK_WALLET_CARD_FUNDING_APPROVED` | Bonde operator attestation of written Paystack approval for the wallet, withdrawal and Sudo card-funding use case. Setting true does not obtain approval. |
| `PAYSTACK_WALLET_DEPOSIT_FEE_BEARER` | Bonde collection-fee policy: `business` absorbs verified fees; `customer` deducts them from the verified wallet deposit. |

Payout fee bands and duty are implemented in the Paystack client. They do not use an
old flat withdrawal fee or a treasury account-number environment variable.

## Sudo: card issuing, gateway authorization and settlement

| Variable | Purpose and source |
| --- | --- |
| `SUDO_BASE_URL` | Sudo API origin matching the shared provider environment. |
| `SUDO_API_KEY` | Sudo business API credential. |
| `SUDO_BUSINESS_ID` | Sudo business identifier. |
| `SUDO_WEBHOOK_AUTH_TOKEN` | Shared secret for authenticating Sudo callbacks; must match the gateway/webhook configuration. |
| `SUDO_NGN_CARD_FUNDING_SOURCE_ID` | Sudo NGN funding-source object ID for the default programme. |
| `SUDO_NGN_SETTLEMENT_ACCOUNT_ID` | Sudo NGN settlement account object ID; **not** its bank account number. |
| `SUDO_NGN_CARD_ISSUANCE_FEE` | Customer issuance charge in NGN for the default programme; a Bonde pricing decision, not a provider fee lookup. |
| `SUDO_USD_CARD_FUNDING_SOURCE_ID` | USD funding-source object ID used by existing programme plumbing. |
| `SUDO_USD_SETTLEMENT_ACCOUNT_ID` | USD settlement account object ID used by programme plumbing and liquidity checks. |
| `SUDO_USD_CARD_ISSUANCE_FEE` | USD customer issuance charge used by existing programme metadata. |

Card choices and programmes are fixed in code: NGN offers Verve only; USD defines
Visa and Mastercard, with Mastercard as its default. NGN has no per-currency enable
switch. The master payment, provider, pricing and liquidity checks still apply.
Each currency uses its configured Sudo funding source, settlement account and customer
issuance fee; brands/programme JSON are not environment inputs. USD issuance and FX
remain unavailable until programme/funding validation is implemented. The fixed USD
choices do not claim provider approval or activate USD issuance.

`CARD_ENCRYPTION_KEY` and `KYC_HASH_SECRET` remain unchanged: they protect existing
stored data and are also used outside the provider integration. Do not rotate them
as part of renaming environment variables.

## Bonde jobs

| Variable | Purpose and source |
| --- | --- |
| `BONDE_JOBS_AUTH_TOKEN` | Bonde machine credential for seeding/recovering finance and shopping jobs; not a provider credential. |

Queue mode and region `iad1` are fixed in code. Publishers and consumers use one
shared region constant. Timers cannot be enabled by an env toggle. The legacy polling
CLI refuses to start, and its optional Docker service has been removed. Local app
startup also requires queue credentials for operations that publish durable jobs;
automated tests mock the transport rather than using a polling env override.

`ALLOW_PRODUCTION_SANDBOX` remains configurable: it is the explicit testing exception
for a Production Vercel target. Set it false/remove it only when live provider
configuration and separate production database/Auth are ready. Queue/transcription
cleanup does not change this flag or payment activation gates.

## Removed settings and release procedure

Brand/programme lists, the NGN per-currency switch, and passcode attempt/lockout settings
are fixed in code and absent from manifests. Passcodes use five attempts and a fifteen-minute
lockout.

The banking-provider selector was removed: Paystack is the only current banking client.
The old treasury account-number setting, ineffective USD enable switch, and retired
service-vending enable/fee variables were removed. Service purchases remain disabled
in runtime configuration until a replacement supplier is integrated.

Old names are rejected by environment tooling and application validation. They are
listed only in the retirement guards to prevent a stale pull or GitHub secret from
reintroducing them. Active manifests contain the renamed keys and preserve credential
values; there are no runtime aliases.

Before releasing these changes:

1. Update each GitHub environment's `BONDE_ENV_JSON` from the cleaned private manifest.
2. Validate both targets with `node scripts/env-vercel.mjs validate --environment <target> --deployment`.
3. Push the renamed settings to the corresponding Vercel project/target and remove the
   retired key records there. A normal env push upserts keys; it does not delete old ones.
4. Deploy only after the hosted key inventory is clean. An existing deployment keeps its
   original environment snapshot; the new build requires the renamed keys.
5. Run the provider cutover/acceptance procedure in [paystack-sudo.md](paystack-sudo.md).

This local cleanup does not modify GitHub secrets, hosted Vercel values, provider
configuration, stored financial records or the currently running deployment.

## AI defaults

AI shopping and usage monitoring are enabled in code. There is no pricing-approval
activation flag. Provider credentials, model selection and merchant allowlists remain
configurable; customer credit checks and usage metering remain in place. Pricing review
belongs to the release process. The retired AI switches are rejected by the same env
validation guard as other removed variables and must be removed from hosted keys when
releasing this code.

Voice transcription uses the fixed `gpt-transcribe` model. There is no transcription
model env override; OpenAI credentials remain required.

Profile billing is enabled in code. The old billing env switch is retired; billing
availability still depends on configured payment methods and existing payment gates.
