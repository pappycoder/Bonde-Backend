# Flutterwave banking and Sudo cards

The backend uses Flutterwave **v3**, with bearer secret keys and major currency units
(NGN 100.25 is sent as `100.25`, never 10025). Sudo remains the card issuer.
The immutable double-entry ledger remains the source of wallet balances.

## Configuration and release

Backend-only variables:

- `FLUTTERWAVE_SECRET_KEY`: sandbox `FLWSECK_TEST-…`, production `FLWSECK-…`.
- `FLUTTERWAVE_WEBHOOK_SIGNING_SECRET`: the dashboard webhook secret hash (at least 16 characters).
- `FLUTTERWAVE_DVA_PREFERRED_BANK`: numeric virtual-account bank code; default `090567`.
- `FLUTTERWAVE_WALLET_CARD_FUNDING_APPROVED`: explicit production business-use approval gate.
- Deposit fees are customer-paid by product policy. The legacy bearer setting is ignored.
- New cards are NGN Verve only, with a fixed ₦1,000 total issuance price; the legacy issuance-price setting is ignored.

Set credentials separately for sandbox and production. Private `.env` and
`.env.vercel.json` files remain ignored by Git; example manifests contain no secrets.
Retired Paystack/Safe Haven variables are not part of the active configuration.
Use the existing environment tooling to validate and synchronize the intended deployment scope.
Keep `BONDE_PAYMENTS_ENABLED`, fees and liquidity gates disabled until validated.
Flutterwave BVN verification requires account enablement from Flutterwave.
Confirm virtual-account access, payout access, wallet/card funding approval and prefunding
arrangements with Flutterwave before enabling real-money processing. Deploying code does not bypass these gates.

Apply migrations using the existing deployment workflow before starting the new backend.
The additive migration retains Paystack customer IDs, provider labels, historical orders
and journal references. It does not relabel existing money or account numbers.
Existing Paystack accounts need explicit operational reconciliation and a new Flutterwave
onboarding process; the application does not reinterpret them as Flutterwave accounts.
Outstanding Paystack payments and withdrawals must be reconciled before cutover.

## Identity and static virtual accounts

`POST /api/finance/identity/bank/flutterwave` starts BVN owner consent and returns
`consentUrl`. Mobile opens Flutterwave's hosted NIBSS consent page. After consent, refresh
account status (`POST /api/finance/identity/reconcile`, see controller for route).
The backend queries `/bvn/verifications/{reference}`, checks COMPLETED, the reference,
keyed BVN digest and legal-name digest. Only then does it create a permanent NGN virtual
account with `/virtual-account-numbers` and a stable `bonde-wallet-{userId}` reference.
A created account by itself is never taken as proof of identity verification.
Only keyed identity digests and opaque references are persisted, not BVN payloads.
Provisioning is claimed before the POST: uncertain results enter REVIEW and require support
reconciliation rather than risking duplicate accounts. Do not blindly reset REVIEW records.

## Payments and withdrawals

Subscription checkout uses `/payments` with `payment_options: banktransfer`, a unique
`bonde-billing-{orderId}` tx_ref and the backend return URL. The redirect does not grant
value. Server verification by tx_ref checks successful status, bank transfer type,
reference, currency and exact expected amount before fulfillment.

Wallet deposits use the transaction ID from `charge.completed`, then independently fetch
`/transactions/{id}/verify`. They must match the stable wallet reference, customer email,
NGN and bank-transfer payment type. One journal per transaction ID prevents duplicate
credits even when the permanent account reference is reused. Subscription payments cannot
be credited as deposits. See [the customer-paid fee policy](customer-paid-fees-2026-12-18.md) for gross-up, itemization, actual settlement checks and fee-liability reconciliation.

Bank catalogs use `/banks/NG`; recipient names use `POST /accounts/resolve`.
`GET /api/finance/withdrawal-fee?amount=…` queries actual Flutterwave transfer fees.
Proof creation and execution recheck the provider fee; no Paystack fee bands are reused.
Payouts use `/transfers` with the operation ID as reference in live mode; sandbox
references append `_PMCKDU_1` for Flutterwave's one-minute success simulation.
The exact reference is stored before the provider call. Reconciliation queries by
reference and checks amount, currency, bank code and account number before settlement.
An ambiguous payout is reconciled, never automatically sent again. Liquidity reads
`/balances/NGN` independently of Sudo balances.

## Webhooks

Configure `https://<backend>/api/finance/webhooks/flutterwave` separately in each dashboard,
with retries enabled. v3 `verif-hash` is compared in constant time with the dashboard secret
hash. If `flutterwave-signature` is supplied, HMAC SHA256/base64 over exact raw bytes is
required and cannot fall back to the secret-hash check. Critical data is re-queried.
`charge.completed` routes subscription references to billing and transaction IDs to deposits;
`transfer.completed` routes operation references to payout reconciliation.

## Official references

- [Checkout](https://developer.flutterwave.com/docs/collections-inflow/flutterwave-standard)
- [Webhooks](https://developer.flutterwave.com/docs/webhooks)
- [Transaction verification](https://developer.flutterwave.com/docs/transaction-verification)
- [BVN consent](https://developer.flutterwave.com/docs/kyc)
- [NGN virtual accounts](https://developer.flutterwave.com/docs/virtual-accounts/ngn)
- [Transfers](https://developer.flutterwave.com/api/transfers/create-a-transfer)

## Operator sandbox onboarding without BVN consent

Direct static DVA creation succeeded with Flutterwave's documented mock BVN on
2026-12-10, without calling `/bvn/verifications`. This confirms a sandbox option;
it does not establish verified ownership of a live BVN or production approval.
The normal live onboarding and KYC checks remain unchanged.

`pnpm sandbox:onboard --environment production --email <test-account-email>`
uses the selected private manifest section, but refuses execution unless the
finance configuration, Flutterwave key, Sudo URL and immutable database marker
all identify sandbox. The Vercel target can therefore be `production` while the
provider/ledger environment must still be sandbox. The tool provisions real
provider sandbox objects, records `TEST_FIXTURE` audit metadata and never writes
`KycVerification.status=VERIFIED`. It has no public HTTP endpoint. Uncertain
provisioning remains claimed and requires reconciliation rather than another POST.

For a DVA already created during an operator probe, `--dva-result <private-json>`
accepts its original successful attempt record (owner, wallet reference and provider
response). It verifies the account with Flutterwave before linking it. Never use
an unrelated provider response or modify an attempt record to bypass a claim.

`pnpm sandbox:deposit --environment production --email <test-account-email>
--amount 25000 --record /tmp/bonde-sandbox-deposit.private.json` creates a hosted
bank-transfer test checkout. Open `checkoutUrl` from the private record, complete
the mocked payment, then rerun the exact command to verify and deliver its signed
notification to the configured backend. The record prevents creating a second
checkout on retry. No wallet balance is written by the tool: the normal provider
verification and balanced deposit journal must succeed. Keep attempt files private.
Flutterwave's direct and hosted sandbox payments can return a `ravesb_…` merchant
mock email. This alias is accepted only with a test key, sandbox configuration and
an explicitly provisioned sandbox fixture customer. Ordinary sandbox customers and
all live payments still require an exact owner email match.

Static deposits retain `bonde-wallet-{userId}` references. Individually initiated
wallet top-ups use `bonde-wallet-{userId}-{topupId}`, with both identifiers UUIDs.
Both formats require the same provider verification and transaction-ID deduplication.

Sudo fixtures follow [Sudo's sandbox testing guide](https://docs.sudo.africa/docs/testing).
Use its simulators for authorizations and reversals after creating and funding a card
through the normal Bonde passcode/proof/operation flow. Simulator funds and fixture
identity records cannot be moved into a production ledger; production needs its own
provider configuration, database and approved identity-verification flow.

### Authorization latency

Vercel functions run in `fra1`, alongside the current Supabase database in
`eu-central-1`. Keep this placement aligned if the database moves: Sudo requires
authorization responses within four seconds, and the authorization transaction
performs serial ledger and policy checks. Gateway timeouts must decline by default.

## Checkout recovery and subscription lifecycle

Checkout creation is claimed before contacting Flutterwave. A definitive provider
rejection releases only that pending, URL-less attempt, so the owner can retry or
cancel it. Timeouts, malformed responses and uncertain outcomes remain claimed:
never clear an old claim merely because reference verification returns no payment.
The checkout may still accept a payment. A later independently verified payment
can settle the original pending order once, even if its checkout URL was lost.
Historical lost links need provider reconciliation before closure or replacement.

Concurrent renewal jobs reuse the winning renewal order when a composite-key
insert races. Settlement still locks the profile, checks the exact renewal due
date and cancellation state, and books one balanced debit and credit grant.

`test/billing-lifecycle.e2e-spec.ts` exercises these cases against the disposable
local PostgreSQL database: duplicate Premium confirmation, cancelled-period
expiry, concurrent renewal, insufficient renewal funds, annual monthly releases
across leap-year boundaries, definitive checkout rejection/retry, and uncertain
checkout recovery with a competing verified callback. Only the test clock moves;
never change a deployed customer's billing dates to simulate expiry.

Flutterwave's test-mode limitations explicitly exclude virtual-account funding
and settlement of mock collections into payout balance. Hosted deposit testing
therefore does not prove a dedicated-account incoming transfer. Keep that check
open for provider-assisted simulation or separately authorized real-money testing.
See [test-mode limitations](https://flutterwave.com/gb/support/integrations/are-there-any-limitations-in-test-mode).

## Phone verification

Phone OTPs use Flutterwave v3 POST /otps and POST /otps/:reference/validate.
The mobile app accepts six digits for phone verification; Resend email/reset codes
remain four digits. FLUTTERWAVE_OTP_SENDER defaults to Bonde and may be shared
between deployment environments. OTP requests reuse FLUTTERWAVE_SECRET_KEY;
that secret remains sensitive and environment-specific. No SMS-provider fallback
is used, and no provider-generated code is returned to the mobile app.

Canonical E.164 ownership, five-minute expiry, five verification attempts,
resend invalidation and atomic single-use consumption bind each reference to the
current account and saved phone. A failed provider request leaves verification
false. Flutterwave requires funding in its NGN merchant balance for OTPs; its
documented SMS price is NGN 4 per send. This is an operating cost borne by Bonde,
not a wallet deduction from the user. Check current provider pricing before launch.

Sources: https://developer.flutterwave.com/docs/otp and
https://developer.flutterwave.com/api/otps/create-otp.

Run `pnpm test:phone-verification` with local PostgreSQL/Redis to run the provider-contract and phone-security integration tests. These tests stub Flutterwave and never send SMS or modify a hosted account. Live proof requires an SMS delivered to the specified account number and the user entering its code in the app; payment test OTPs are not phone-verification fixtures.

## Phone OTP sandbox contract and live release

`pnpm test:phone-verification` runs local deterministic tests, including a guarded
sandbox-harness regression suite. It sends no external SMS.

For a real Flutterwave test-key contract check, run from the backend directory:

```sh
pnpm test:phone-verification:sandbox --environment production --email AUTHORIZED_EMAIL --phone +234AUTHORIZED_NUMBER
```

Here `production` selects the Vercel manifest section hosting the current deployed
sandbox; the script still requires BONDE_PAYMENTS_ENVIRONMENT=sandbox and a
FLWSECK_TEST- key before any network access. It sets send=false, holds the returned
OTP only in process memory, verifies a wrong code is rejected, then validates the
correct code (preserving leading zeros). It prints only redacted outcome metadata.
It never connects to Bonde or its database. Exit codes: 0 passed, 2 provider-blocked,
1 failed/refused. A funding rejection is a blocker, never a mocked provider pass.
Provider contract success does not prove SMS delivery or ownership of a phone.

The deployed application always uses send=true, discards response OTPs and accepts
only user-entered six-digit codes validated against the stored provider reference.
The OTP client checks the configured payment environment against its key prefix:
production requires FLWSECK-; sandbox requires FLWSECK_TEST-. Mismatches fail closed
before provider contact. There is no sandbox-code endpoint, app bypass or shared
production test code. Do not log provider bodies, references, codes or secret keys.

For an actual live release, configure the live secret as sensitive on the intended
backend environment, confirm merchant NGN funding and SMS enablement with Flutterwave,
and perform an authorized real-delivery test. Keep the existing ownership, expiry,
attempt, resend, throttle and atomic-consume checks enabled. Do not switch the shared
payment environment merely to test SMS: that also changes financial provider mode.
No successful sandbox code should be used to certify production phone ownership.
Current test-key generation has returned an NGN merchant-funding error; neither
free sandbox generation nor live SMS delivery is certified until observed.

References: https://developer.flutterwave.com/docs/otp and
https://developer.flutterwave.com/api/otps/create-otp .

## Bill payments from AI chat

Flutterwave bill payments use the same server credential as the banking API, but
are enabled in AI chat by default, without an additional environment switch.
Merchant access and server IP allowlisting must be valid for provider calls to
succeed; provider errors fail closed before any quote or wallet reservation. Catalog reads do not require
a wallet/card business-use approval flag. Purchases additionally require the
existing enabled payments, verified fees and verified liquidity configuration,
and the database installation marker must match the provider environment.

The assistant discovers Nigerian AIRTIME, MOBILEDATA, CABLEBILLS, INTSERVICE,
UTILITYBILLS and TAX billers from `/top-bill-categories` and
`/bills/{category}/billers`. It uses only returned `flw:<category>:<biller_code>`
identifiers. `/billers/{biller_code}/items` supplies package prices, item codes,
beneficiary labels and provider fees. Fixed-price packages cannot be overridden.
For supported variable-amount items, the user supplies the amount; zero-priced
mobile-data or cable packages are not offered as invented packages. Tax requests
require the user's existing assessment/reference, not an AI tax calculation.

The chat tools can prepare a five-minute quote, validate its beneficiary and read
owned orders. They cannot pay, create a passcode proof, choose a passcode or approve
an order. The mobile review displays recipient, verified account name where
applicable, amount, fees and total. Approval uses the existing exact-quote proof
and single-use passcode flow. Every repeated purchase requires another quote and
approval. AI credits are separate from wallet money. Reminders never authorize
payments.

The customer pays the explicitly quoted provider fee; Bonde's added service fee
remains zero. The provider fee is stored separately and is sent to the provider
settlement ledger account, not booked as Bonde fee revenue. Available provider
NGN funds must cover amount plus provider fee before customer funds are reserved.
Price, provider fee, native item and beneficiary are checked again before approval
and submission. A terminal provider rejection releases the entire reservation.

Orders reserve wallet funds once and are submitted by the existing durable
`services` queue. Native Flutterwave transaction references from accepted POSTs
are stored for independent `/bills/{reference}?verbose=1` queries. A timeout or
lost POST result is never followed by another POST: recovery queries the original
identity. Receipt reference, amount, recipient, NGN/country, fee and any supplied
native bill/item identity must match. An HTTP 200 or outer `status: success` only
means a status lookup succeeded; an explicit terminal delivery state is required.
Missing/ambiguous status and mismatched evidence keep the order pending and funds
reserved. Operator/provider investigation may be required if a lost response
cannot be recovered by custom reference. Do not reset or resubmit such orders.

Prepaid electricity tokens are shown only on owned successful receipts, never in
chat prompts, logs or the pending-order screen. Existing service receipts and
legacy provider labels are retained. The additive migration adds quote
`provider_fee` and order `recharge_token`; deploy it before the backend update.

### Test evidence and account access

On 12 December 2026 the read-only Bonde sandbox request to
`/top-bill-categories?country=NG` returned HTTP 400 with an IP-whitelisting
requirement. No purchase, fund movement or recipient submission was performed.
Stable backend outbound IPs must be approved/allowlisted in Flutterwave before
provider-backed bills can be used. A hosted serverless deployment may require configured
static egress. Do not allowlist arbitrary addresses to bypass this requirement.

Local tests use the real protocol adapter with mocked Flutterwave responses plus
Docker-backed wallet/quote/order tests. They prove application behavior, not
merchant API access, actual bill delivery or real fees. Once access is available,
verify catalogs, bill-item/beneficiary validation, available NGN balance, explicit
verbose terminal status, custom-reference recovery and prepaid token fields with
supported sandbox fixtures. Test phone airtime/data fulfillment only with provider
sandbox fixtures. Existing sandbox-only authorization does not authorize a real
recharge, tax payment or utility payment.

Official contracts:
- https://developer.flutterwave.com/docs/bill-payments
- https://developer.flutterwave.com/api/bills/get-biller-information
- https://developer.flutterwave.com/api/bills/get-bill-information
- https://developer.flutterwave.com/api/bills/validate-customer-details
- https://developer.flutterwave.com/api/bills/create-a-bill-payment
- https://developer.flutterwave.com/api/bills/get-status-of-a-bill-payment

Run `pnpm test:bill-payments` for the repeatable local protocol, AI quote and
Docker-backed purchase regressions. It never sends a real recharge or bill payment.
