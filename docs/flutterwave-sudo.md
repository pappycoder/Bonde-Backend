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
- `FLUTTERWAVE_WALLET_DEPOSIT_FEE_BEARER`: `business` (default) or `customer`.

Set credentials separately for sandbox and production. Existing private `.env` and
`.env.vercel.json` files are deliberately not populated with invented credentials.
The private local manifests have retired Paystack/Safe Haven variables removed and empty
Flutterwave keys added. They remain ignored by Git and are not pushed to Vercel by this change.
Use the existing environment tooling and the updated example manifests to configure them.
Keep `BONDE_PAYMENTS_ENABLED`, fees and liquidity gates disabled until validated.
Flutterwave BVN verification requires account enablement from Flutterwave.
Confirm virtual-account access, payout access, wallet/card funding approval and prefunding
arrangements with Flutterwave before enabling production. No deployment is performed here.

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
be credited as deposits. Provider fees use `app_fee` and `merchant_fee` in major units.

Bank catalogs use `/banks/NG`; recipient names use `POST /accounts/resolve`.
`GET /api/finance/withdrawal-fee?amount=…` queries actual Flutterwave transfer fees.
Proof creation and execution recheck the provider fee; no Paystack fee bands are reused.
Payouts use `/transfers` with the operation ID as reference. Reconciliation queries by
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
