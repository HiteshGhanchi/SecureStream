# ADR 0010: Billing entitlements, usage metering and Paddle webhooks

- Status: accepted
- Date: 2026-12-03
- Amends: ADR 0006 (replaces "entitlements from an internal auth endpoint, cached 60 s")

## Context

F10 adds paid plans (Free, Pro, Business). Each plan sets limits: storage, transcoding minutes
per month, seats, active share links, maximum upload size and leak tracing. ADR 0006 placed
billing in `auth`, put Paddle behind a provider interface, and said media-service would read
entitlements from an internal auth endpoint cached for 60 seconds.

Building it showed three things:

- Every enforcement point (starting an upload, creating a share link) is a user request, and it
  already carries a signed access token. That token already carries `plan`, and ADR 0007 accepts
  up to one token lifetime of delay for plan changes.
- An internal endpoint needs a new shared secret, a gateway rule that blocks `/auth/internal/*`,
  a cache, and a decision about what happens when auth is down.
- Local development and CI must run without a Paddle account, and no money may move this round.

Constraints from ADR 0002 and the engineering rules in the roadmap: no new service, schema
changes only through migrations, a `company_id` on every tenant row, and typed configuration
checked at start-up.

## Options

How media-service learns a company's limits:

1. An internal auth endpoint with a shared bearer secret, cached for 60 seconds. Changes reach
   other sessions within 60 seconds. It needs a secret in both services, a gateway block, a
   client, a cache and tests. Uploads depend on auth being up, or on stale-cache rules.
2. An `ent` claim in the access token. No secret and no extra call. Changes reach a session at
   its next refresh, so within one access-token lifetime (10 minutes).
3. A plan-to-limits table copied into media-service configuration. No delay, but the limits are
   stored twice and drift apart, which breaks "plans are data".

How auth talks to Paddle:

1. The official `paddle-python-sdk`. It is synchronous (it uses `requests`), so inside async
   FastAPI it would block the event loop or need a thread pool, and it adds two dependencies.
2. Direct REST calls with `httpx`, which auth already uses. About eight endpoints are needed, and
   signature checking is a few lines of the standard library.

Where the checkout is created:

1. The browser chooses the price and opens the checkout. The company then cannot be bound to the
   purchase without trusting the browser, and the webhook has no reliable way to tell which company paid.
2. Auth creates a Paddle transaction for the company and the app opens it by its id with Paddle.js.
   Paddle copies the `custom_data` from the transaction to the subscription it creates.

Whether to trust API responses for state:

1. Apply the result of each API call straight away. This gives the wrong state when webhooks
   arrive late, twice, or out of order.
2. Treat webhooks as the only source of truth. Changes and cancellations requested through the
   API return `pending`, and local state changes only when the webhook arrives.

## Decision

- **Plans are rows in `plans` (auth).** `companies.plan` is the effective plan. Only
  `billing_service.recompute_company_plan` writes it, after an applied webhook.
- **Option 2: the `ent` claim.** Access tokens carry the plan's limits as
  `{v, storage_bytes, transcode_minutes, active_links, max_upload_bytes, leak_tracing}`, with
  `null` meaning unlimited. Auth reads the plan and limits again at every refresh, so the buyer's
  app sees a change at its next refresh (the app refreshes right after checkout), and other
  sessions within 10 minutes. This is the same delay ADR 0007 accepts for rate limits.
  - *Amended in F12:* the claim is required. Auth issues it with every access token (the Free
    plan's limits if a plan row is ever missing), and media-service refuses a token without a valid
    `ent` (401 `invalid_token`). The F10 fallback to global limits for older tokens is gone.
- **Seats are enforced in auth**, not in the token (see below).
- **media-service meters what it owns:**
  - storage is the sum of uploaded source file sizes. Renditions are not counted. An unfinished
    upload reserves its declared size for a day (never less than its upload URL's lifetime plus 5 minutes);
  - transcode seconds are kept per UTC calendar month in `usage_months`, and added once per
    `video.ready`. Deleting a video does not give seconds back;
  - active links are counted live: not revoked, not expired, view limit not reached.
- **Checks run under a per-company advisory lock** (`pg_advisory_xact_lock`), so concurrent
  requests cannot together exceed a limit.
- **The minutes limit is soft.** Duration is known only after transcoding, and the processor
  does not touch a database (ADR 0004). New uploads are refused once the month's minutes are used
  up. Uploads already started still finish.
- **After a downgrade nothing is removed.** New uploads, new share links and new seats are refused.
  Existing videos, links and playback keep working.
- **Paddle through REST with `httpx`, sandbox only.** `paddle_environment` accepts only `sandbox`,
  and the API key must start with `pdl_sdbx_apikey_`. Checkout: auth creates a transaction with
  `custom_data` `{ss_company_id, ss_checkout_id}`, and the app opens Paddle.js's overlay with its
  id. Plan changes are prorated immediately, because Paddle has no scheduled item change.
  Cancellation happens at the end of the period, and "keep" removes that scheduled cancellation.
- **Webhooks are the only source of truth.**
  - The `Paddle-Signature` header is checked (HMAC-SHA256 of `ts:rawbody`, with the standard
    library), with a 60-second tolerance that is configurable. The body is capped at 256 KB. A bad
    signature gets 400 and nothing is stored.
  - Each event is stored by `event_id` in the same transaction as its effect, so a redelivered
    event changes nothing. Two identical deliveries at the same moment apply once.
  - A subscription snapshot older than the last one applied is ignored (`stale`).
  - A subscription is tied to a company only through a checkout that auth opened. The company named
    in `custom_data` must match that checkout's company. Anything else is stored as `unmatched`
    and nothing changes.
  - Unexpected errors roll back and answer 500, so Paddle retries. Unmatched and unknown events
    answer 200, so they are not retried.
- **Status decides the plan.** `trialing`, `active` and `past_due` keep the subscribed plan.
  `past_due` keeps it while Paddle retries the payment, as Paddle recommends. `paused` and
  `canceled` mean Free.
- **Two live subscriptions:** the plan with the higher rank wins, and the billing page warns.
  A checkout started less than 30 minutes ago is reused instead of opening a second one.
- **Invoices** are stored from `transaction.completed`. The PDF link is fetched on demand and
  never stored, because it expires after an hour.
- **Simulated provider (`BILLING_PROVIDER=fake`, chosen explicitly by dev compose and the tests; the code default is `paddle`, because simulated mode completes checkouts without payment).** It builds Paddle-shaped events from
  auth's own subscription rows and plan prices, signs them with the webhook secret, and posts them
  to the real webhook endpoint through the gateway. It keeps no state of its own. Its dev-only
  endpoints return 404 when the provider is `paddle`.

**Seats.** A seat is an active member. An invited person who has never signed in counts. The
company row is locked (`SELECT ... FOR UPDATE`) before counting, so two concurrent invitations
cannot both take the last seat. The check runs on invitation, on reactivation, on magic-link
join, and on a first SSO sign-in. Admin actions get `409 seat_limit_reached`. Sign-in paths get
the error `seat_limit`. A deactivated person frees the seat.

**Placeholder values.** Prices are USD placeholders (Free $0, Pro $49, Business $199). The owner
decides real prices. Paddle localises currency and calculates tax, because Paddle is the merchant
of record (ADR 0006).

## Consequences

- No service-to-service secret is needed. media-service still trusts only signed user tokens
  (ADR 0002).
- A plan change reaches other sessions within 10 minutes. The buyer's own app refreshes straight
  away.
- Tokens issued before the deploy have no `ent` claim. For up to one token lifetime after the
  deploy, media-service applies only the global upload ceiling (`MAX_UPLOAD_BYTES`), which is the
  behaviour before F10. This fallback is removed in F12.
- Minutes are a soft cap. A double checkout can create two live subscriptions. Reusing an open
  checkout and the warning on the billing page reduce that risk; they do not remove it.
- The reconciliation job was added in F13 ([ADR 0014](0014-billing-reconciliation.md)). Paddle
  recommends one, because a missed webhook leaves local state wrong until someone fixes it. It was
  planned for F13, and it must exist before live payments.
- Webhook processing is database work inside the request, well within Paddle's 5-second limit.
- Webhook events are stored with their payloads, and there is no retention job yet.
- Not built in F10: an IP allowlist for webhooks, and a command-line tool to replay simulated
  events. The simulated provider is driven from the app and the dev endpoints.
- Paddle publishes no official list of Content-Security-Policy origins that we found. The origins
  are runtime settings (`PADDLE_*_ORIGINS`, see ADR 0009 and the frontend README), to be checked in
  a sandbox browser.
- Going live needs more than a settings change: see `docs/PADDLE_GO_LIVE.md`.

Sources (Paddle documentation, checked 2026-12-03):

- [Signature verification](https://developer.paddle.com/webhooks/signature-verification): `Paddle-Signature` is `ts` and `h1`, HMAC-SHA256 of `ts:rawbody`, with one secret per notification destination and several `h1` values during rotation.
- [How webhooks work](https://developer.paddle.com/webhooks/about/how-webhooks-work): `event_id`, `notification_id`, `occurred_at`, at-least-once delivery.
- [Respond to webhooks](https://developer.paddle.com/webhooks/about/respond-to-webhooks): answer 2xx within 5 seconds; retries.
- [Sandbox](https://developer.paddle.com/sdks/sandbox): sandbox and live API base URLs, test cards.
- [Provision access](https://developer.paddle.com/build/subscriptions/provision-access-webhooks): status to access, keeping access while past due, reconciliation.
- [Update a subscription](https://developer.paddle.com/api-reference/subscriptions/update-subscription): `proration_billing_mode`; no update while past due.
- [Cancel a subscription](https://developer.paddle.com/api-reference/subscriptions/cancel-subscription): `effective_from`.
- [subscription.created](https://developer.paddle.com/webhooks/subscriptions/subscription-created): carries `transaction_id`.
- [Create a transaction](https://developer.paddle.com/api-reference/transactions/create-transaction), [Pass a transaction to checkout](https://developer.paddle.com/build/transactions/pass-transaction-checkout), [Custom data](https://developer.paddle.com/build/transactions/custom-data): custom data is copied from the transaction to the subscription.
- [Get transaction invoice](https://developer.paddle.com/api-reference/transactions/get-transaction-invoice): the link expires after one hour.
- [Authentication](https://developer.paddle.com/api-reference/about/authentication) (Bearer keys, `pdl_sdbx_` and `pdl_live_`) and [Versioning](https://developer.paddle.com/api-reference/about/versioning) (`Paddle-Version: 1`).
- [Paddle.js](https://developer.paddle.com/paddle-js/about) and [client-side tokens](https://developer.paddle.com/paddle-js/about/client-side-tokens) (`test_` for sandbox).
- [Dunning and Paddle Retain](https://developer.paddle.com/build/retain): the payment-retry and cancellation flows.
- [paddle-python-sdk on PyPI](https://pypi.org/project/paddle-python-sdk/) (depends on `requests`, which is why it was not used).
