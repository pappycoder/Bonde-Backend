# Flutterwave bank verification acceptance report — 14 December 2026

The self-service bank setup flow is distinct from the earlier operator-created sandbox DVA fixture. The existing QA user's verified deposit account remains intact. A successful DVA fixture does not prove that a new user can complete Flutterwave's hosted BVN consent flow.

## Findings and fixes

- The mobile identity sheet closed on submission, but returning from the external consent browser did not reconcile verification automatically. The app now checks on return and when reopening pending setup, including a return that happens while the browser launcher is finishing.
- A definite Flutterwave initiation rejection previously left `bankStatus=PROCESSING`, disabling the setup button indefinitely. A definite rejected initiation now returns the same attempt to `PENDING` and shows an actionable error. Network timeouts and unknown/accepted outcomes are not safe to repeat and remain protected for reconciliation/review.
- Pending requests now retain the validated consent destination encrypted at rest. An authenticated, owner-scoped, no-store endpoint restores it for the Continue Flutterwave consent action. The link is removed when verification finishes. Provider links are single-use: restoring the saved destination does not generate a fresh consent session or guarantee an already-used link remains valid.
- REVIEW requests cannot be resubmitted from the mobile setup button. Refresh/support is required before another account-creation attempt.
- A dedicated bank-verification browser return page replaces the payment-checkout wording. The public return page does not verify anyone; verification still requires authenticated reconciliation, matching provider reference, completed consent and matching BVN/name/date-of-birth digests before permanent DVA provisioning.

## Actual Flutterwave sandbox probes

Both official scenarios were submitted directly to Flutterwave v3 using the merchant's test key. No Bonde profile was changed, no new hosted user was created and no money moved.

| Scenario | Official fixture | Observed outcome |
| --- | --- | --- |
| New consent | Nibby Certifier, BVN `22222223883` | HTTP 400: `currently unable to fetch bvn consent detail`; no reference or consent URL |
| Existing consent | Nibby Certifier, BVN `22123456789` | Same HTTP 400; no reference or consent URL |

The provider response does not identify whether merchant approval, fixture availability or another provider configuration issue is responsible. It is not evidence that using a real BVN in sandbox will work. Flutterwave support must confirm BVN consent access and the working fixtures for this merchant. No verification bypass was added.

Flutterwave's documentation requires requesting BVN feature approval. For sandbox hosted consent, choose **email**, then use the documented mock OTP `111111`; SMS consent testing is unavailable. The public fixture table does not provide a reliable date of birth. Obtain the corresponding verified fixture details from Flutterwave rather than guessing or weakening the app's identity checks.

Sources: [KYC and consent requirements](https://developer.flutterwave.com/docs/kyc), [official sandbox BVN fixtures](https://developer.flutterwave.com/docs/testing).

## Test status

| Test | Status | Scope |
| --- | --- | --- |
| Fill all mobile identity fields, consent and submit | PASS | Widget test with isolated repository |
| Open Flutterwave consent and reconcile on app resume | PASS | Widget test; includes fast browser return |
| Reopen pending setup and restore consent without another initiation | PASS | Widget test |
| Rejection visible after sheet closes; safe resubmission possible | PASS | Mobile widget and local database integration |
| Unknown outcome blocks duplicate initiation | PASS | Mobile widget and local database integration |
| Authentication, owner isolation, encrypted link storage and cleanup | PASS | Local Docker database integration |
| Reject unrelated/insecure consent destinations | PASS | Mobile and local database integration |
| Concurrent setup requests create only one provider initiation | PASS | Local Docker database integration |
| Public return page cannot grant verification | PASS | Local database integration |
| Real Flutterwave consent initiation, both official fixtures | BLOCKED | Actual test-key API returned HTTP 400 |
| New-user mobile consent through verified DVA creation against Flutterwave | UNPROVEN | Requires a working provider consent session and matching fixture identity; the existing QA account is already verified |

Read-only hosted audit: one Flutterwave customer READY and one PENDING; zero PROCESSING requests without a provider reference. No existing account was reset or marked verified by these changes.

Reproduce local coverage with `pnpm test:e2e test/flutterwave.e2e-spec.ts` in Bonde-Backend, and `flutter test test/features/finance test/features/wallet` in Bonde-Mobile. All database integration tests use Docker PostgreSQL on port 5433 with fake payment providers; they must never target the hosted database.

Release checks: backend `pnpm check` passed (995 unit tests, 335 integration tests, migration check and build). The final targeted bank suite passed 36 tests after adding the public return, owner-isolation and concurrency scenarios. Final backend typecheck/format/lint passed; lint reports two existing warnings in unrelated files. Mobile analysis is clean, all 67 finance/wallet regression tests pass, and the normal development APK builds with native API_URL verified as `https://api.usebonde.com/api`. No successful new-user provider consent is claimed.
