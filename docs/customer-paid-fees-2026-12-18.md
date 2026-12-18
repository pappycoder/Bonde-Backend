# Customer-paid fees and NGN Verve policy — 18 December 2026

## Approved product decisions

New issuance is NGN Verve only. Every new card costs **₦1,000 total**, including issuer costs and associated taxes. Bonde pays Sudo from this price; it must not add issuer costs again. Bonde retains the residual margin and bears a shortfall if issuer costs exceed the fixed price. Existing issued cards and historical receipts remain readable; they are not relabelled or destroyed.

The legacy issuance fee and deposit fee bearer environment settings no longer control these product decisions. Their values in the private deployment manifest are aligned for compatibility with older releases. No secret is added to Git.

## Dedicated-account deposits

The amount entered in the app is the desired **net wallet credit**. Bonde adds 2% of that value. Flutterwave's published local collection price is 2%, with 7.5% VAT on its fee. The customer pays both. Use the gross-up denominator `1 - 0.02 × 1.075 = 0.9785`, with decimal/kobo rounding, rather than simply adding 4.15%. The Bonde fee rounds up to the nearest kobo so the requested net credit is preserved; provider fee and VAT round half-up to kobo.

| Item | Example |
| --- | ---: |
| Requested wallet credit | ₦10,000.00 |
| Bonde deposit fee, 2% of credit | ₦200.00 |
| Flutterwave fee, 2% of gross | ₦208.48 |
| VAT, 7.5% of Flutterwave fee | ₦15.64 |
| **Total to send** | **₦10,424.12** |

`GET /api/wallet/deposit-quote?amount=10000` returns the server calculation. Mobile shows this breakdown, the total to copy, and the user's permanent dedicated bank account. This is a transfer to the DVA, not a hosted checkout. No money is credited by tapping Done.

On a verified incoming bank transfer, independently verify the provider transaction ID, stable wallet reference, owner email, NGN currency and successful status. Require `amount_settled`. Apply the fee policy to the **actual received amount**, including partial, excess and unsolicited transfers; never credit the requested quote blindly. Example: sending only ₦10,000 under the stated tariff credits ₦9,593.13 after ₦215 provider fees/VAT and ₦191.87 Bonde fee. Old already-credited transfers are not repriced on callback replay.

The ledger credits the net wallet amount, records Bonde's deposit revenue, and records actual provider settlement in clearing. Quoted provider charges not yet reflected in settlement are held as a **liability**, not Bonde revenue. Later independently verified deductions settle that liability without another wallet debit. A deterministic journal and owner lock prevent duplicate financial effects. Fees exceeding the reserve enter review; there is no surprise retrospective user debit. Unchanged discrepancies after 24 hours require merchant-tariff review, rather than automatically releasing reserves as revenue.

## Other payment charges

New hosted AI-credit and Premium bank-transfer purchases gross up the product price for Flutterwave fees and VAT, without adding the Bonde deposit fee. The catalog and immutable order snapshot expose product price, provider fee, VAT and total. Mobile displays them before passcode confirmation and submits explicit acceptance of the gross total. The server refuses confirmation from clients that have not accepted that total.

Before creating a new payment page, query Flutterwave's transaction-fee endpoint. Refuse a charge amount above the approved total or a provider fee above the reserved estimate, preventing an extra surcharge caused by merchant fee settings. Verify the paid amount and settled net before granting credits or Premium. Saved legacy checkouts retain their original agreed price. Their actual provider cost is recorded rather than silently raising an existing customer's price. Recurring wallet subscription prices remain the product tariff; a wallet purchase does not trigger a second collection fee.

New hosted fee reserves use the same independently verified recovery process as deposits, with separate clearing/liability accounts. Fulfillment, wallet balances and already-issued allowances are unchanged by later fee settlement.

Card spending, card allocation/return and withdrawals continue to use their existing disclosed operation quotes and fee/VAT ledger rules. Bills use their provider quote and customer-paid fee. No real funded bill-payment test is added by this release. The fixed ₦1,000 card-creation total is the user's explicit inclusive-price exception.

## Provider tariff and sandbox limitation

Read-only verification of existing Bonde sandbox receipts on this date reported a **1.4%** provider fee, whereas Flutterwave's current public Nigerian pricing states **2% plus VAT on fees**. The fee endpoint also returned 1.4% for this sandbox merchant. The public page breaks its 2% total into a 1.4% transaction fee and 0.6% platform fee; this may explain the unreflected amount, but does not prove when or how this merchant's platform fee/VAT is collected. Consequently the sandbox cannot prove the live merchant's contracted tariff. The implementation reserves the published estimate and surfaces the difference for reconciliation. Do not report the reserve as earned income or call this real-money fee acceptance. Confirm the live merchant's collection method, tariff, VAT timing, caps/additional fees and dashboard fee-bearer settings before live-money release.

Sources: [Flutterwave Nigeria pricing](https://flutterwave.com/ng/pricing), [VAT](https://flutterwave.com/ng/support/pricing/value-added-tax-vat-for-flutterwave-merchants), [transaction verification](https://developer.flutterwave.com/docs/transaction-verification), [fee query](https://developer.flutterwave.com/api/transactions/get-transaction-fee).

## Verification record

Automated evidence is recorded below. Tests use isolated local fixtures and fake provider boundaries. They do not prove carrier delivery, BVN enablement, bill delivery, live settlement timing or real-world fees. Prior test-register outcomes remain historical evidence, not a reason to reclassify blocked provider tests as passed.

| Check | Outcome |
| --- | --- |
| Decimal gross-up, rounding and actual-transfer allocation | Passed |
| Duplicate deposits and later fee/VAT reconciliation | Passed, isolated local financial integration tests |
| Verve-only ₦1,000 issuance and duplicate issuance safety | Passed; creation receipt assertion included |
| Hosted price disclosure and surcharge preflight | Passed |
| Hosted settled-net check and later fee-reserve recovery | Passed |
| Explicit gross-total acceptance | Passed; missing total is rejected before provider POST |
| Backend unit tests | 1,045 passed |
| Integration coverage | All 361 cases covered successfully across full run and corrected-fixture rerun |
| Environment and worker transport scripts | 47 and 3 passed |
| Backend formatting, lint, typecheck, migration drift and build | Passed (two existing lint warnings) |
| Mobile wallet/card/receipt/profile tests | 323 passed |
| Mobile static analysis and Android build | Passed; packaged API URL verified |
| Manual new-fee mobile acceptance | Not run: no emulator connected |
| Real-money tariff/settlement acceptance | Not run: sandbox-only authorization; merchant tariff confirmation required |

Mobile review: [draft PR 14](https://github.com/pappycoder/Bonde-Mobile/pull/14), commit `600f363`. Both repositories use the separate `feat/verve-deposit-fees` branch. The pre-existing generated Android problems report is excluded from the mobile commit. The private environment manifest and Vercel preview/production compatibility values are aligned to `1000.00` and `customer`; credentials were not changed.

Gate evidence: `pnpm check` executed the complete suite and initially reported 347 integration passes plus 14 fixture failures (missing passcode and old deposit receipts without settlement evidence). After correcting only those fixtures, the affected cases and notification fixtures passed in a focused serial rerun. Format/lint/typecheck, migration drift and build checks passed separately on the final files. No failing case remains; the original gate exit code is retained in the private run log rather than relabelled as a successful single run.
