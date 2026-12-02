# Sudo and Safe Haven finance

The implementation lives on `feat/sudo-safehaven-integration` in Backend, Mobile,
and Admin. Nothing here activates a provider account, deploys migrations to a
hosted database, or moves production money automatically.

## Responsibilities and money flow

Safe Haven provides verified NGN subaccounts, transfer lookup, name enquiry and
bank payouts. Sudo issues virtual cards using a gateway funding source. Bonde's
`finance_accounts`, journals and entries represent the customer liability and
its allocation. The older `wallets.balance` column is development data; it is
never imported as live money. Existing transaction rows are display projections,
not the source used to authorize payments.

A deposit is credited once after a server-side transfer query confirms the
receiving account, provider identity, amount and completed status. Configure
`SAFE_HAVEN_INCOMING_FEE_BEARER` from the verified contract: recipient fees are
deducted from credited funds; sender fees are not. The default `unknown` blocks
activation rather than guessing which side paid. A durable
SWEEP operation moves that asset to the configured treasury account; the sweep
does not credit the user again. Verify that your approved linked settlement
arrangement makes that treasury money available to Sudo. Do not count linked
Safe Haven and Sudo balance snapshots as independent assets.

Wallet available funds, card allocations and payment holds are different ledger
accounts. Allocation moves between them are balanced journals in one database
transaction. Authorization reserves the complete Sudo pending amount, including
provider fees. Capture consumes the hold without another wallet debit. Refunds,
reversals and closure release funds only after provider confirmation. Unmatched
fees, excess captures and uncertain outcomes enter the admin exception queue.
They never generate a guessed user debit.

Money commands require an operation-bound, single-use proof issued after the
server checks the user's passcode. Commands also require `Idempotency-Key`.
Network timeouts preserve reservations. Workers query existing provider records
instead of repeating a transfer or issuance POST. They can recover lost card or
transfer IDs using the original metadata/payment reference. Identity creation
can be reconciled by the admin using the original external reference.

Customer fees cannot exceed the confirmed payout quote. A lower confirmed fee
is returned automatically; an unexpected excess is recorded as a business
expense and an exception for investigation. Platform access subscriptions and
identity verification costs are business overhead. Configure contracted fees
before enabling the programme; zero example values are not advertised prices.

## Configure and validate the programme

1. Create Sudo and Safe Haven business accounts, complete their business
   verification, and obtain separate sandbox credentials first.
2. Apply migrations to a sandbox database using `pnpm prisma:deploy`. The
   migration adds new financial tables and makes stored encrypted card numbers
   optional. It does not reset or convert old balances or delete history.
3. Set the new variables in `.env.example`. For production use
   `https://api.sudo.cards`, `https://api.safehavenmfb.com`, and
   `FINANCE_ENVIRONMENT=production` together. Mixed environments are rejected.
   `PUBLIC_URL` must be the public HTTPS backend URL. Set `SAFE_HAVEN_ISSUER`
   to the Company URL registered for the Safe Haven OAuth application.
4. Configure Sudo gateway AND event callbacks at
   `PUBLIC_URL/api/finance/webhooks/sudo`, with the exact `SUDO_WEBHOOK_TOKEN`
   Authorization header. Use a gateway funding source with
   `jitGateway.authorizeByDefault=false`. Issuance checks the gateway settings.
5. Configure Safe Haven callbacks at
   `PUBLIC_URL/api/finance/webhooks/safe-haven`. If the programme supports a
   custom Authorization header, set `SAFE_HAVEN_WEBHOOK_TOKEN`. Every bank
   event is treated as a hint and verified through the authenticated transfer
   query API before funds are credited or a payout outcome is applied.
6. Start the supervised worker with `node scripts/finance-worker.mjs`, or run
   `node scripts/finance-worker.mjs --once` from a regular scheduler. It POSTs
   both `/api/finance/jobs` and `/api/shopping/jobs` using `Bearer FINANCE_JOB_TOKEN`. Configure
   `FINANCE_API_URL` separately on the worker. Do not expose this token in apps.
7. Validate receiving-account identity/OTP, treasury sweeps, settlement account
   coverage, fees, authorization timeouts, refunds, payout reversal and secure
   display against the actual sandbox programme. Confirm the provider's
   response shapes and callback environment labels. Customer records persist
   only provider references and keyed identity hashes, never raw identifiers.
8. Set `FINANCE_FEES_VERIFIED`, `FINANCE_TREASURY_VERIFIED`,
   `FINANCE_NGN_ENABLED` and `FINANCE_ENABLED` only after validation. Build the
   mobile app normally. Its existing wallet, card, approval and purchase preparation
   screens use the canonical finance operations; no alternate build flag or sample
   finance flow exists.
   Roll out the matching mobile version before enabling live customer access.

Sudo card details use scoped, short-lived card tokens and Secure Proxy inside a
WebView, without PAN/CVV flowing through the backend, ordinary API responses,
analytics or native JavaScript channels. Validate the provider iframe origins
and device rendering with Sudo before production. The view closes on background
or after 90 seconds. No claim of blanket PCI compliance follows from using this
component; the deployed integration still needs the provider's validation.

## Interfaces

All paths below have the global `/api` prefix. Reads and financial commands are
scoped to the authenticated owner. Bank/API keys remain server-side.

- `GET /finance/capabilities`, `/overview`, `/cards`, `/merchants`, `/approvals`
- `POST /finance/identity/cardholder`, `/identity/bank/initiate`,
  `/identity/bank/complete`: transient identity data, followed by provider OTP.
- `GET /finance/banks`; `POST /finance/resolve-account`
- `POST /finance/quote`: command containing kind, currency, decimal-string
  amount and fee, plus its card/rule or recipient details.
- `POST /finance/proof`: `{command, passcode}` → `{proof, expiresAt}`
- `POST /finance/operations`: `{command, proof}` plus `Idempotency-Key` → an
  operation. Kinds: ISSUE, ALLOCATE, RETURN, WITHDRAW, RULES, PAUSE, RESUME,
  CANCEL, RETIRE, MERCHANT_ENROLL, MERCHANT_BIND, THRESHOLDS, APPROVE and DECLINE.
- `GET /finance/operations`, `/operations/:id`, `/operation-key/:key`: retrieve
  the original outcome, including after a lost response.
- `POST /finance/cards/:id/display-session`: owner/passcode verification →
  scoped provider token and provider card ID, never raw credentials.
- `POST /finance/fx/quote` returns unavailable until the FX contract is verified.
- `GET /admin/finance`, `/admin/finance/liquidity`; POST `/admin/finance/reconcile`,
  `/admin/finance/inbox/:id/retry`, `/admin/finance/customers/:id/reconcile`.
  These reconcile provider evidence, not editable account balances.

Each command keeps its original request fingerprint. Reusing a key with a
changed payload fails. Mobile keeps a pending command and its key in encrypted
storage across crashes and lost responses. A pending action must be resolved
before starting a different financial command.

Rule evaluation uses exact provider merchant identifiers and conservative MCC
mappings. Merchant choices come from the reviewed catalog and the user's verified card activity. Choices contain stable IDs, country and descriptors; names never determine authorization. Unknown mappings decline. Usage counts include
pending approved purchases; reversed holds release reserved capacity. Captured
purchases still consume their usage slot and gross budget after a refund. Months
reset at UTC calendar boundaries. A human approval grants one exact matching
merchant/card/currency/amount retry for five minutes; it cannot bypass hard rules,
card/account state or insufficient funds. No human or AI request blocks the
four-second authorization callback.

Sudo's documented canceled status requires `lost` or `stolen`. Normal retirement
instead records a permanent local marker, confirms provider `inactive`, waits for
holds and unresolved captures, and returns the remaining allocation exactly once.
`RETIRED` does not claim provider cancellation; `CLOSED` confirms it. Refunds on
retired cards credit the wallet. Stale resumes and callbacks cannot restore usage.
Self-destruct cards retire at the first positive capture of their final allowed
purchase. Held purchases reserve slots; verification requests do not consume
purchase uses. Time/native expiry is enforced synchronously, with worker cleanup.
Budget exhaustion remains temporary and resets monthly in UTC. Monthly spending
uses booked captures plus all outstanding holds, including holds from older months.

## Card controls v2 rollout

Deploy the additive `20261027120000_card_controls_v2` migration with the matching
backend, mobile and admin releases. Capability `cardControlsVersion: 2` identifies
this API contract. The migration preserves journals/history, backfills captures,
normalizes `APPROVAL_USED`, and makes legacy country-less merchant bindings require
reconfirmation. It never seeds guessed brand IDs or moves money. Keep live access
disabled during a coordinated rollout; old mobile merchant/rule writes fail closed.
Run the existing finance worker continuously to finish retirement and reconciliation.

`GET /finance/merchants?q=&cursor=` now returns `{items,nextCursor}`. Send opaque
choice IDs in `rules.merchantSelections`; catalog choices include their version.
`RULES`, `MERCHANT_ENROLL` and `MERCHANT_BIND` commands require `rulesVersion`.
Unknown merchants use a 10-minute setup enrollment, a declined authenticated Sudo
checkout attempt, then explicit passcode confirmation of a specific candidate.
Inspect candidates at `GET /finance/cards/:id/merchant-enrollment`. Binding only
adds that verified identity, never a display-name match or an automatic approval.
Missing, malformed or conflicting legacy lock records block purchases and reactivation
instead of silently becoming Standard cards. Missing usage/expiry controls require
a replacement card, since their original terminal limits cannot be safely inferred. Rule edits keep the immutable primary
card type and expire pending enrollment. Candidate hashes bind the checkout facts.

Admins review provider authorization references at
`POST /admin/finance/merchant-catalog/review`, inspect drafts via GET
`/admin/finance/merchant-catalog`, and publish/revoke at `/:id/publish|revoke` with
`{version}`. Provider evidence must belong to this programme. Revocation blocks the
identities on existing cards immediately. Publishing updates never expand existing
card allowlists. Generic card-lock/category/threshold writes are read-only;
threshold changes use the passcode-proof `THRESHOLDS` command.

Validate in sandbox: duplicate names/countries, multiple enrollment candidates,
expired/stale proofs, category declines, monthly boundary partial captures, zero
merchant-principal verifications with genuine fees, reversals/refunds after
retirement, uncertain deactivation, and replayed callbacks with two workers.
Database invariants can also be checked against an isolated migrated test database
with `psql "$TEST_DATABASE_URL" -v ON_ERROR_STOP=1 -f test/sql/card-controls-invariants.sql`.
The fixtures roll back. No production migration or live-money action is performed
by these source changes.

## Release boundary and operations

USD currency ledger accounts and UI availability are present, but USD card
issuance and FX are deliberately disabled in code. Setting
`FINANCE_USD_ENABLED=true` does not bypass this. Verified executable NGN→USD and
USD→NGN conversion, USD gateway rules, loading/unloading and refund behavior are
still required before implementing and enabling that programme. The public
USDNGN rate endpoint alone does not establish those contracts. Direct USD
receiving accounts, USD bank payouts, physical cards and ATM access are excluded.

Monitor UNKNOWN/PENDING age, failed sweeps, identity setups left PROCESSING,
REVIEW/RETRY inbox rows, authorization latency, provider settlement liquidity and
ledger projection mismatches. A worker cannot fix a provider contract discrepancy
by manufacturing a balance. Repeated unknown results without a uniquely matched
provider record remain blocked for investigation. No automated destructive
history cleanup exists. Test profiles and live profiles must remain separated.

Run `pnpm check`, Flutter analysis and the relevant Flutter tests, and Admin lint,
typecheck and build before rollout. SQL assertions in
`test/sql/finance-ledger.sql` require an isolated disposable database. They test
balanced commits, immutable history and nonnegative customer balances. Full
Prisma/API concurrency tests still require reachable local Postgres and Redis.

## Existing screen cutover

The mobile app has no finance build flag. Existing wallet, funding, withdrawal,
card creation/detail/rules/history, approvals and notification actions use this
module. Profile identity verification uses Safe Haven onboarding; the separate
identity provider verifier and local KYC submission flow have been removed. Monthly insights
use live NGN activity and exact decimal arithmetic. Billing debits the same ledger.

`GET /account`, `/wallet`, `/cards`, `/transactions` and `/approvals` are read-only
presentation APIs. Direct financial CRUD, raw credentials, old provider funding
and withdrawal aliases, and admin purchase approval writes have been removed.
Historical rows and migrations remain for audit; their old balances never become
live liabilities. Chat proposals prepare a funded virtual card for merchant
checkout; only Sudo events confirm an actual purchase.

Notification approval buttons require the same passcode proof as Approval Center.
Budget-card alerts use settled monthly spending at 50%, 80% and 100%, with the 80%
alert explicitly described as 20% of the monthly budget remaining. Card creation
can issue an unallocated card for its fee; explicit allocation funds later spend.

Release this backend and the matching app together. Old app financial writes now
return 404. Validate the provider programme in sandbox before enabling customer
access; successful local tests do not establish a live provider contract.

A newly issued unallocated card may receive its initial allocation even if top-ups
are disabled. Immutable positive card ledger entries distinguish initial funding
from later top-ups, so returning or spending the allocation cannot reset that rule.

## Multiple NGN card brands

`SUDO_NGN_CARD_PROGRAMMES` is an optional JSON array of approved NGN virtual-card
programmes. Each entry contains `brand`, `issueFee` (a decimal string),
`fundingSourceId` and `settlementId`. Supported brand identifiers are `Verve`,
`AfriGo`, `MasterCard` and `Visa`; availability still depends on Sudo enabling
that brand, currency and gateway arrangement for Bonde. Do not list a programme
until Sudo confirms it. IDs and fees below are illustrative placeholders:

```dotenv
SUDO_NGN_BRAND=Verve
SUDO_NGN_CARD_PROGRAMMES='[{"brand":"Verve","issueFee":"2.50","fundingSourceId":"VERVE_SOURCE_ID","settlementId":"NGN_SETTLEMENT_ID"},{"brand":"MasterCard","issueFee":"5.00","fundingSourceId":"MASTERCARD_SOURCE_ID","settlementId":"NGN_SETTLEMENT_ID"},{"brand":"Visa","issueFee":"5.00","fundingSourceId":"VISA_SOURCE_ID","settlementId":"NGN_SETTLEMENT_ID"}]'
```

Choose `SUDO_NGN_BRAND` from the configured entries as the default for clients
that omit `brand`; otherwise the first entry is the default. Empty programme configuration preserves the existing single
brand, fee and routing settings. Nonempty configuration replaces that fallback;
malformed entries, duplicate brands and missing IDs fail startup validation.

Capabilities and card creation access publish `programmes: [{brand, issueFee}]`
only when NGN finance is available. Provider funding and settlement IDs are not
included in those choice lists. Mobile shows the configured networks, reviews
the selected fee and includes `brand` in the quote, passcode proof and issuance
command. Changing the brand invalidates an existing proof. Removed programmes
and changed fees require a new review. Rules and lifecycle commands cannot
change an issued card's brand.

The operation stores a server-selected programme snapshot so queued issuance
keeps the accepted fee, brand and routing after a configuration change. Gateway
status, callback URL and `authorizeByDefault=false` are still checked before
issuance. Historical queued operations without a snapshot retain their legacy
configuration lookup. Drain those operations before changing legacy routing.
The additive `20261119120000_card_brands` migration adds nullable `cards.brand`;
existing cards retain an unknown network rather than a guessed backfill. Deploy
the migration before the backend. New cards persist the requested brand and
mobile renders it on the card. USD/FX remain gated regardless of brand selection.

## Complete NGN money flow and worker deployment

A verified Safe Haven deposit credits the wallet once and queues a treasury
sweep. The sweep validates both account numbers, bank code, amount and payment
reference; it does not credit the wallet again. Recipient-paid incoming fees
reduce the wallet credit. Provider money with unsupported precision is held for
reconciliation rather than rounded into a guessed credit or debit.

ISSUE charges its reviewed fee and creates an initially unallocated card.
ALLOCATE moves wallet funds to that card's allocation; RETURN moves only the
available allocation back. Authorization reserves card funds (including provider
fees), capture consumes that hold, and refunds/reversals credit the card or the
wallet if the card is retired. A purchase never debits the wallet a second time.
Unknown outcomes keep their reservations until verified. Withdrawal failure
releases the reservation; confirmed completion refunds any unused quoted fee.
A later confirmed payout reversal returns the principal once, retaining any
previously confirmed fee. Both callbacks and lost-response recovery use this
same settlement path and issue terminal withdrawal notifications.

Accepted sweeps and withdrawals save their treasury routing. Cancellation uses
the settlement account saved at card issuance. Changing current programme
configuration cannot redirect an already accepted transfer or card return.
Liquidity inspection lists every distinct current and historical Sudo settlement
account, including shared accounts only once, alongside Safe Haven treasury.
Those views are not additive: linked balances may describe the same assets.
This visibility does not create or replace the provider-approved treasury link.

The worker must run separately from the API. The production Docker image now
includes its script; run a second process from the same image with:

```sh
node scripts/finance-worker.mjs
```

Provide only `FINANCE_API_URL` (the public HTTPS backend origin, without `/api`)
and `FINANCE_JOB_TOKEN` (matching the API deployment). Local Compose provides an
opt-in `finance-worker` profile:

```sh
docker compose --profile finance-worker up -d finance-worker
```

Alternatively, schedule `pnpm finance:once` every minute, or supervise
`pnpm finance:worker`. Provider callbacks must reach the deployed API; setting
credentials alone does not start the worker. Each tick processes verified inbox
events before queued operations, allowing a deposit sweep to start in the same
tick. Deploy a continuously supervised worker or scheduler and monitor failures
and pending operation age before enabling customer access.

`test/money-flow.e2e-spec.ts` uses disposable local Postgres/Redis and fake
provider APIs. It exercises public callback routes, jobs, passcode proofs,
ledger movements and existing wallet/card reads for Verve, Mastercard and Visa.
It covers duplicate deposits/captures/refunds, purchase fees, lost transfer
responses, failed/reversed withdrawals, retired-card hold releases, invalid
sweep destinations and insufficient funds, and asserts balanced journals and
nonnegative customer accounts. These tests do not certify real provider account
configuration. Confirm bank deposits, settlement coverage and each enabled brand
against the actual sandbox, then deploy with separate production credentials.

## Sandbox readiness and recovery checks

Run `pnpm sandbox:preflight` before attempting a real provider payment. It only
uses the explicit sandbox API origins, reads bank/service catalogs, inspects
settlement accounts and the JIT gateway, and checks treasury liquidity. It never
creates a customer, card, deposit or payment. A blocked check exits nonzero and
prints no keys, account numbers, personal details or raw provider responses.
A successful preflight is a prerequisite, not proof of end-to-end settlement.

The supervised `finance:worker` now calls **both** `/api/finance/jobs` and
`/api/shopping/jobs` on every tick. Shopping jobs also renew due Bonde Premium
subscriptions using their existing owner locks and period idempotency keys.
Individual shopping job failures do not prevent the other jobs from running;
any failure still makes the tick fail so supervision can alert. Schedule both
endpoints if using a platform scheduler instead of this worker. Local testing
may use `FINANCE_API_URL=http://127.0.0.1:3001`; remote origins require HTTPS.
Provider callbacks still require a separate public HTTPS `PUBLIC_URL` and
provider dashboard configuration. Setting a loopback worker origin does not
make callbacks reachable or deploy a worker.

For an interrupted mobile command whose key is absent on the server, the app
fences that key through `POST /api/finance/operation-key/:key/abandon` before
starting a different command. The server serializes this against command
execution under the owner's profile lock. An unaccepted key becomes
`SUPERSEDED`; a delayed original request can never debit it. If the command was
already accepted, abandonment returns its existing state without cancelling it.
Unknown network outcomes retain the original saved key. Deploy this backend
endpoint before distributing the updated mobile client.

`pnpm check` now includes full test-source type checking and worker tests.
The full integration suite uses only local test Postgres/Redis and injected
provider fakes; it cannot certify sandbox provider delivery. Its payment flow
covers deposits, sweeps, card issue/allocation, authorization/capture, refunds,
withdrawals/reversals, duplicate deliveries and abandoned-key races. Never
replace provider setup, liquidity, callback evidence or commercial approvals
with the integration fixtures' verification flags.

`GET /api/health` now checks both Postgres and Redis. Readiness remains an
application liveness probe; neither endpoint certifies card/payment providers.


## Current development domain

Bonde uses `https://api.usebonde.com` for the current development deployment.
This public application address does not select production banking: keep
`FINANCE_ENVIRONMENT=sandbox`, `SUDO_BASE_URL=https://api.sandbox.sudo.cards`
and `SAFE_HAVEN_BASE_URL=https://api.sandbox.safehavenmfb.com`.
Set both `PUBLIC_URL` and `FINANCE_API_URL` to `https://api.usebonde.com`.

Provider configuration must use:

- Sudo JIT authorization and card-event callback:
  `https://api.usebonde.com/api/finance/webhooks/sudo`.
- Safe Haven bank-event callback:
  `https://api.usebonde.com/api/finance/webhooks/safe-haven`.

These are the intended callback destinations; their presence here does not
certify that the updated backend is deployed or that provider delivery has been
validated. Sudo's Authorization header must match `SUDO_WEBHOOK_TOKEN` exactly;
it is not the Sudo API key. Confirm the supported custom-header mechanism with
the provider and exchange the callback token through its secure configuration
channel. Safe Haven's optional callback header similarly matches
`SAFE_HAVEN_WEBHOOK_TOKEN`; authenticated transfer lookup remains mandatory.

The worker calls the two protected POST job endpoints on this same origin with
`Authorization: Bearer <FINANCE_JOB_TOKEN>`. Vercel request handlers do not host
an always-running worker. Deploy the worker under a process supervisor or use a
scheduler that supports authenticated POST calls at least once per minute.
Do not treat GitHub Actions' five-minute schedule as a one-minute scheduler.
Keep the web server's `NODE_ENV=production` for hosted security defaults even
while payment providers use sandbox; do not expose development Swagger or debug
logging merely to select test payments. AI replies on that hosted runtime still
require the separate pricing approval described in `docs/ai-shopping.md`.

### Supervised development worker on this workstation

The development worker can run as the user service `bonde-finance-worker.service`.
It reads only `.env.worker` (`FINANCE_API_URL` and `FINANCE_JOB_TOKEN`), which must
remain mode 0600, git-ignored, and excluded from deployment uploads. Provider
keys stay in the API environment. The service uses the current Node 22 binary
and this checkout's worker script; update its paths if either is moved.

Useful commands:

```sh
systemctl --user status bonde-finance-worker.service
journalctl --user -u bonde-finance-worker.service -n 20
systemctl --user stop bonde-finance-worker.service
systemctl --user start bonde-finance-worker.service
```

This is development supervision, not an always-on hosting guarantee. Jobs pause
when this computer is asleep/offline or the user service manager is stopped.
Move the same worker to an always-on host before customer access. No Vercel
plan upgrade or new paid hosting subscription is provisioned by this setup.


Development deployment verified on 24 November 2026:
`https://api.usebonde.com` points to deployment
`dpl_3g4Rs4mGiapsSKSY1wfCvLtezAHQ`. Public database/Redis health passed; both job
routes reject missing tokens with 401 and accept the configured worker token
with 200. Hosted Sudo/Safe Haven settings use sandbox, with NGN activation and
fee/treasury verification disabled until provider readiness is established.
The development worker was enabled as a local user service; its uptime remains
dependent on this workstation. Provider callback delivery and actual provider
card/service transactions remain unvalidated pending provider setup.

### Bank onboarding without an SMS provider

Banking requires an authenticated, email-verified owner and a contact phone in
international format. Separate Bonde SMS verification is optional and does not
block Safe Haven onboarding. The API binds each BVN/NIN challenge to that owner,
identifier and current contact details, validates the OTP through Safe Haven, and
only then requests the reserved subaccount. Raw identifiers and OTPs are not stored.
A completed bank identity does not mark `phoneVerified` true.

The mobile flow verifies the bank account before requesting the Sudo cardholder.
Sudo setup requires a confirmed bank account and the matching provider-verified
identity. If provisioning is uncertain, refresh/reconcile the existing account;
never repeat the creation POST. A bank account remains visible if card setup fails.
`TERMII_API_KEY` is optional; an unconfigured separate SMS flow fails closed.
