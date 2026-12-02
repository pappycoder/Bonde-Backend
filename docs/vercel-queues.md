# Event-driven jobs on Vercel

`BONDE_JOB_MODE=queue` replaces process timers and the continuously polling
`scripts/finance-worker.mjs` runner with Vercel Queues push delivery. It requires
the `api/jobs.mjs` private consumer in `vercel.json`. Do not stop the old runner
until the consumer has been deployed, existing work has been seeded, and delivery
has been verified in that environment.

## Processing and recovery

Authenticated mutations publish a coalesced recovery message before their handler
runs. If publishing fails, the mutation is not accepted. Supported provider-event
callbacks persist their inbox reference first, then require recovery publication
before acknowledging the delivery. Card gateway
authorization and balance checks do not wait for a queue publish.

The initiating financial request and verified provider event still attempt their
normal work immediately. A delayed queue delivery handles interruptions and
uncertain outcomes using the existing database journals, operation claims, provider
references, and idempotency keys. Unknown outcomes are queried; money-moving POSTs
are not blindly repeated. Pending work backs off from one minute to one hour.

There are separate dispatch paths for finance, chat recovery, service purchases,
reminders, billing renewals, and AI alert delivery. After each delivery, the
dispatcher schedules only an existing pending task or the earliest future deadline.
Empty workloads stop. Provider outages can still cause retries and consume compute;
monitor pending operation age and investigate unresolved provider outcomes.

Reminders, renewal dates, and card expiry can exceed Vercel's seven-day message
retention. Six-day bridge messages preserve the original deadline without booting
Nest or opening database connections until that deadline is due. Publishers and
consumers use `BONDE_QUEUE_REGION` (default `iad1`). Both must use the same region.

Queue delivery is at least once. Existing transaction/lease/idempotency checks
remain necessary. Queue mode disables every in-process polling timer, including
the legacy `BONDE_ENABLE_BACKGROUND_JOBS=true` override.

Messages use Vercel's default deployment pinning. A Redis marker isolates the
active production release and each Preview branch. Full seeding first publishes
durable rescue messages, then activates the new release and publishes immediate
wakes. Superseded deliveries stop without loading Nest or rescheduling themselves;
stale deployment URLs refuse new mutations. Reseed all kinds on every release and
after restoring a lost Redis marker. `kinds` selects a smoke test only and does not
perform a release handover. The deployment workflow performs full seeding.

## Rollout per environment

1. Deploy the backend with the private queue consumer and matching configuration.
2. Set `BONDE_JOB_MODE=queue` and `BONDE_QUEUE_REGION=iad1` for that environment
   and redeploy. Vercel supplies queue authentication through its deployment OIDC
   credentials; no provider keys or job bearer token enter queue messages.
3. POST `/api/jobs/seed` on every release with `Authorization: Bearer FINANCE_JOB_TOKEN`.
   It schedules the six dispatch paths to discover existing work and future dates.
   The endpoint rejects missing/incorrect credentials and disabled queue mode.
4. Verify successful `bonde-jobs` consumer deliveries and a future reminder in
   Preview. Verify that an idle dispatcher produces no new queue messages.
5. Stop the external polling process/scheduler in that environment. Otherwise it
   will keep invoking `/finance/jobs` and `/shopping/jobs` despite queue mode.
   Vercel returns 410 for those legacy POSTs before loading Nest or the database.
6. Repeat in Production after Preview verification. Keep the root URL out of
   uptime/cron polling; it is a static cached status page.

For local queue delivery, run `pnpm build` first, then use `vercel dev` with OIDC credentials from
`vercel env pull`; normal `pnpm start:dev` retains polling unless queue mode is
explicitly enabled. Do not point a local test at Production queues.

## Rollback

Set `BONDE_JOB_MODE=polling`, redeploy, and restart the supervised external runner.
Pending queue deliveries reject while queue mode is disabled; database state is
retained for recovery. Do not remove the consumer while accepted messages still
need processing. Review delayed deadlines and reseed before switching back to
queue mode.

Vercel Queues still charges function compute for actual deliveries. This migration
removes constant empty polling; it does not make real processing free or eliminate
provider reconciliation after an uncertain response.
