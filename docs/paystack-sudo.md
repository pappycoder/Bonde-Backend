# Paystack banking and Sudo cards

See [payment-environment.md](payment-environment.md) for the current names, ownership and release procedure.

Paystack collects NGN wallet deposits through dedicated virtual accounts (DVAs), validates
BVN against an existing linked bank account, and pays withdrawals. Sudo remains the issuer.
Bonde's immutable ledger remains the monetary authority; cards retain separate allocations.
No Paystack call is made inside the real-time Sudo authorization decision.

## Configuration

All Paystack values are backend-only and environment-specific. Never put a secret in the
mobile, admin, or website manifests. The mobile app discovers the banking provider through
`GET /finance/overview`; its existing main API URL remains unchanged.

| Variable | Sandbox | Live |
| --- | --- | --- |
| `BONDE_PAYMENTS_ENVIRONMENT` | `sandbox` | `production` |
| `PAYSTACK_SECRET_KEY` | Secret `sk_test_…` | Separate secret `sk_live_…` |
| `PAYSTACK_WEBHOOK_SIGNING_SECRET` | Optional Test-mode `whsec_…` | Separate Live-mode `whsec_…` when available |
| `PAYSTACK_DVA_PREFERRED_BANK` | `test-bank` | Approved `titan-paystack` or `wema-bank` |
| `PAYSTACK_WALLET_CARD_FUNDING_APPROVED` | `false` is allowed for test keys | `true` only after written approval |
| `PAYSTACK_WALLET_DEPOSIT_FEE_BEARER` | `business` or `customer` | Confirm the customer pricing policy |
| `BONDE_PAYMENTS_ENABLED` | Enable after test credentials are configured | Enable after programme approval |
| `BONDE_PAYMENTS_FEES_VERIFIED` | Confirm the configured issuance and payout pricing | Confirm contracted pricing |
| `BONDE_PAYMENTS_LIQUIDITY_VERIFIED` | Confirm Sudo and Paystack available test balances | Confirm prefunding and replenishment |

The private `.env.vercel.json` and tracked example include these settings. Private manifest
keys start blank, activation gates start false. No credentials or provider approvals are
invented. A Production Vercel target can still use the existing explicit sandbox exception;
the Vercel target name does not make a test key a live key.

Use the existing `scripts/env-vercel.mjs` validation/export/sync workflow after entering
credentials. Update the GitHub `BONDE_ENV_JSON` secrets from the same complete manifest;
never print the file or secret values. No remote secrets are changed by this implementation.

## Account setup and consent

1. Create a Nigerian Paystack Registered Business and complete business compliance.
2. Request approval for stored customer wallet balances, bank payouts, and funding Sudo
   issued cards. Confirm the required licence/regulated partnership evidence, account limits,
   reserves, collection charges, validation charges, and settlement availability in writing.
3. Configure a test secret in the intended backend manifest target. Set the Paystack webhook
   to `https://<backend-host>/api/finance/webhooks/paystack` (for main:
   `https://api.usebonde.com/api/finance/webhooks/paystack`). Configure test/live dashboards
   separately, pointing at the corresponding database/environment. Never mix the keys.
4. The customer explicitly consents in the mobile setup form, provides legal details, BVN,
   existing bank/account and an international phone number. No Termii OTP is required.
5. `/finance/identity/bank/paystack` durably claims setup before the provider assignment POST.
   Only keyed BVN/contact/legal-detail digests and opaque references are stored. A signed
   identification-success event proves validation; an existing DVA alone never does.
6. Fetch/reconcile the owned customer and account. Customer must re-enter matching verified
   identity details for Sudo cardholder setup; BVN is never recovered from storage.

Paystack documents test credentials and `test-bank` simulated deposits:
- https://paystack.com/docs/identity-verification/validate-customer/
- https://paystack.com/docs/payments/dedicated-virtual-accounts/

Use those published fixtures only in test mode. These APIs have not been called against a
Bonde Paystack account until a test key is supplied. Automated provider fakes test our
contracts but do not establish programme eligibility or sandbox compatibility.

## Dashboard URLs and signature compatibility

For the main API while using sandbox payments, configure Paystack **Test mode**:

| Dashboard setting | URL |
| --- | --- |
| Webhook URL | `https://api.usebonde.com/api/finance/webhooks/paystack` |
| Callback URL | `https://api.usebonde.com/api/billing/checkout/return` |

For Preview, use `https://staging-api.usebonde.com` with the same paths. Test/live
webhook settings and credentials are separate. The checkout request explicitly sends
its callback URL derived from `PUBLIC_URL`, so a dashboard callback is optional for
this integration. No additional callback/webhook URL environment variables are needed.
Returning to checkout never proves payment; the server independently verifies it.
These routes must be deployed and reachable before dashboard delivery can be verified.

The handler supports timestamped `Paystack-Signature` delivery using a separate
`PAYSTACK_WEBHOOK_SIGNING_SECRET` (`whsec_…`). It verifies the exact raw bytes with
HMAC-SHA512, accepts a maximum 300-second clock difference, and supports multiple `v1`
signatures during key rotation. A supplied modern header is never downgraded to legacy
verification after failure. Once a signing secret is configured, legacy-only delivery is
rejected.

If the signing-secret dashboard feature is unavailable, leave this value blank and retain
the normal API secret. Paystack documents legacy `X-Paystack-Signature` verification with
that secret until modern delivery becomes available. Restricted API keys cannot verify
legacy delivery. Do not invent a signing secret or copy the API key into this field.
See https://paystack.com/docs/v2/developer-tools/integration/webhooks and
https://paystack.com/docs/api/transaction/.

## Money movement and fees

Deposits: bank → assigned DVA → authenticated Paystack transaction verification → one
balanced journal → customer wallet. Verify provider domain, successful status, currency,
customer code, dedicated-account channel, destination account, integer kobo and fees.
Credit exactly once per provider transaction ID, including concurrent webhook delivery.
Checkout payments never become wallet deposits.

With `business`, the full deposit credits the customer and collection fees are booked to
business expense. With `customer`, the actual verified provider fee is deducted. Default
published DVA pricing is 1%, capped at ₦300 per deposit; request a negotiated quote.

Withdrawals use amount-dependent fees: ₦10 up to ₦5,000; ₦25 above ₦5,000 through ₦50,000;
₦50 above ₦50,000. Add ₦50 duty for qualifying transfers of ₦10,000 or more. Backend proofs
reject a stale/tampered fee. Recipient identity is re-resolved before submission and matched
again on authenticated transfer verification. The operation UUID is the permanent provider
reference. An ambiguous transfer POST is never blindly repeated.

When transfer verification omits `fee`, settlement uses the published amount-band/duty
schedule. Confirm fee fields and contracted rates during sandbox acceptance; update the
quote/settlement fee policy before enabling custom rates. Excess confirmed fees are business
exceptions, never unauthorized additional customer debits. A reversed payout returns only
the principal; fees are not assumed refunded without evidence.

Card choices are fixed: NGN Verve; USD Visa/Mastercard (USD issuance remains gated).
NGN has no per-currency enable env; the master and provider verification gates still apply.

Card creation: reserve wallet issuance fee/initial allocation → Sudo creates card using the
selected programme/settlement account → existing issuance settlement releases or finalizes
the reservation. Sudo gateway authorization continues using existing card allocations/rules.

Paystack receipts are not instant Sudo liquidity. Keep a funded Sudo NGN settlement account
and obtain approval for the transfer/settlement replenishment route. No automated treasury
transfer has been added. Manual payouts into a Paystack balance require support approval and
a partner-bank account; default Paystack payout timing is T+1 working day. Confirm actual
deposit-to-transfer availability. Monitor `/admin/finance/liquidity`; balances may overlap
while settlement/replenishment is in flight and must not be blindly summed.

USD cards and FX remain disabled until the USD programme and executable two-way funding
route are validated. Enabling a flag does not bypass that existing gate.

## Checkout, retries and operations

AI-credit/Premium purchases retain wallet payment and add Paystack hosted bank-transfer
checkout (`channels: ['bank_transfer']`). The mobile WebView loads only the validated
Paystack checkout host and the owned return URL. Return navigation never grants entitlement.
The backend independently verifies the reference, domain, channel, currency and exact amount.
Concurrent callback/reconcile attempts grant the purchase once, without crediting its value
to the wallet. Checkout references and provider transaction identifiers cannot be reused.

Webhook HMAC-SHA512 verification uses exact raw request bytes and constant-time comparison.
Never persist full callback bodies. The finance inbox stores references only; existing Vercel
Queues resume transient work. No polling runner, interval, root-route ping, or new SDK is
introduced. The bank catalog uses one complete non-cursor request with a one-day cache TTL
and a bounded result size; page numbers are not used with the unpaginated provider response.

After an unknown account-assignment/checkout/transfer response, reconcile first. Never reset
PROCESSING/UNKNOWN, create a new transfer reference, or repeat a money-moving POST merely
because the network failed. Customer identification/assignment failure enters support review;
signed success plus provider lookup can recover it. A lost checkout initialization response
without a saved URL needs provider/dashboard reconciliation before another checkout is made.

Signed refund/dispute events are independently looked up, freeze financial outflows for the
owned account, and retain a REVIEW inbox record. Support must reconcile the provider's actual
refund/reversal, entitlement effects and any spent funds before unfreezing. No guessed refund,
negative wallet, or silent ledger deletion is allowed.

All current banking and checkout flows use Paystack. Retired provider clients, webhooks,
OTP flows, credentials and service-vending adapters are removed. Historical records and
applied migrations remain immutable. Unknown callbacks return 410 before application bootstrap
on Vercel. Retired financial operations are quarantined for review without releasing holds
or contacting a provider. The additive cutover migration blocks activation if
legacy bank accounts are still active or previous bank/service/checkout operations are
unsettled. Reconcile/retire those through the previous release/provider dashboard before
running the cutover. Do not relabel legacy records as Paystack or fabricate reversals.

Data/TV purchases have no configured supplier. Their catalog is empty and new purchase
attempts fail closed. Existing receipts remain readable. A replacement supplier needs a
separate integration; Paystack collections and Sudo issuing do not provide those vends.

## Release acceptance

First disable finance and service purchases in the previous release and disable retired-provider
webhook subscriptions at the supplier dashboard. Wait for in-flight requests, and reconcile/retire
old provider accounts and payments. Then apply the additive migration through the normal deployment
workflow before new code uses the columns. Back up financial data and check pending operations
before provider cutover.
Test signed/replayed callbacks, deposit destination/fee mismatches, concurrency, pending/
failed/reversed withdrawals, checkout amount mismatches, passcodes, and Sudo authorization
controls. Confirm test-key/provider acceptance end to end before changing any live gates.

References:
- https://paystack.com/pricing
- https://support.paystack.com/en/articles/7573314
- https://support.paystack.com/en/articles/2131074
- https://docs.sudo.africa/reference/customers
- https://docs.sudo.africa/reference/accounts
- https://blog.sudo.africa/building-and-managing-ngn-cards-with-sudo-africa/
