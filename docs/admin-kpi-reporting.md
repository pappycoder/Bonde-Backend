# Admin KPI reporting

The admin overview and analytics use `GET /api/admin/kpis`. The existing `/api/admin/stats` contract and `/ai-usage` page remain available. All KPI endpoints require ADMIN or SUPER_ADMIN through the application's existing authentication and role guards.

## Enable and deploy

1. Apply the additive `20261212150000_admin_kpi_reporting` migration with the normal reviewed deployment process (`pnpm prisma:deploy` with the intended DIRECT_URL).
2. Generate the Prisma client and deploy the backend before the updated admin frontend. Existing clients continue to use the previous stats API.
3. Both new section flags default to **false**:
   - `BONDE_KPI_SHOW_AI_USAGE=true` shows the new AI task, consumed-credit and verified-cost cards.
   - `BONDE_KPI_SHOW_FINANCIAL_EFFICIENCY=true` shows the new average-cost card.
4. Restart/redeploy the backend after changing flags. The frontend reads visibility from each report; no public build flag is required. Visibility applies to overview, analytics and report exports. Backend calculation, collection and existing AI monitoring continue regardless of visibility.

No production deployment is performed by this change. The flags control presentation, not authorization: authenticated administrators can still inspect KPI API data.

## Dates and definitions

Use `preset=today|7d|30d|month|custom`; custom ranges require `from=YYYY-MM-DD&to=YYYY-MM-DD`. Custom `to` is an inclusive Lagos calendar date; the API returns UTC instants with an exclusive end. Current days stop at the request time. Future days, invalid dates, reversed ranges and ranges longer than 366 days are rejected.

- Total users: verified registrations existing at the range end, excluding deleted and internal/test profiles. New users use their original registration creation date and the same eligibility rule.
- Active users: distinct owners of submitted durable AI turns, completed purchases, or successful user card commands. Account status/login alone is insufficient; sweeps and money withdrawals do not count as card management.
- Premium/MRR: paid SUCCESS PREMIUM billing orders covering the snapshot instant. Deduplicate overlapping orders per user using the latest paid period. Annual recorded prices divide by twelve; credit packs and manual entitlements do not count. Cancel-at-period-end retains paid coverage until expiry.
- Conversion: registered Free users at opening who purchase Premium during the period / opening eligible Free users. Later registrations/verifications are not added to the denominator.
- Churn: opening paid subscribers whose continuous paid coverage ends in the period / opening paid subscribers. Seamless renewal is retained; a gap followed by reactivation still counts as churn. Zero denominators are unavailable.
- AI tasks: one durable turn per submitted request, including retries under that identity. Provider requests are not tasks. Credits: immutable CONSUME units less explicit REFUND units; reservations/releases are excluded.
- Transactions: customer purchases only (PAYMENT/live), excluding BONDE subscription/credit sales, deposits, withdrawals and internal transfers. Status outcomes remain separate. Completion/status transition time controls period inclusion. Verified authorization refunds reduce purchase value proportionally across captures; fully reversed purchases are excluded. Foreign purchases require an imported FX rate on their completion's Lagos date.
- AI cost: verified imported model/tool charges, never the existing USD pricing estimates. Unattributed or incompletely covered costs are unavailable.
- Efficiency: attributable costs divided by meaningful active users for the same range. AI-only imports produce “Average AI Cost per Active User”; adding operating coverage switches to “Average Cost per Active User”. Missing coverage or zero active users produces unavailable.

The report includes `range`, `generatedAt`, `coverage`, `visibility`, `metrics`, `series` and `definitions`. Metrics contain `label`, `value`, `unit`, `availability` and `reason`. Monetary values are decimal strings. Charts are omitted when transaction value is unavailable. Browser reports refresh every minute while visible and when returning to the page; refresh errors preserve a visibly stale report and disable export.

## History and exclusions

PII-free source projections are captured transactionally by database triggers, covering profiles, accounts, billing orders, AI turns, credit entries, finance operations, service orders, transaction outcomes and authorization refunds. Profile cancellation and entitlement changes are retained. History survives source deletion and cannot be updated/deleted through normal SQL writes. New tables have RLS enabled and are not exposed through the generic CRUD registry.

The migration records the start of reliable coverage. Baselines reuse known creation/payment/expiry facts; they do not invent old completion dates or activity events. Period activity/transaction/cohort metrics before that boundary are unavailable. Pre-coverage stock snapshots are also unavailable. Do not backdate coverage in a real environment; the browser fixture does so only because its entire isolated dataset is known.

`PATCH /api/admin/kpis/users/:uuid/exclusion` accepts `{ "isTestAccount": true }`. This audited exclusion applies across the user's source facts and attributed costs, including historical reports. Restore with false. This field cannot be changed through ordinary self-service profile updates.

## Verified FX and cost imports

Send JSON with an admin bearer token. Amounts/rates are decimal strings. Imports are immutable and audit-logged; repeated identical import identities are idempotent, while conflicting identities or reused line/usage references return 409. Import only reconciled records; these endpoints never call paid providers.

First `POST /api/admin/kpis/fx-imports`:

```json
{
  "currency": "USD",
  "date": "2026-12-10",
  "ngnPerUnit": "1500.00",
  "sourceReference": "finance-statement/fx/2026-12-10/USD"
}
```

The returned `id` identifies the verified rate. There is one immutable rate per currency/Lagos date. NGN charges use rate one without an FX record.

Then `POST /api/admin/kpis/cost-imports`:

```json
{
  "sourceReference": "provider-invoice/2026-12-10",
  "category": "AI",
  "coverageFrom": "2026-12-09T23:00:00.000Z",
  "coverageTo": "2026-12-10T23:00:00.000Z",
  "complete": true,
  "rows": [
    {
      "sourceReference": "provider-invoice/2026-12-10/line-1",
      "userId": "11111111-1111-4111-8111-111111111111",
      "amount": "10.00",
      "currency": "USD",
      "fxRateId": "REPLACE_WITH_RETURNED_FX_UUID",
      "occurredAt": "2026-12-10T12:00:00.000Z"
    }
  ]
}
```

`category` is AI (models and tools) or OPERATING (other direct servicing costs). Each interval must be completed, positive, and contain its rows' usage dates. Maximum 1,000 rows/import. Optional taskId/usageEventId must exist and match ownership; linking both requires a captured exact task identity. New OpenAI/Brave usage now records that identity. Attribution is accepted only from the trusted admin import; records with no attribution remain explicit gaps.

A complete import attests **all relevant providers/costs in its category for the entire interval**, including zero-cost intervals (empty rows). Partial imports may be followed by a complete coverage attestation with only additional, previously unimported rows. Finalized intervals cannot overlap later imports; split subsequent uploads into disjoint intervals. Contiguous complete intervals combine for reporting. Original currency, rate reference, converted amount, source references and actor are preserved. Current-day reports remain incomplete beyond the most recent verified cutoff; use completed historical days for reconciled reports.

## Verification

- Backend: `pnpm check` (format, lint, types, script tests, unit tests, local DB integration tests, migration drift, build).
- Admin: `pnpm lint`, `pnpm test:auth`, `pnpm test:kpis`, `pnpm build`.
- Use a dedicated local TEST_DATABASE_URL. Integration fixtures never use hosted payment/model providers. KPI tests cover known totals, temporal boundaries, cohorts, retries, refunds, exclusion, imports, authorization, immutability and actual-cost/efficiency calculations.
- `scripts/kpi-browser-preview.mjs` is a local-only acceptance harness, requires an already migrated database named `bonde_kpi_browser` on 127.0.0.1, and uses a temporary mocked auth-provider boundary. It creates an internal admin and known customer fixtures. Its session is written with mode 0600 under /tmp. On SIGTERM/SIGINT it revokes the session and marks the admin deleted. It is never loaded by the application.
- Provider invoices/FX source authenticity and production historical completeness require business reconciliation; local fixtures prove software behavior, not actual vendor charges.

### Local browser harness

After building the backend and migrating the dedicated `bonde_kpi_browser` local database:

```sh
# Backend terminal
TEST_DATABASE_URL=postgresql://bonde:bonde@127.0.0.1:5433/bonde_kpi_browser node scripts/kpi-browser-preview.mjs
# Admin terminal
API_URL=http://127.0.0.1:4311 pnpm dev --webpack --hostname 127.0.0.1 --port 4312
# Admin test terminal (requires a locally available Playwright installation/browser)
pnpm test:kpis:browser
```

Use `PLAYWRIGHT_MODULE` to point at an existing Playwright package and `CHROME_EXECUTABLE_PATH` for an installed Chrome, if needed. The suite checks actual fixture totals, Excel export values/exclusions, all visibility combinations, date filters, automatic polling, focus refresh, stale-report recovery, mobile layout, and the existing AI Usage route. It leaves both flags false. The harness also binds a token-protected local flag-control server on 4313; this is exclusively test infrastructure. Stop the backend harness with SIGINT/SIGTERM to revoke its admin session.

## Acceptance results — 12 December 2026

- Full backend `pnpm check` passed against the dedicated local acceptance database: 989 unit tests and 323 integration tests, plus formatting, lint, types, script checks, migration drift and build.
- Subsequent deleted-account and zero-denominator cases passed: 16 KPI calculation tests and 8 KPI integration tests. Final backend type/lint/build checks passed (existing unrelated lint warnings remain).
- Admin lint, TypeScript, auth/KPI export tests and production build with `next build --webpack` passed. Default Turbopack build could not bind its worker port in the execution environment; webpack verified the same application successfully.
- Browser acceptance passed known totals (1 customer, 1 active customer, 1 paid subscriber, NGN 6,000 MRR, 10 successful purchases, 3 failed purchases, NGN 200,000 purchase value), four visibility combinations, actual Excel export, date filters, polling/focus refresh, stale-report protection, mobile layout and the existing AI Usage page, without browser errors.
- Both feature flags were restored to false after testing. Both temporary admin sessions were verified revoked; both test admins were marked deleted. No production account, data or deployment was changed.
- Vendor invoice authenticity and historical data not captured before instrumentation remain external reconciliation requirements, not inferred values.

## User plan display and finance routing follow-up

`GET /api/admin/users` and `/api/admin/users/:id` now include `plan` (`FREE` or `PREMIUM`) and nullable `planExpiresAt`. These describe current product entitlement, applying the same expiry rule as card access. Cancellation at period end retains Premium until the expiry instant; expired Premium becomes Free. Manual entitlements are displayed as Premium here, while the dashboard paid-subscriber/MRR definitions continue to require paid coverage. The user table, detail view and user exports expose the plan; details show the expiry date when present.

FinanceModule is registered before the generic admin CRUD module. This prevents `/api/admin/finance` and `/api/admin/finance/merchant-catalog` from being interpreted as generic resources/UUIDs. Authentication, role checks and payment configuration remain enforced. Regression tests exercise finance reads with payments disabled, unauthorized requests, generic CRUD compatibility and user plan expiry.

The user reviewed the temporarily enabled AI Usage/Financial Efficiency sections on 12 December 2026 and requested they be hidden again. Both flags were set false in the running local preview and absence of both sections was verified in the browser. Free and Premium user details and the repaired Financial Operations page were also inspected in the browser.

Follow-up verification passed: full backend `pnpm check` (995 unit tests, 328 integration tests, no migration drift, successful build), admin lint/types/auth/KPI tests and webpack production build. The local preview remains available for the user's requested review; its internal test sign-in is reused across local API restarts. Both new KPI presentation flags are currently false.
