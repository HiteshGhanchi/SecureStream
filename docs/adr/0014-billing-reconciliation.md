# ADR 0014: Billing reconciliation

- Status: accepted
- Date: 2026-12-18
- Builds on: ADR 0010 (webhooks are the only source of billing state; a reconciliation job must exist before live payments)

## Context

ADR 0010 made webhooks the only source of billing state. A webhook that never reaches auth, or that
fails in a way that is not retried, leaves local subscription rows and company plans wrong until someone
fixes them by hand. Paddle recommends a reconciliation job for this reason (sources in ADR 0010).

The repair must keep the rules the webhook path already enforces: staleness, the company match, the
audit row, idempotency and the company row lock. A repair that skipped them would be a second, weaker
path into the same tables.

## Options

1. Write the provider's state straight into the local rows. Rejected: it adds a second writer for
   subscription rows that skips the staleness check, the company match and the audit row. It would also
   break the rule that `companies.plan` has a single writer (ADR 0010).
2. Report drift only, and let a person repair each row by hand. Rejected as the only mechanism: it is
   slow, and a person would make the same changes the webhook path makes. Kept for what cannot be
   repaired safely (see Decision).
3. Repair through the webhook path: the provider's current snapshot is applied as a synthetic
   `subscription.updated` event. Chosen. The same checks run, the event is recorded, and the plan keeps
   one writer.

## Decision

The logic is in `auth/app/billing/reconcile.py`. The job is `auth/app/jobs/reconcile_billing.py`.

- **When it runs.** In the prod stack, the `billing-reconcile` service runs
  `--apply --interval 21600`: once at start, then every 6 hours. The dev stack has `make billing-reconcile`
  (needs `make up`): a dry run. `APPLY=1 make billing-reconcile` repairs. The prod stack can be run by hand
  with `docker compose -f docker-compose.prod.yml exec billing-reconcile python -m app.jobs.reconcile_billing`,
  which is a dry run; add `--apply` to repair. A dry run does the same work and then rolls back, so it
  reports exactly what an applied run would change.
- **What it compares.** Subscriptions that are not canceled, and canceled ones changed in the last 35
  days, with the provider's current state. The provider is the configured one: Paddle's API with
  `BILLING_PROVIDER=paddle`, otherwise the simulated provider's stored events. It also looks at checkouts
  that are 10 minutes to 7 days old and whose transaction the provider reports as paid, and repairs the
  case where their `subscription.created` never arrived.
- **How it repairs.** A difference becomes a synthetic `subscription.updated` event with the id
  `rcn_<subscription>_<microsecond timestamp>`. The id is deterministic, so the same snapshot applied
  twice is a duplicate. If every earlier try for that snapshot was recorded but did not apply (for
  example, unmatched because a price was not configured yet), the next try gets `_r<n>`. A failed
  repair is tried again at most every 20 hours. The event goes through `billing_service.apply_webhook`,
  and its stored payload says `"source": "reconcile"`.
- **Plans.** After the repairs, every company's plan is recomputed (`recompute_company_plan`) under the
  company row lock that webhooks take.
- **Unreadable data.** A provider subscription that cannot be read is listed as `unparseable`. The run
  goes on.
- **Report.** One JSON summary line per run (`reconcile finished`), ids only. The fields are `applied`
  (repairs written), `failed` (a repair did not take effect: unmatched, ignored or already recorded),
  `skipped` (the webhook path judged the snapshot stale), `remote_missing` (a local subscription the
  provider does not know), `remote_older` (the provider's state is older than ours), `multiple_live`
  (a company with two live subscriptions), `unparseable`, and `unmatched_webhooks_7d` (real provider
  webhooks from the last 7 days that matched no company; the job's own repair events are not counted).
  Also reported: `plans_changed` and how many subscriptions and checkouts were checked.
- **Exit code.** A one-shot run exits 0 when nothing needs a person, 1 when something does (`failed`,
  `unparseable`, `remote_missing`, `remote_older`, `multiple_live` or unmatched webhooks), and 2 when the
  run itself failed. In the loop, the same condition logs a warning instead.
- **One run at a time.** A Postgres advisory lock. A run that cannot take it is skipped and logged.

## Consequences

- A repair cannot apply a stale snapshot. It is reported as `skipped`, as a webhook would be.
- The simulated provider keeps no state of its own. Its "remote" state is the latest stored event per
  subscription, so in fake mode the job only finds rows that drifted from their last event. It cannot
  find a lost webhook. The integration tests use readers that stand in for the provider to cover that case.
- **Never tested against a real Paddle sandbox.** The Paddle read calls (list subscriptions, get a
  transaction) have unit tests against a mock transport only. The first sandbox run is still to do.
- A run against Paddle makes many calls of up to 4 seconds each, so the prod service has a 60-second
  stop grace period to let a run in progress finish.
- Webhook events stay until a retention job removes them (ADR 0010). The 7-day count of unmatched
  webhooks falls as they age out, so a `look` result from it clears on its own.
- Going live still needs the Paddle steps in `docs/PADDLE_GO_LIVE.md`. This job does not replace them.
