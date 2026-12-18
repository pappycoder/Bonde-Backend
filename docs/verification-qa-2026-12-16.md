# Verification QA fixes — 16 December 2026

This change addresses the reported DOB validation, incomplete BVN, phone verification feedback, sign-up wording and KYC return-flow issues. Both fix branches include the December 14 bank-consent recovery work, which was absent from the current main branches. Existing card balance-limit changes on main are preserved.

| Report | Implemented behavior | Acceptance status |
| --- | --- | --- |
| Confusing DOB format errors | Tapping the DOB field opens a calendar with year selection. The field is read-only and the selected date is serialized to YYYY-MM-DD internally. Today/future dates are excluded. Empty DOB asks the user to choose from the calendar. API format errors use an example rather than regex jargon. | PASS: mobile regression and backend integration gate. |
| Incomplete identity number | BVN field says 11 digits, shows inline digit-count guidance and prevents invalid submission. API validation also explains the required length. | PASS: mobile regression and backend integration gate. |
| Wrong phone success feedback | Saving the profile does not advance to OTP entry. The server must explicitly return status=sent. Send failures stay on the form with a persistent unverified warning and retry instruction; malformed success responses are rejected. The same send-response guard covers resends. | Mobile success, delayed-send, failure/retry and malformed-response regressions passed. |
| Sign-up typo | Footer reads “Already have an account?” | Mobile regression passed. |
| KYC returns to initial page | Prior consent-resume, automatic reconciliation, encrypted owned consent recovery, rejected-initiation retry and uncertain-outcome duplicate protection are included. A rejected request retains the form details in screen memory so reopening it does not require retyping everything. The draft is cleared after accepted setup and is never persisted. | Mobile form/draft/recovery regressions passed. Full provider verification remains blocked below. |

## Actual provider probes

- Flutterwave OTP sandbox operator test: HTTP 400, `MERCHANT_NGN_FUNDING_REQUIRED`, creation stage. It used test credentials and `send=false`. No SMS was requested, no Bonde profile was changed and no actual handset delivery or phone ownership was proven. This explains an active provider-side prerequisite; the app must continue reporting send failure honestly. No funds were added during this task.
- Flutterwave BVN initiation using the documented new-consent fixture: HTTP 400, with the known “unable to fetch bvn consent detail” response. No reference or hosted consent URL was returned. Full self-service verification remains unproven until Flutterwave resolves merchant BVN consent access/fixture availability. The code does not bypass BVN consent or grant verification from a browser redirect.

The user-provided Monosnap links could not be retrieved through the web reader. Tests were based on the detailed reproduction reports and the current source. No manual viewing of those recordings is claimed.

## Regression validation

- Mobile auth, finance and wallet regression run: 152 passed, two pre-existing skips. The final phone-specific suite passed nine tests, analysis is clean, and the normal Android build passed with its native API destination verified as api.usebonde.com.
- Backend unit tests: 1008 passed on the initial full gate. Its integration stage initially could not connect to local Docker Postgres; it did not use the hosted database. Docker Desktop was started; the original local database contains old pending provider fixtures that prevent historical migrations. Prisma refused resetting it without fresh deletion consent. It was preserved, and the final gate runs using the supported TEST_DATABASE_URL override against a new empty Docker database, bonde_verification_qa_20261216. No reset or deletion was performed.

No password, passcode, real BVN, provider OTP, secret key or consent session is included in this report.

## Final release checks

- Full backend `pnpm check` passed: 1008 unit tests and 349 integration tests, plus formatting, lint, types, worker/env tests, migration consistency and build. Two pre-existing unrelated lint warnings remain.
- Mobile auth/finance/wallet suite: 152 passed, two pre-existing skips. Final phone-screen suite: nine passed. Analysis is clean and the normal Android development build passed.
- Native APK backend destination: `https://api.usebonde.com/api`.
- Hosted migration history was checked read-only and has no pending migrations. These fixes add no schema migration.
- To reproduce the backend gate without resetting the old local database: `TEST_DATABASE_URL=postgresql://bonde:bonde@127.0.0.1:5433/bonde_verification_qa_20261216 pnpm check`. This is the new local Docker database used for the successful run.
- Provider blockers remain explicit: OTP merchant NGN funding and BVN consent initiation. No full handset-delivery or new-user provider-verification success is claimed.
