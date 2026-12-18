# SecureStream Auth Service

The `auth` module is a standalone FastAPI service that acts as SecureStream's multi-tenant SSO broker.

Each company registers an OIDC-compatible identity provider (IdP), such as Keycloak, Google Workspace, Okta, or another OIDC provider. SecureStream routes a login to the correct IdP using the user's email domain. After the IdP authenticates the user, this service verifies the IdP identity and issues SecureStream's own access and refresh tokens for application sessions.

SAML is intentionally out of scope. OIDC is the supported federation protocol.

## Responsibilities

- Map an email domain to a registered company and its OIDC configuration.
- Discover each company's OIDC endpoints dynamically.
- Redirect users to their company's IdP.
- Verify the callback state before contacting the database or IdP.
- Exchange the authorization code for tokens.
- Verify the IdP `id_token` with the IdP's JWKS.
- JIT-provision users inside the correct company tenant.
- Issue SecureStream access tokens (RS256 JWTs) and opaque, rotating refresh tokens.
- Publish the public keys that verify access tokens (JWKS).
- End sessions: logout, logout everywhere, reuse detection, deactivated users.

The gateway and every other service verify access tokens themselves with the JWKS ([ADR 0002](../docs/adr/0002-service-trust-and-token-signing.md)); auth never needs to be called to check a token.

## Endpoints

All routes are prefixed with `/auth`.

### `POST /auth/login-init`

`{"email": ...}`. Answers with how to sign in:

- The domain belongs to a verified company **with SSO connected**: `{"method": "sso",
  "redirect_url": ...}` and the `oauth_state` cookie (state, nonce, PKCE verifier; `httpOnly`,
  `SameSite=Lax` so it survives the redirect back from the IdP, `Path=/auth`, 10 minutes). This
  reveals that the domain uses SSO, as every SSO login page does.
- **Anything else** (a company without SSO, an unverified company, an unknown domain, a deactivated
  account): `{"method": "email"}`, always the same. An email follows: a magic link if the address
  may sign in that way, otherwise a note that it cannot. The API never says which.

### Onboarding and magic links (F8)

- `POST /auth/signup {email, company_name}` → `202 {"status": "check_email"}` whatever the address.
  The email holds a magic link, or says the domain is already registered.
- `POST /auth/magic-link/consume {token}`: the app's `/auth/magic` page posts the token from the
  link (a POST, so mail scanners that open links do not use them up). Signs in like
  `/auth/refresh` (access token, refresh cookie). A signup link creates the company (domain not
  yet verified) and makes the person its **owner**. A login link signs in an existing member, or a
  new member of a verified domain, who joins with the company's `default_role`. Errors:
  `400 {"code": "invalid" | "sso_required" | "account_disabled"}`.

Links are 256-bit random tokens, stored as SHA-256, single use, valid `MAGIC_LINK_TTL_MINUTES`
(15), at most `MAGIC_LINKS_PER_HOUR` (5) per address. Who may sign in by magic link: members of
companies **without SSO**. On a verified domain anyone at the domain may join; on an unverified
domain only existing members (the owner, invited people).

### Company administration (F8)

All need `Authorization: Bearer <access token>` (audience `auth`). Auth checks the role and active
flag from the database, not from the token.

| Method and path | Who | What |
|---|---|---|
| `GET /auth/me` | anyone | The user and their company |
| `GET /auth/company` | anyone | Company, plan, SSO status, redirect URI; for owners and admins of an unverified domain, the TXT record to publish |
| `PATCH /auth/company` | admin | `name`, `default_role` (creator or viewer) |
| `POST /auth/company/domain/verify` | owner | Looks up `_securestream-challenge.<domain>` TXT `securestream-verification=<token>` |
| `PUT /auth/company/domain/simulated-txt` | owner | Dev only (`DNS_VERIFICATION_MODE=simulated`): publish that record in memory |
| `PUT /auth/company/sso` | admin | `{issuer_url, client_id, client_secret}`: needs a verified domain; the issuer's discovery document must match; the secret is stored encrypted and never returned |
| `DELETE /auth/company/sso` | owner | Back to magic links |
| `GET /auth/company/users` | admin | Members |
| `POST /auth/company/users` | admin | Invite `{email, role}`: creates the account now (address at the company domain, domain verified) and emails them; their first SSO or magic-link sign-in links to it |
| `PATCH /auth/company/users/{id}` | admin | `{role?, is_active?}` |

Roles: **owner**, **admin** (manage the company, users and every video), **creator** (upload and
share their own videos), **viewer** (watch). Rules: only owners grant or change owner and admin; nobody
changes their own role or deactivates themselves; a company always keeps an active owner.
Deactivating someone revokes all their refresh tokens; their access tokens expire within 10
minutes. Role changes reach the token at the next refresh.

A domain is unique among **verified** companies only (partial unique index): anyone may start a
company for a domain, but only the one that publishes the TXT record owns it, and nobody can block
the real owner by registering first.

### `GET /auth/callback`

Receives the browser redirect from the IdP. It always answers with a `303` redirect to the
app and never puts a token in a URL.

1. If the IdP sent `error` (user cancelled, access denied), redirect to the error page.
2. Compare the query-string `state` with the `oauth_state` cookie in constant time. A missing
   or mismatched value is rejected before any database or IdP call.
3. Load the company from the state, exchange the code at the discovered token endpoint with
   the PKCE verifier, verify the ID token (signature via the IdP's JWKS, `iss`, `aud`, `azp`,
   `exp`, `iat`, `nonce`, `email_verified`), check the email domain belongs to the company.
4. Find or create the user by `(company, issuer, sub)`; deactivated users are refused.
5. Start a session: store a new refresh token and set it as a cookie.

On success: redirect to `LOGIN_SUCCESS_REDIRECT_URL`. The app then calls `POST /auth/refresh`
to get its first access token. On failure: redirect to `LOGIN_ERROR_REDIRECT_URL?error=<code>`
with one of `idp_error`, `state_mismatch`, `login_rejected`, `account_disabled`,
`idp_timeout`, `idp_unavailable`, `login_failed`. Details go to the log, not the browser.
The `oauth_state` cookie is cleared in every case.

### `POST /auth/refresh`

Exchanges the `refresh_token` cookie for a new access token **and a new refresh token**; the
presented one stops working (rotation).

```json
{ "access_token": "<RS256 JWT>", "token_type": "Bearer", "expires_in": 600 }
```

`401` (and the cookie is cleared) when the cookie is missing, unknown, expired or revoked, the
user is deactivated, or the token was already used. A used token being presented again means
someone holds a copy, so the whole session (token family) is revoked: the thief and the real
user both have to sign in again.

### `POST /auth/logout` and `POST /auth/logout-all`

Use the refresh cookie. `logout` revokes the current session; `logout-all` revokes every session
of the user on every device (only with a token that is still usable; an old one only ends its
own session). Both answer `204`, clear the cookie and are idempotent.

### `GET /auth/.well-known/jwks.json`

The public keys that verify access tokens, cached by clients for 5 minutes.

## OIDC Flow

OIDC is an identity layer built on OAuth 2.0. The browser-facing authorization step and the server-facing token exchange are separate:

1. SecureStream sends the user to the IdP authorization endpoint.
2. The user authenticates at the IdP.
3. The IdP redirects back with a short-lived authorization `code` and the original `state`.
4. SecureStream sends the code directly to the IdP token endpoint.
5. The IdP returns an `id_token` and usually an access token.
6. SecureStream uses the `id_token` for identity, after signature verification.

The IdP's access token is not SecureStream's access token. It would only be needed if SecureStream had to call an IdP API on the user's behalf. SecureStream instead creates its own application tokens.

### Client ID and client secret

The `client_id` identifies the registered SecureStream client at a company's IdP. The `client_secret` proves that the server exchanging the authorization code is the legitimate confidential client. It is used only in the server-to-server token exchange.

Client secrets are stored with **envelope encryption** (`app/core/secrets_box.py`): each secret
gets its own random AES-256-GCM data key; the data key is stored wrapped by a key-encryption key
(KEK) from `SECRETS_KEKS` (by id; `SECRETS_ACTIVE_KEK` for new secrets). Both encryptions are
bound to `companies/<id>/oidc_client_secret`, so a ciphertext copied to another company's row does
not decrypt. KEKs are derived (HKDF-SHA256) from configured strings of at least 32 random
characters. Auth refuses to start without a valid active KEK.

Rotating the KEK:
1. Add the new key under a new id, keep the old one, set `SECRETS_ACTIVE_KEK` to the new id,
   restart auth. New secrets use the new key; old ones still decrypt.
2. `python rotate_secrets.py` re-wraps every data key with the new KEK (secrets are not re-encrypted)
   and prints how many secrets each key id still protects.
3. When the old id protects nothing, remove it from `SECRETS_KEKS`.

### ID-token verification

Decoding a JWT only reveals its payload. It does not prove that the IdP issued or signed it. The service therefore obtains the IdP's real JWKS through OIDC discovery and passes those keys to `joserfc` for signature verification and claim validation before constructing the typed `OIDCClaims` model.

## Token Model

See [ADR 0002](../docs/adr/0002-service-trust-and-token-signing.md) for the reasoning.

### Access token

- JWT signed **RS256** with auth's private key. Header: `alg: RS256`, `typ: at+jwt` (RFC 9068),
  `kid` = RFC 7638 thumbprint of the public key.
- Claims: `iss` (`JWT_ISSUER`), `aud` (`JWT_AUDIENCE`, a list of services), `sub` (user id as a
  string), `cid` (company id), `email` (display snapshot for media, ADR 0003), `role`, `plan`,
  `jti`, `iat`, `exp`.
- `ent` (F10): the company plan's limits that media-service enforces, `{v, storage_bytes,
  transcode_minutes, active_links, max_upload_bytes, leak_tracing}`; `null` means unlimited.
  `role`, `plan` and `ent` are read again at every refresh, so a plan change reaches every session
  within one access-token lifetime ([ADR 0010](../docs/adr/0010-billing-entitlements-and-paddle.md)).
- Lifetime `ACCESS_TOKEN_EXPIRE_MINUTES` (default 10). Not revocable; the short lifetime bounds
  how long a deactivated user keeps access.
- Returned in the response body; the app keeps it in memory and sends `Authorization: Bearer`.

### Refresh token

- 256 random bits (`secrets.token_urlsafe(32)`), not a JWT. Only its SHA-256 hash is stored.
- Cookie `refresh_token`: `httpOnly`, `SameSite=Strict`, `Path=/auth`, `Secure` unless
  `COOKIE_SECURE=false`.
- Rotated on every use. Each login starts a family; a token lives `REFRESH_TOKEN_IDLE_DAYS`
  (7) unless used, and no family outlives `REFRESH_TOKEN_ABSOLUTE_DAYS` (30) from login.
- Concurrent refreshes with the same token are serialised with `SELECT ... FOR UPDATE`: one
  wins, the other counts as reuse and ends the session. The app must not refresh in parallel
  (the F9 frontend shares one in-flight refresh between tabs).

### Signing keys and rotation

`JWT_PRIVATE_KEY_PATH` points to an RSA private key (PEM, at least 2048 bits). Start-up fails
if it is missing or unusable. Create one with:

```bash
python generate_signing_key.py /path/to/signing-key.pem --public /path/to/signing-key.pub.pem
```

Dev compose does this on first start (`GENERATE_DEV_SIGNING_KEY=true`, written to `/keys` in the
`auth_dev_keys` volume, the only path the container can write). Running auth outside Docker, the
`.env` path `.keys/` is gitignored. Never enable that elsewhere: each replica would invent its own key.

To rotate:

1. Generate a new key. Point `JWT_PRIVATE_KEY_PATH` at it and add the **old public key** to
   `JWT_PREVIOUS_PUBLIC_KEY_PATHS`. Restart auth.
2. New tokens carry the new `kid`; verifiers fetch the JWKS again when they see an unknown
   `kid`, and old tokens still verify with the old public key.
3. After one access-token lifetime plus the verifiers' JWKS cache time (10 + 5 minutes by
   default), remove the old public key.

## Multi-Tenancy and Provisioning

`Company` holds the tenant's name, domain (verified or not), plan, default role and IdP settings.
`User` is the SecureStream identity in one company, with a role. User lookups always use
`company_id` (unique `(company_id, email)` and `(company_id, oidc_issuer, oidc_subject)`).

Accounts come from: signup (the owner), invitations (pre-created with a role), and joining by
themselves on a verified domain (SSO JIT or magic link, with `default_role`). An SSO login links to
an existing account by email the first time, then by `(issuer, sub)`.

### CSRF

Cookie endpoints (`/auth/refresh`, `/auth/logout`, `/auth/logout-all`, `/auth/login-init`,
`/auth/signup`, `/auth/magic-link/consume`) refuse browser requests from an origin not in
`CSRF_TRUSTED_ORIGINS` (`Origin` header, or `Sec-Fetch-Site: cross-site`). That is on top of the
refresh cookie's `SameSite=Strict`. Requests with neither header are not from a browser page and pass.

## Billing (F10)

Billing lives in auth ([ADR 0006](../docs/adr/0006-billing-placement-and-provider.md), amended by
[ADR 0010](../docs/adr/0010-billing-entitlements-and-paddle.md)). Auth holds the plans, the
company's subscription and invoices, and the seat limit. The limits that media-service enforces
travel in the access token as `ent` (see Token Model).

Paddle is used in **sandbox only**: the settings check refuses live keys. Dev compose and the
tests run billing in **simulated mode** (`BILLING_PROVIDER=fake`): no Paddle account, no money, and
the same webhook path as Paddle. Simulated mode can complete a checkout without paying, so it is
never the default: the code defaults to `paddle`, which refuses to start without sandbox keys.

### Plans

| Plan | Price (USD per month, placeholder) | Storage | Minutes per month | Seats | Active links | Max upload | Leak tracing |
|---|---|---|---|---|---|---|---|
| Free | $0 | 5 GiB | 60 | 3 | 10 | 1 GiB | no |
| Pro | $49 | 250 GiB | 1,000 | 15 | 500 | 2 GiB | no |
| Business | $199 | 2 TiB | 5,000 | 50 | unlimited | 5 GiB | yes, once F7b lands |

Plans are rows in the `plans` table (migration `d8f3a1c6b2e4_plans.py`), and `companies.plan`
refers to a plan id. Prices are placeholders for display; Paddle holds the real, localised prices.
The owner sets the values (see [`docs/PADDLE_GO_LIVE.md`](../docs/PADDLE_GO_LIVE.md)). How the
storage, minutes and link limits are measured and enforced is in
[`media-service/MEDIA_README.md`](../media-service/MEDIA_README.md#plan-limits-f10).

Seats count active members. An invited person who has not signed in yet counts too. A seat is
checked when someone is invited, reactivated, joins by magic link, or signs in with SSO for the
first time. A deactivated member frees the seat.

### Endpoints

All routes are under `/auth/billing`. **Admin** means owner or admin.

| Method and path | Who | What |
|---|---|---|
| `GET /auth/billing/plans` | anyone | Plans with their limits, and the checkout settings (`provider`, `environment`, `client_token`) |
| `POST /auth/billing/webhooks/paddle` | Paddle, signed | Subscription and transaction events (see Webhooks) |
| `GET /auth/billing` | admin | Plan, subscription, `seats` (`used`, `limit`), `past_due`, `multiple_live`, checkout settings |
| `POST /auth/billing/checkout` `{plan}` | admin | `201 {transaction_id, plan, provider, environment, client_token}`: the transaction the app opens in Paddle.js. `409 already_subscribed` if there is a subscription (use change) |
| `POST /auth/billing/subscription/preview` `{plan}` | admin | What the change costs now and at the next renewal |
| `POST /auth/billing/subscription/change` `{plan}` | admin | `202 {status: "pending"}`. `plan: "free"` cancels at the end of the period |
| `POST /auth/billing/subscription/cancel` | admin | `202`. Cancels at the end of the current period, also while a payment is past due |
| `POST /auth/billing/subscription/keep` | admin | `202`. Removes a scheduled cancellation |
| `POST /auth/billing/subscription/resume` | admin | `202`. Resumes a paused subscription now (`409 not_paused` otherwise). A paused subscription cannot change plan, and cancelling it ends it immediately (Paddle's rule) |
| `GET /auth/billing/invoices` | admin | The company's latest 100 invoices |
| `GET /auth/billing/invoices/{transaction_id}/pdf` | admin | `{url}`. `404` for another company's invoice. The link expires after an hour, so it is never stored |
| `POST /auth/billing/portal` | admin | Paddle customer-portal links, for example to update a card after a failed payment. Open them in a new tab, never in a frame |
| `POST /auth/billing/dev/checkouts/{transaction_id}/complete` | admin, simulated only | Completes a simulated checkout |
| `POST /auth/billing/dev/simulate` `{scenario}` | admin, simulated only | `past_due`, `recover`, `pause`, `resume` or `cancel_now` |

The two `dev` routes return `404` when `BILLING_PROVIDER=paddle`.

Change, cancel and keep answer `202` but change nothing locally: the new plan appears when the webhook arrives.
The app polls `GET /auth/billing` until the plan changes, then refreshes its token.

| Error | When |
|---|---|
| `400 invalid_plan` | A plan that is not `pro` or `business` where a paid plan is needed |
| `404 no_subscription` | Changing or cancelling without a subscription |
| `409 past_due` | Paddle refuses changes while a payment is failing: update the payment method first |
| `409 scheduled_change` | A cancellation is scheduled: keep the plan first |
| `409 same_plan`, `409 nothing_scheduled` | Nothing to do |
| `502`, or `503` if retryable | Paddle refused or could not be reached; the body carries Paddle's error code |

### Webhooks

Paddle sends events to `POST /auth/billing/webhooks/paddle`. The gateway passes this path through
without a token, and gives it its own rate limit (`RATE_LIMIT_WEBHOOK`, 120 per client IP per
minute), so bursts after a checkout do not share the anonymous limit.

Each request is handled in this order:

1. The raw body is read (more than 256 KB gets `413`). The `Paddle-Signature` header must be an
   HMAC-SHA256 of `ts:body` with `PADDLE_WEBHOOK_SECRET`, and `ts` must be within
   `BILLING_WEBHOOK_TOLERANCE_SECONDS` of now. A bad or missing signature gets `400`, and nothing is stored.
2. The event is stored in `billing_webhook_events` by its `event_id`. A redelivery is reported as
   `duplicate` and changes nothing. Two identical deliveries at the same moment apply once.
3. Subscription events (`subscription.created`, `updated`, `activated`, `trialing`, `past_due`,
   `paused`, `resumed`, `canceled`) and `transaction.completed` are applied in the same database
   transaction as the event row.
4. The outcome is stored with the event: `applied`, `duplicate`, `stale`, `unmatched` or `ignored`.
   Those answer `200`, so Paddle does not retry them. An unexpected error rolls back and answers
   `500`, so Paddle retries.

**Matching a company.** A subscription is tied to a company only through a checkout that auth
opened: `custom_data.ss_checkout_id` must name a checkout row, and `custom_data.ss_company_id` must
be that checkout's company. Otherwise the event is `unmatched` and nothing changes. After that the
subscription id identifies the company.

**Out of order.** A snapshot older than the last one applied (by `occurred_at`) is `stale` and ignored.

**Which plan counts.**

| Subscription status | Effective plan |
|---|---|
| `trialing`, `active` | The subscribed plan |
| `past_due` | The subscribed plan, kept while Paddle retries the payment |
| `paused`, `canceled` | Free |

A scheduled cancellation keeps the plan until its date. If a company has two live subscriptions, the
plan with the higher rank wins, and `multiple_live` is true so the billing page can warn.

The plan on the company is written only by `recompute_company_plan`, after an applied event.

### Simulated mode (`BILLING_PROVIDER=fake`)

- The simulated provider keeps no state of its own. It builds Paddle-shaped events from auth's
  subscription rows and the plan prices, signs them with `PADDLE_WEBHOOK_SECRET` and posts them to
  `BILLING_FAKE_WEBHOOK_URL`. In compose that is the gateway, so the same route and signature check
  run as with Paddle.
- The app shows a "Simulated checkout" dialog, which says no payment is taken. Completing it sends
  `subscription.created` and `transaction.completed`.
- Invoice PDFs are not available. The API returns no link, and the app says so.
- Dev tools in the frontend (`VITE_DEV_TOOLS`) add buttons that call `POST /dev/simulate`.

### Settings

| Variable | Default | What |
|---|---|---|
| `BILLING_PROVIDER` | `fake` | `fake` (simulated) or `paddle` (Paddle sandbox) |
| `PADDLE_API_KEY` | none | Sandbox API key, `pdl_sdbx_apikey_...`. Required for `paddle` |
| `PADDLE_CLIENT_TOKEN` | none | Sandbox client-side token, `test_...`. Required for `paddle`. It is sent to the browser |
| `PADDLE_WEBHOOK_SECRET` | required, at least 32 characters | Secret of the notification destination. The simulated provider signs with it too |
| `PADDLE_PRODUCT_IDS` | `{}` | JSON object from product id to plan (`pro` or `business`). Required for `paddle` |
| `PADDLE_PRICE_IDS` | `{}` | JSON object from plan to price id, with exactly the keys `pro` and `business`. Required for `paddle` |
| `PADDLE_HTTP_TIMEOUT_SECONDS` | `4.0` | Timeout for each Paddle API call |
| `BILLING_WEBHOOK_TOLERANCE_SECONDS` | `60` | Accepted age of a webhook signature, from 5 to 600 seconds |
| `BILLING_FAKE_WEBHOOK_URL` | `http://localhost:8000/auth/billing/webhooks/paddle` | Where the simulated provider posts its events. Compose sets it to the gateway |

With `BILLING_PROVIDER=paddle`, start-up fails unless the API key starts with `pdl_sdbx_apikey_`,
the client token starts with `test_`, and the product and price maps name exactly the plans `pro`
and `business`. Live keys (`pdl_live_...`) are refused.

### Testing against Paddle's sandbox

These steps are not yet run end to end against a real Paddle sandbox account. They are the check to run.

1. In your Paddle sandbox account, create a product and a price for Pro and for Business. Note the
   `pro_...` product ids and `pri_...` price ids.
2. Create a sandbox API key (`pdl_sdbx_apikey_...`) and a sandbox client-side token (`test_...`).
3. Create a notification destination of type URL, subscribed to the subscription and transaction
   events, and copy its secret. Its address is the public address from step 4, followed by
   `/auth/billing/webhooks/paddle`.
4. Make the gateway (port 8001) reachable from the internet. With the Hookdeck CLI, run
   `hookdeck listen 8001 paddle --path /auth/billing/webhooks/paddle` and use the URL it prints
   ([notification destinations](https://developer.paddle.com/webhooks/about/notification-destinations)). With
   cloudflared, run `cloudflared tunnel --url http://localhost:8001` and add
   `/auth/billing/webhooks/paddle` to the address it prints. Keep the tunnel running: sandbox
   retries a failed delivery only three times, within about two minutes. Replay missed events from
   the notification destination's logs in Paddle.
5. Set these in the root `.env` (compose passes them to auth), then run `make up` again:

   ```dotenv
   BILLING_PROVIDER=paddle
   PADDLE_API_KEY=pdl_sdbx_apikey_...
   PADDLE_CLIENT_TOKEN=test_...
   PADDLE_WEBHOOK_SECRET=<the destination's secret, at least 32 characters>
   PADDLE_PRODUCT_IDS={"pro_...": "pro", "pro_...": "business"}
   PADDLE_PRICE_IDS={"pro": "pri_...", "business": "pri_..."}
   ```

6. Sign in as an owner or admin, open the Plan page and choose Pro. Paddle's checkout opens in an
   overlay; in sandbox, checkout opens on any domain, including `localhost`
   ([default payment link](https://developer.paddle.com/build/transactions/default-payment-link)).
   Test cards are listed on the [Sandbox](https://developer.paddle.com/sdks/sandbox) page. Pay with the test card
   `4242 4242 4242 4242`, which is valid without 3D Secure. Use any future expiry date and any name.
   The card `4000 0000 0000 0002` is declined, and the company stays on Free.
7. Check that the notification destination shows deliveries answered with `200`, and that the events
   were applied:

   ```sql
   SELECT event_type, outcome, received_at FROM billing_webhook_events ORDER BY received_at;
   ```

   The Plan page shows Pro once `subscription.created` is applied. If the checkout is blank, the
   browser console shows any Content-Security-Policy block; see the `PADDLE_*_ORIGINS` settings in
   [`frontend/README.md`](../frontend/README.md#billing).

### Known gaps

- **The reconciliation job has never run against Paddle's sandbox.** It is built (`make billing-reconcile`
  runs a dry run in dev; the prod stack runs it every 6 hours). The design, and what the simulated
  provider can and cannot detect, is in [ADR 0014](../docs/adr/0014-billing-reconciliation.md).
- **No webhook source allowlist.** The endpoint accepts any caller that presents a valid signature.
- **Webhook payloads are kept without a retention limit.** They hold Paddle ids and amounts.
- **Only the sandbox is supported.** See [`docs/PADDLE_GO_LIVE.md`](../docs/PADDLE_GO_LIVE.md) for what live needs.

Tests for this section are in `auth/tests/test_billing_*.py` (signature, configuration, webhooks
including concurrent duplicates and a forged company, the simulated provider end to end, and the
Paddle client against a mock transport) and in `auth/tests/test_seats_integration.py`.

## Layering

The module follows these boundaries:

- `app/routers/auth_router.py`: HTTP concerns, dependency injection, cookies, response shaping, and status codes.
- `app/services/auth_service.py`: OIDC orchestration and login provisioning flow.
- `app/services/token_service.py`: access-token signing, refresh-token rotation, reuse detection and logout.
- `app/services/onboarding_service.py`, `company_service.py`: signup, magic links, domain verification, IdP connection, users and roles.
- `app/core/secrets_box.py`: envelope encryption; `app/core/deps.py`: the signed-in user for auth's own endpoints; `app/core/csrf.py`.
- `app/core/keys.py`: loading the signing key and building the JWKS.
- `app/repositories/repository.py`: all SQLAlchemy queries and database persistence helpers.
- `app/models/db_models.py`: SQLAlchemy table mappings and constraints.
- `app/schemas/auth_schemas.py`: runtime-validated request, response, and OIDC claim models.
- `app/core/config.py`: typed environment configuration.
- `migrations/`: versioned Alembic schema changes.

Keeping queries in repositories means the router does not need to know how data is stored, and keeping OIDC/token orchestration in the service makes the HTTP layer thin.

## Configuration

Settings are loaded once through `pydantic-settings` in `app/core/config.py`; see
[`.env.example`](.env.example) for every variable with its default.

Required:

```dotenv
DATABASE_URL=postgresql+asyncpg://postgres:postgres@localhost:5432/securestream
JWT_PRIVATE_KEY_PATH=.keys/dev-signing-key.pem
OIDC_REDIRECT_BASE_URL=http://localhost:8001
SECRETS_KEKS={"dev-1": "<at least 32 random characters>"}
SECRETS_ACTIVE_KEK=dev-1
```

`OIDC_REDIRECT_BASE_URL` is the public address the IdP sends the browser back to, which is the
gateway: auth itself is not published. When auth reaches an IdP at a different address than
browsers do (in compose, Keycloak is `http://localhost:8080` for browsers and
`http://keycloak:8080` for auth), `OIDC_BACKCHANNEL_REWRITES` maps one prefix to the other for
discovery, JWKS and token calls only; issuer checks keep using the public issuer URL.

Do not commit `.env` files, keys or real client secrets.

## Operations

- **Request ids.** Every request has one: a valid client `X-Request-Id` is kept, otherwise auth makes
  a new one. It is returned in the `X-Request-Id` header. Error bodies carry it as `request_id`:
  `{"detail": ..., "request_id": ...}` for errors, `422` validation errors, and unhandled `500`s,
  which answer JSON too.
- **Logs.** JSON lines on stdout with `ts`, `level`, `service` (`auth`), `logger`, `msg` and
  `request_id`. Each request writes one `auth.access` line (`msg: request`) with method, route
  (the template, such as `/auth/company/users/{user_id}`), status and duration. `/health` and
  `/ready` are not logged. The access path is not logged, and neither are headers.
- **Metrics port.** `METRICS_PORT` (unset means no server; compose uses `9464`) serves `/metrics` on
  its own port, from a background thread. The app port answers `404` for `/metrics` and `/auth/metrics`.
- **Metrics.** `http_server_request_duration_seconds` (the same histogram as the other HTTP
  services), `securestream_logins_total`, `securestream_token_refreshes_total`,
  `securestream_billing_webhooks_total` and `securestream_plan_limit_refusals_total` (seat limit).
  The catalog, label rules and how to add a metric are in [`docs/OBSERVABILITY.md`](../docs/OBSERVABILITY.md).
- **Uvicorn** runs with `--no-access-log` (`entrypoint.sh`), so each request has one access line,
  the one above. The `uvicorn.access` logger is also disabled in code (`configure_logging`).

## Async FastAPI and SQLAlchemy

FastAPI is an ASGI framework. An `async def` route runs on the event-loop thread and can serve other work whenever it reaches a cooperative `await`, such as an async HTTP request or an async database query.

Declaring a function `async` does not automatically make every operation non-blocking. A synchronous, CPU-heavy call inside an async route can still block the event loop until it finishes. For this service, async `httpx` and SQLAlchemy with `asyncpg` handle the I/O-bound work. JWT cryptographic operations are normally small enough that they do not need special offloading.

FastAPI runs ordinary `def` route functions in a worker thread. For genuinely expensive work inside an async route, an explicit thread or process offload may be appropriate. Python threads do not generally provide parallel execution for Python bytecode because of the GIL; separate processes are needed for true CPU parallelism, unless a native extension releases the GIL.

### Engine, session factory, and dependency

`create_async_engine()` creates the application's connection-pool manager. It is created once and reused. `async_sessionmaker` creates a fresh `AsyncSession` for each request. Sessions must not be shared between concurrent requests because a session tracks transaction state and pending objects.

`get_db()` uses `yield` so FastAPI can keep the session available while the route runs and then resume the dependency for cleanup. A `return` inside the `async with` block would finish the function immediately and close the session before the route could use it.

`expire_on_commit=False` keeps already-loaded ORM attributes available after commit, which is convenient when the route still needs to serialize an object after committing.

## Transactions: `flush()` and `commit()`

`session.add()` only registers an object in the SQLAlchemy session. `await session.flush()` sends pending SQL to PostgreSQL and obtains generated values such as an auto-incremented ID, but the transaction remains open and reversible.

`await session.commit()` finalizes the transaction. The changes become visible to other connections and cannot be undone with a later rollback.

Repositories use `flush()` when the caller needs generated IDs but should retain control of the larger transaction. The callback handler commits the user-provisioning work and the refresh-token record before completing the response. A failed refresh still commits, so a revocation caused by reuse detection is kept.

A rollback cancels the current uncommitted transaction. This is why transaction boundaries matter: related writes can succeed or fail together.

## Database Migrations

Models describe the intended schema in Python. Alembic migrations are the versioned instructions that create or alter the real PostgreSQL schema.

Typical commands from the `auth/` directory:

```bash
alembic revision --autogenerate -m "describe schema change"
alembic upgrade head
```

Autogeneration writes a migration file; it does not apply it. `alembic upgrade head` applies the migration chain and records the current revision in `alembic_version`.

The migration environment uses the configured database URL and a short-lived migration engine with `NullPool`. Unlike the application server, a migration process runs briefly and does not benefit from keeping a pool of reusable connections alive.

## Testing

The test suite follows a testing pyramid:

- Unit tests are fast and isolated. They mock database and network boundaries.
- Integration tests use a real PostgreSQL service and test actual SQL, foreign keys, unique constraints, and repository behavior.
- Browser E2E testing and stress testing are intentionally outside this module's scope.

Run unit tests locally:

```bash
cd auth
pytest tests/ -v -m "not integration"
```

Run integration tests when PostgreSQL is available and configured:

```bash
cd auth
pytest tests/ -v -m integration
```

The integration marker is registered in `pytest.ini`. The repository integration tests use the `db` fixture to create an async session, exercise repository functions without mocks, and isolate each test transaction. In CI, the tests run against an ephemeral PostgreSQL service container after migrations have been applied.

Tests create their own throwaway signing key (`tests/conftest.py`), so no key or secret is
needed in the environment. Coverage includes:

- Access-token header and claims, verified with the published JWKS; key rotation; algorithm
  confusion; unusable keys refused.
- Refresh rotation, reuse detection revoking the family, expiry, session limit, deactivated
  users, logout and logout everywhere (integration, real Postgres).
- Callback redirects and error codes, cookie attributes, refresh and logout endpoints.
- ID-token verification with real keys, PKCE and nonce, the full code exchange against a fake IdP.

The GitHub Actions workflow runs on pushes and pull requests affecting `auth/**`. It starts PostgreSQL, runs `alembic upgrade head`, runs unit tests excluding integration tests, and then runs the integration-marked tests.

## Project Layout

```text
auth/
├── app/
│   ├── core/              # Settings, database engine, FastAPI dependencies
│   ├── models/            # SQLAlchemy models and constraints
│   ├── repositories/      # Database queries
│   ├── routers/           # HTTP endpoints
│   ├── schemas/           # Pydantic models
│   └── services/          # OIDC, provisioning, and JWT logic
├── migrations/            # Alembic migrations
├── tests/                 # Unit and integration tests
├── alembic.ini
├── pytest.ini
└── requirements.txt
```

## Out of Scope

- SAML support.
- Browser E2E automation for Keycloak login.
- Stress and load testing before multiple services exist.
