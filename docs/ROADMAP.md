# SecureStream roadmap

This file is the single source of truth for what we are building, in what order,
and how we work. Anyone who clones the repo (on any machine, human or tool) should
be able to pick up the next feature from here without any other context.

Last updated: 2026-12-18 (F0 to F12 done; F7b deferred; F13 nearly done, on `main` locally and not yet pushed to `origin`).

---

## 1. The product

**Secure, traceable video links for companies.** Send a confidential video to anyone,
inside or outside your company: every viewer is identified, every view is measured,
and a leaked copy can be traced back to the person who leaked it.

- **Senders** are company employees. They sign in with their company's own login
  (SSO via OIDC, routed by email domain). Every company's data is isolated from every
  other company.
- **Recipients** get their own short link, verify their email with a one-time code,
  and watch with a moving watermark showing their email and the time. Senders set
  expiry and view limits, can revoke, and see who watched and how far.
- **Business tier: leak tracing.** Two subtly marked renditions of each video; each
  viewer's playlist mixes 4-second segments in a pattern unique to them, so a leaked
  clip can be decoded back to one recipient.
- **Plans** (Free, Pro, Business) are paid through **Paddle**, in sandbox mode for now.
- Video is transcoded to adaptive HLS and only ever served from private storage.

Why this and not plain internal video hosting: see [ADR 0001](adr/0001-product-secure-video-links.md).

Scope of the current round: build the complete product **locally** (services, video
pipeline, frontend, billing in test mode), ready to deploy. Deploying to a cloud
(AWS/Azure/GCP free tiers) is a later, separate round.

## 2. Target architecture

```
Browser (React app)
   │  HTTPS
   ▼
api-gateway (FastAPI) ── verifies access tokens (RS256 via JWKS), rate limits per
   │                     tenant/plan, routes by path prefix, request ids
   ├── /auth/*        → auth (FastAPI)          companies, users, SSO, tokens, roles,
   │                                            billing (plans, subscriptions, Paddle)
   └── /api/media/*   → media-service (TS)      videos, uploads, share links, playback

media-service ──(transactional outbox + relay)──► Kafka ──► video-processor (TS, FFmpeg)
Object storage: SeaweedFS in dev (S3 API), S3 later. Private buckets only.
Postgres: auth-postgres and media-postgres. Redis: rate limits.
Keycloak: dev only, acts as the identity provider of the sample companies.
```

Decisions behind this are in [`docs/adr/`](adr/):

| ADR | Decision |
|---|---|
| [0001](adr/0001-product-secure-video-links.md) | Product: secure, traceable video links |
| [0002](adr/0002-service-trust-and-token-signing.md) | RS256 access tokens + JWKS; gateway forwards the user's token; every service verifies it; opaque rotating refresh tokens |
| [0003](adr/0003-user-identity-in-media-data.md) | Media stores `company_id` + `uploader_id` + a display snapshot; no user projection |
| [0004](adr/0004-event-pipeline-outbox-and-kafka.md) | Transactional outbox + small relay to Kafka; no Debezium; processor never touches a database |
| [0005](adr/0005-playback-security.md) | media-service serves playlists rewritten with short-lived presigned segment URLs; playback token in the query string |
| [0006](adr/0006-billing-placement-and-provider.md) | Billing lives in `auth`; Paddle behind a provider interface |
| [0007](adr/0007-gateway-rate-limits.md) | Rate limits per user and company by plan, per IP when anonymous; fail open without Redis |
| [0008](adr/0008-onboarding-and-tenancy.md) | Self-serve signup by magic link, DNS domain ownership, join on verified domains, invitations as pre-created accounts |
| [0009](adr/0009-frontend-app.md) | Frontend: static SPA calling the gateway directly; access token in memory, refresh token in a rotating httpOnly cookie; watermark drawn by the page |
| [0010](adr/0010-billing-entitlements-and-paddle.md) | Plan limits in the access token (`ent`), enforced in media-service; seats in auth; Paddle over REST in sandbox, webhooks as the only source of billing state; simulated provider in dev and tests (amends 0006) |
| [0011](adr/0011-observability.md) | Request ids in logs, responses, the outbox and a Kafka header; Prometheus metrics on an unpublished port with no tenant labels; tracing deferred; Prometheus and Grafana under a compose profile |

## 3. Feature plan

Each feature lands on `main` as a few focused commits once it works (see section 5).
Do them in this order; the "needs" column is the hard dependency.

| # | Feature | Needs | Status |
|---|---|---|---|
| F0 | Repo foundation | — | **Done** |
| F1 | Import StreamFlow code | F0 | **Done** |
| F2 | Fix known bugs | F1 | **Done** |
| F3a | Auth: asymmetric tokens, refresh rotation, logout | F2 | **Done** |
| F3b | Gateway: routing and trust | F3a | **Done** |
| F4 | Media service | F3b | **Done** |
| F5 | Outbox and hardened processor | F4 | **Done** |
| F6 | Adaptive streaming | F5 | **Done** |
| F7 | Secure playback and share links | F6 | **Done** |
| F7b | Leak tracing (first to cut if short on time) | F7 | Deferred |
| F8 | Roles, onboarding, admin | F3a | **Done** |
| F9 | Frontend (product UI) | F7, F8 | **Done** |
| F10 | Billing with Paddle (sandbox) | F8, F9 | **Done** |
| F11 | Observability | F5 | **Done** |
| F12 | Security hardening | all | **Done** |
| F13 | Production readiness (still local) | all | **Nearly done** (on `main` locally, not pushed to `origin`) |

### F0. Repo foundation (done)
Per-service lint, type check and tests; `/health` and `/ready` everywhere; compose
with pinned images and healthchecks; Makefile; `.env.example` files; gitleaks in CI
and pre-commit; compose smoke test in CI; README and ADRs.

### F1. Import StreamFlow (done)
Plain copy from StreamFlow commit `3d081f3` (no history), no behaviour changes. See
[`reference/streamflow/IMPORT.md`](reference/streamflow/IMPORT.md) for where each
piece landed. Added the `companya` dev tenant, Kafka with topics, SeaweedFS with
private buckets.

### F2. Fix known bugs (done)
Fix the bugs in section 4 marked **F2**, one commit per bug, each with a test or a
reproduction note. Start with the SSO callback: nothing works end to end without it.
Also add a CI workflow for `video-processor/` (done: type check, tests, build and a production
image check). The copied frontend is not fixed in F2: it is replaced in F9 (decided 2026-11-29),
and its CI workflow is added with the new app.

### F3a. Auth: tokens (done)
- Access tokens signed RS256 with a `kid`; JWKS at `/auth/.well-known/jwks.json`.
- Claims: `iss`, `aud`, `sub`, `cid` (company), `role`, `plan`, `jti`, `iat`, `exp`; 10-minute lifetime.
- Refresh tokens become opaque random strings stored hashed, rotated on every use, reuse
  detection (reusing one revokes the family). Logout endpoint.
- OIDC callback redirects to the frontend instead of returning JSON; cookies `Secure`
  outside dev; `oauth_state` cleared.
- Migration path: gateway accepts old HS256 tokens for one access-token lifetime behind a flag.

Done as planned, plus: `typ: at+jwt` header and RFC 7638 `kid`; key rotation through
`JWT_PREVIOUS_PUBLIC_KEY_PATHS`; a 30-day absolute session limit on refresh families;
`/auth/logout-all`; `users.is_active` (deactivated users cannot sign in or refresh; F8 adds
the admin action). The callback redirects to `LOGIN_SUCCESS_REDIRECT_URL` (the app then calls
`/auth/refresh`) or `LOGIN_ERROR_REDIRECT_URL?error=<code>`. `role`/`plan` claims are
placeholders (`creator`/`free`) until F8/F10. The gateway already verifies RS256 via the JWKS
(otherwise nothing works until F3b); its legacy HS256 path is off by default. Dev Keycloak
users now have fixed ids, so their `sub` survives a Keycloak restart: an existing dev
database needs `make reset` once (or users relink after their `oidc_subject` is cleared).
Verified end to end against dev Keycloak: login, callback, refresh, gateway, reuse detection,
logout. Details in `auth/AUTH_README.md` and the notes in ADR 0002.

### F3b. Gateway (done)
- Route by prefix: `/auth/*` → auth, `/api/media/*` → media-service.
- Forward the user's token (ADR 0002); never trust or forward client identity headers.
- Delete the legacy HS256 path (`ACCEPT_LEGACY_HS256`, `JWT_SECRET`) from the gateway (RS256 verification itself landed in F3a).
- Per-tenant and per-plan rate limits; decide and document fail-open vs fail-closed when Redis is down.
- Request id generated or propagated, structured JSON logs.
- Shared connection pool, explicit timeouts, clear 502/504; stream bodies; keep multiple
  `Set-Cookie` headers; don't forward `content-encoding` after decompression; CORS preflight.
- Only gateway, frontend, storage and dev Keycloak publish host ports (move the OIDC callback behind the gateway).
- Tests: routing, spoofed headers, expired/wrong-type/wrong-audience tokens, rate limits.

Done as planned. Decisions: rate limits are per user and per company sized by the token's
`plan`, per IP on public paths, and **fail open** when Redis is down ([ADR 0007](adr/0007-gateway-rate-limits.md)).
Paths are forwarded unchanged (media-service serves under `/api/media`); dot segments are
rejected; identity-looking client headers (`X-User-*`, `X-Company-*`, `X-Auth-*`, `X-Tenant-*`)
are dropped. `/ready` needs auth's signing keys, not Redis. Databases, Redis and Kafka are not
removed from the host but bound to `127.0.0.1` (tests and tools need them; nothing on the
network can reach them). Auth reaches Keycloak through `OIDC_BACKCHANNEL_REWRITES` with
`KC_HOSTNAME` pinning the public issuer, replacing the `extra_hosts` hack. Verified in the
running compose stack: smoke probes, a full login through the gateway, and fail-open with Redis
stopped. Details in `api-gateway/API_README.md`.

### F4. Media service (done)
Port `media-service/streamflow-core-backend/` into `media-service/src/` (then delete it):
Prisma schema with `company_id` on every table (videos, share links, recipients,
outbox), one shared Prisma client, zod validation on every route, verify tokens via
JWKS (no Keycloak, no header trust), upload init/complete with content-type and size
limits (presigned POST or multipart; server stores the storage key), list/search/
paginate within the company, edit title/description, delete with storage cleanup,
view counts. Cross-tenant tests that must fail to read another company's data.
Routes live under `/api/media/*` (the gateway forwards paths unchanged); verify tokens with
`aud` containing `media-service`, `iss` `securestream-auth`, RS256 only, `typ: at+jwt`.

Done, with these changes to the plan (details in `media-service/MEDIA_README.md`):
- Share-link and recipient tables are **not** created yet: F7 designs them with its feature,
  rather than an unused schema now. Tables now: `videos`, `outbox`.
- Uploads are a presigned **POST** whose policy pins key, content type and size (no multipart:
  a single POST covers files up to 5 GB, above the 2 GB default limit). Verified that SeaweedFS
  enforces the policy.
- `upload-complete` writes the `video.uploaded` outbox row in the same transaction (the relay
  that publishes it is F5); delete writes `video.deleted`. Rows wait unpublished until F5.
- View counts: the column exists and is returned; it is incremented by playback in F7 (an
  increment endpoint now could be called by anyone to inflate counts).
- Auth's access token gained an `email` claim (uploader display snapshot, ADR 0003).
- Roles until F8: owner/admin manage all company videos, creators upload and manage their own,
  viewers read. Unfinished uploads are listed only to their uploader.
- Migrations run in a one-shot `media-migrate` compose service; the runtime image has no Prisma
  CLI. The Prisma CLI's `effect` advisory is fixed with an npm override to `effect@3.22.5`.
- Verified in the running stack: Keycloak login, upload through a presigned POST to SeaweedFS,
  completion, outbox row, list/search, edit, delete with storage cleanup, and company B getting
  404 on everything of company A.

### F5. Outbox and hardened processor (done)
Implement ADR 0004: the relay publishing `outbox` rows (written since F4) and a consumer in
media-service for processor results. The processor's raw SQL update of the old `"Video"` table no
longer matches the schema (it was never run in compose); it is replaced by events here, using
`raw_key` and `hls_prefix` from `video.uploaded` instead of rebuilding keys. Processor: idempotent (skip if already ready; deterministic output
keys), retries with backoff, `video.dlq` with a reason, graceful SIGTERM shutdown,
temp-file cleanup on every path, ffprobe validation, duration stored, status
`uploaded → processing → ready | failed` reported via events. Use
`@confluentinc/kafka-javascript` and spawn ffmpeg directly (fluent-ffmpeg is deprecated).

Done (details in `video-processor/PROCESSOR_README.md`, `media-service/MEDIA_README.md` and the
F5 notes in ADR 0004). The relay and the results consumer run in a `media-worker` process; both
workers are in compose. Verified in the running stack: a real 1080p clip goes uploaded →
processing → ready (720p H.264/AAC, 4 s segments); a text file named `.mp4` fails at once with
a readable reason; SIGTERM mid-transcode is redelivered and completes after restart; rewinding the
processor's consumer group republishes results without re-transcoding or changing any video.
Also: the processor's output is already never upscaled, at most 720 lines, H.264 Main (two F6
bugs below are fixed); F6 keeps the ladder, master playlist and posters. Retrying a failed video
is not offered yet (the user uploads again).

### F6. Adaptive streaming (done)
HLS ladder (360p/720p/1080p, skipping renditions above the source; never upscale),
aligned keyframes, master playlist, poster/thumbnails, configurable segment length.
Measure transcode time per minute of video and record it in `docs/RESUME_FACTS.md`.

Done. One FFmpeg run writes the ladder and `master.m3u8`; rungs are chosen by the shorter side
(portrait works), a source below 360p gets one rendition at its own size. Poster and 320-wide
thumbnail from a frame 10% in. `SEGMENT_SECONDS` (default 4, max 10). The master playlist is the
new completion marker. Media stores poster, thumbnail and renditions and returns presigned image
URLs (thumbnails for the F9 library); no thumbnail sprite sheet for scrubbing (not needed until
the player wants it). Measured with `video-processor/scripts/benchmark.sh`: 12.2 s (simple) to
39.2 s (noisy) per minute of 1080p video with the default 2 threads; 4x threads gives only
1.3-1.45x, so scale with processor instances. Verified in the running stack: a 1080p upload ends
with three renditions, CODECS/RESOLUTION/BANDWIDTH in the master playlist, images served through
presigned URLs (403 without or with a tampered signature).

### F7. Secure playback and share links (done)
Implement ADR 0005 (playlists to rewrite: `master.m3u8` and `<rendition>/index.m3u8`, keys under
`hls/<company>/<video>/`). Private buckets, playback authorised per user and company,
short-lived URLs. Share links: per-recipient short link, email one-time code,
viewer token scoped to that link, expiry, view limit, revoke, no download button,
moving watermark (email + time) in the player, playback heartbeats to Kafka for
analytics. Email in dev through Mailpit. Tests: another tenant, an anonymous user and
a revoked recipient cannot fetch playlists or segments.

Done in the backend (details in `media-service/MEDIA_README.md`, F7 notes in ADR 0005). The player
items (moving watermark drawn from `watermark.text` with the current time, no download button,
restart on `playback_expired` or a segment 403) are F9 work. Decisions: playback token in the
path; 10-minute segment URLs (bounds the revocation delay, since presigned URLs cannot be
recalled); views deduplicated for 30 minutes; view limits enforced atomically; invitations sent
on link creation (a failed email still creates the link). Heartbeats update playback sessions,
which give senders "who watched and how far", and go through the outbox to `playback.events`.
Also found and fixed: media-service's `tsconfig.typecheck.json` never type-checked the tests
(inherited `exclude`). Verified in the running stack end to end, including Mailpit codes and
revocation.

### F7b. Leak tracing (Business tier) (deferred)

Deferred on 2026-11-30 (chosen to go straight to F8). It does not block anything: playback already
goes through per-viewer playlists (F7), which is where segment selection would happen.

Two marked renditions per traced video; per-viewer segment pattern in the playlist
rewrite; a detection tool that decodes a leaked clip to a viewer id. Doubles storage
and transcoding for traced videos only.

### F8. Roles, onboarding and admin (done)
Roles per company: owner/admin, creator, viewer (stored in auth, carried in the
token). Self-serve onboarding: the owner signs up by email magic link, registers the
company and email domain, proves domain ownership with a DNS TXT record (dev can
simulate DNS), connects their OIDC IdP. Free-plan users may use magic-link login
until SSO is connected. Encrypt `oidc_client_secret` at rest (envelope encryption,
documented key rotation). Invite users, change roles, deactivate users. CSRF
protection for cookie-based endpoints.

Done (details in `auth/AUTH_README.md`, decisions in [ADR 0008](adr/0008-onboarding-and-tenancy.md)).
Invitations pre-create the account with its role (no invitations table). Members of a verified
domain may join by magic link with the company's default role. A domain is unique among verified
companies only. `login-init` no longer reveals unknown domains. Magic links are POSTed by the app,
so mail scanners cannot use them up. Dev DNS is simulated in memory. Auth's own admin endpoints
accept access tokens with audience `auth` (added to the token audience list). Verified in the
running stack: SSO with the encrypted secret, signup to a verified domain with invited creator and
viewer, media enforcing the viewer role, IdP connect and disconnect, deactivation, and CSRF.

### F9. Frontend (done)
A new app written from scratch (decided 2026-11-29). The StreamFlow app copied into
`frontend/` in F1 is not built on or copied from; it is deleted when the new app lands.
Add the frontend CI workflow (lint, type check, tests, build) with the new app.
Uploads POST straight to object storage (presigned, F4) and hls.js fetches segments from it
(F7): configure bucket CORS for the app's origin. Player: draw the moving watermark from the
playback response, no download button, start playback again on `401 playback_expired` or a
segment 403, send heartbeats every `heartbeat_interval_seconds`.
The new app covers:
- Public: landing page (product, plans and pricing, security story), sign in by email
  that starts the SSO flow (no keycloak-js; the app talks to `/auth/*`).
- App: links and viewer analytics, library (grid, search, filters, status, processing
  progress), upload (drag and drop, multipart progress), watch page (hls.js, quality
  switcher, poster, watermark), video settings, sharing, profile.
- Recipient view: email code screen, watch page.
- Admin: company settings, domain verification, IdP settings, users and roles, usage
  and plan, billing.
- Access token in memory, refresh via httpOnly cookie, automatic refresh, logout everywhere.
- Accessibility basics, responsive, loading and error states.
- Playwright end to end: sign in through dev Keycloak, upload a small video, wait for
  ready, play it, share it, open the link as a recipient.

Done (details in [`frontend/README.md`](../frontend/README.md), decisions in [ADR 0009](adr/0009-frontend-app.md)).
The copied StreamFlow app is deleted; `frontend/` is the new app only (React 19, Vite, React Router
in library mode, hls.js, TypeScript), and its CI workflow is in place. Differences from the plan:
the upload is one presigned POST (F4) with progress from XMLHttpRequest, not multipart; the library
polls every 5 seconds while anything is uploading, queued or processing; the plan page shows the
current plan only, and the landing page lists plans without prices (plan changes and prices come
with F10). Sessions: the access token stays in memory, the refresh cookie rotates, and sign-out in
one tab signs out the others. The player draws the moving watermark, restarts quietly when a token
or segment URL expires, and sends heartbeats. Recipients verify a code and watch from `/s/:slug`.
Found and fixed on the way: the gateway's shared HTTP client kept a cookie jar (section 4, API
gateway). A code review then found and fixed: a magic-link sign-in racing the start-up refresh (a
late 401 could clear the new session), an open-redirect bypass of `?next=` with tab or new-line
characters, heartbeats silently refused once the 5-minute playback token expired, several restarts
from one expiry, a player left running after unmount, uploads continuing after the dialog closed,
share limits above the backend's (20 recipients, 500-character message), and a CSP that blocked
Safari's native HLS. Verified: 35 unit tests (`npm test`); a Playwright journey against the running
stack (`make e2e`, about 20 seconds locally) that signs in through dev Keycloak, uploads, waits for
Ready, plays, shares, reads the invitation and code from Mailpit, revokes, and checks that another
company gets "Video not found"; the production image builds and serves the app behind a CSP. Known
limitations, stated in the README: the app needs HTTPS outside `localhost` (cross-tab refresh
locking), Firefox and Safari ignore the fullscreen restriction so their native fullscreen shows no
watermark, and the app and API must share a site for the refresh cookie to work.

### F10. Billing (Paddle sandbox) (done)
Plans as data with limits (storage GB, transcode minutes/month, seats, active links,
max upload size, leak tracing), enforced in media-service with clear UI errors. Usage
counters per company per month. Paddle checkout and subscriptions, webhook endpoint
with signature verification and idempotency, states (trialing, active, past due,
cancelled), plan changes, invoices view. Multi-currency prices; Paddle handles tax/VAT
as merchant of record. No real payments this round. Write down (as a note, not code)
what Paddle needs before accepting live payments, with links.

Done (details in [`auth/AUTH_README.md`](../auth/AUTH_README.md#billing-f10) and [`media-service/MEDIA_README.md`](../media-service/MEDIA_README.md#plan-limits-f10), decisions in [ADR 0010](adr/0010-billing-entitlements-and-paddle.md)). Plans are rows in auth with placeholder limits and prices. `companies.plan` changes only after a webhook has been applied. Plan limits reach media-service in the access token (`ent`), so no service-to-service secret is needed; a plan change reaches other sessions within 10 minutes. Seats are enforced in auth. Storage, transcode minutes per UTC month and active links are enforced in media-service, under a per-company lock. Paddle is called over REST with httpx, because the official SDK is synchronous. Webhook signatures are checked with the standard library, events are stored by id in the same transaction as their effect, and out-of-order snapshots are ignored. Without Paddle credentials, billing runs in a simulated mode that sends signed, Paddle-shaped events to the real webhook endpoint through the gateway, so development and CI run offline. Settings refuse live keys, so no live payment is possible. The tests cover the signature check and settings, webhooks (including concurrent duplicates and a forged company), the simulated provider end to end, the Paddle client against a mock transport, seats (including concurrent invitations), media limits (including concurrent uploads), the frontend limit messages, and a Playwright journey for a Company B user: subscribe to Pro, switch to Business with a preview, cancel at period end, keep the plan, see the invoice, and return to Free. Differences from the plan: the webhook IP allowlist and the replay command were not built; seats are shown on the billing endpoint, not on the company endpoint; the users page does not disable invitations at the seat limit, the server refuses them and the page shows why; the Paddle origins in the Content-Security-Policy are not yet checked in a browser. A code review then led to fixes: the real provider became the default (simulated mode can complete checkouts without paying), paused subscriptions can be resumed or ended, cancelling works while past due, checkouts and webhooks lock the company row (no double subscription from two tabs, no lost plan update), only configured prices grant a plan, webhook bodies are capped while reading, a seat-limited magic link stays usable, unfinished uploads keep their storage reservation for a day, and the plan page no longer gets stuck when a poll fails. Not done: no manual checkout has been run against a real Paddle sandbox account (the steps are in the auth README); no reconciliation job against Paddle's API (F13); live payments (what they need is in [`docs/PADDLE_GO_LIVE.md`](PADDLE_GO_LIVE.md)).

### F11. Observability
Request ids end to end, structured logs everywhere, Prometheus metrics (per-route
rate/latency, transcode queue depth and duration, failures), OpenTelemetry tracing
only if it fits cleanly, optional Grafana dashboard in compose.

Done (details in [`docs/OBSERVABILITY.md`](OBSERVABILITY.md), decisions in [ADR 0011](adr/0011-observability.md)). Every service writes JSON lines, and every request has an id that is returned in the `X-Request-Id` header and in error bodies. The id is stored with each outbox row, sent as the Kafka header `request-id`, copied onto the processor's events and logged by media-worker, so `make trace ID=<id>` shows one upload across all services. Each service serves Prometheus metrics on port 9464, which is never published or routed by the gateway. The HTTP histogram has the same name and labels in all three HTTP services, and a test in each service checks that no metric uses an identifying label. Prometheus and Grafana run under the `observability` profile (`make obs-up`): one dashboard, nine alert rules (five with unit tests), and CI checks the config, the rules and the dashboard. The compose smoke test also checks every scrape target, a ready transcode job and the request-id trail. Differences from the plan: no OpenTelemetry tracing (its instrumentation for the Kafka client is missing and a collector adds hundreds of MB; the request-id and `traceparent` seams are in place, see ADR 0011), and no Alertmanager. Found and fixed on the way: gateway logs contained playback tokens, and unhandled errors in auth and the gateway answered without a request id. Verified: one upload's request id appears in the gateway, media-service, video-processor and media-worker logs. Numbers: tests are auth 222, gateway 98, media-service 51 unit and 96 integration, video-processor 50, frontend 41 unit and 3 Playwright end-to-end. Memory with the profile (docker stats, 2026-12-03, after one end-to-end run): Prometheus 42 MiB and Grafana 281 MiB, about 320 MiB together. The app services that serve metrics use 67 to 114 MiB each.

### F12. Security hardening
Security headers, strict CORS, input limits, dependency scanning in CI, non-root
minimal images, `docs/THREAT_MODEL.md` (assets, trust boundaries, top threats,
mitigations, out of scope, including: the watermark is a deterrent, DRM is out of
scope). Re-run the cross-tenant suite.

Done (details in [`docs/THREAT_MODEL.md`](THREAT_MODEL.md), decisions in [ADR 0012](adr/0012-dependency-scanning-and-image-hardening.md)).
What was delivered:
- **Dependencies patched.** PyJWT and certifi in the gateway; PyJWT, Authlib, joserfc, dnspython and
  certifi in auth. The versions are at least two weeks old, under the project rule. cross-spawn in
  media-service is not updated yet (see the follow-ups).
- **Security headers.** The gateway sets one header set on every response, including errors and
  preflights, and drops upstream copies. media-service's helmet matches it, without HSTS. The frontend
  CSP gained `object-src 'none'` and `base-uri 'none'`, and the app sends COOP and CORP.
  `style-src 'unsafe-inline'` stays until the Paddle overlay has been checked in a sandbox browser.
- **CORS and CSRF origins** are validated at start-up: exact origins only. The gateway's CORS allows
  only the methods and headers the app uses.
- **Input limits.** Gateway: 431, 414, 413, 411 and 415 responses, 400 for a request with both Content-Length and Transfer-Encoding or a body that does not match its Content-Length, and a 32 KiB h11 buffer. Auth: a
  64 KiB body cap, and bounds on path and query parameters. media-service: a 64 KiB JSON limit, server
  timeouts, and share lists capped at 500.
- **Processor.** ffprobe and ffmpeg accept only local files and the mov and matroska demuxers. Caps on
  dimensions, streams and frame rate. Downloads stop at the declared size. Container limits: 3 GiB of
  memory and 256 pids.
- **Images.** Pinned by version and digest, OS packages upgraded, package managers removed from the
  runtime images, non-root users, read-only containers with `cap_drop: ALL` and `no-new-privileges`.
  One SeaweedFS identity per service; the shared Admin identity is removed.
- **Ports.** Published dev ports bind to `127.0.0.1` unless `BIND_HOST` is set.
- **CI.** Actions are pinned by commit SHA and CI images by digest. `security.yml` runs Trivy 0.76.2
  as a digest-pinned image (not `trivy-action`), with the gate and report in ADR 0012. A red run on
  `main` is the notification. `make scan` runs the same gates locally.

Bugs found and fixed:
- **SSRF through a tenant's OIDC issuer.** A company admin could make auth fetch any URL, internal ones
  included. IdP URLs (issuer, discovery and JWKS and token endpoints) now must be https to public
  addresses, except operator-mapped rewrites (dev Keycloak). A refused URL answers 400 `idp_not_allowed`.
- **Share-code attempt race.** 20 parallel wrong guesses got 12 through a limit of 5. An attempt is now
  reserved atomically, so exactly 5 get through.
- **Entitlements failed open.** A token without `ent` skipped the storage, minutes and link checks. Auth
  now always issues `ent` (falling back to the free plan's limits and logging an error), and
  media-service refuses a token without a valid `ent` (401 `invalid_token`).
- **Wildcard CORS.** A `*` origin with credentials echoed back any origin. Origins are validated at start-up.
- **Dev services on the LAN.** Keycloak, Mailpit, S3, the gateway and the app were published on all
  interfaces.
- **Unbounded inputs.** No body limit on auth or the gateway. User ids were unbounded against an int32
  column. Callback parameters, share lists and company user lists had no limit.
- **Fixable findings in the processor image.** FFmpeg 8.1.3 had one critical and 16 high findings. The
  image now has none, apart from the excepted tar advisories.

Tenancy suites (`make test-tenancy`): media-service's `tests/tenancy.int.test.ts` has 18 tests (10
id-route cases, lists and usage, and a coverage test that fails when a new `:param` route has no case);
auth's `tests/test_tenancy_integration.py` has 9. The e2e journey's step 8 calls nine routes through the
gateway with Company B's token. Test totals after F12: auth 298, gateway 141, media-service integration
116 (18 of them cross-tenant), video-processor 64, and e2e 3 of 3 against the hardened stack.

Follow-ups, with dates:
- cross-spawn in media-service: done on 2026-12-18 (7.1.2), its exceptions are gone.
- Trivy 0.77.0 (released 2026-12-01) on or after 2026-12-15.
- The 20 node-tar exceptions (two more were added on 2026-12-18, GHSA-343g-5v7x-x325 and GHSA-5qxq-cgm8-6j7r) expire 2027-03-01, or sooner if `@confluentinc/kafka-javascript` allows tar 8.
- Grafana to 13.3.2, and Prometheus to its next patch release, on or after 2026-12-08 (ADR 0011).

Deferred, not F12: HSTS and `upgrade-insecure-requests` (deploy, at the TLS edge; `HSTS_SECONDS` is 0 in
dev); removing `style-src 'unsafe-inline'` after the Paddle check; DNS rebinding in the OIDC guard;
authentication for Redis and Kafka; per-company storage keys; egress filtering; and the F13 items (no
`--reload` or seed in the auth image, uvicorn workers and `--limit-concurrency`, secrets as files). The full list is in
[`docs/THREAT_MODEL.md`](THREAT_MODEL.md), section 7.

### F13. Production readiness (still local)
Status: nearly done. On `main` locally, not yet pushed to `origin`. The production stack runs on
this machine only; it has never run on a VM. Done:
- Production Dockerfiles. Auth has a `dev` and a `runtime` target, so the prod image has no seed and no `--reload`. Migrations run as one-shot jobs.
- `docker-compose.prod.yml`: secrets as files through `NAME_FILE`, generated by `scripts/prod-secrets.sh`; Redis ACL password; no host ports for databases, Redis or Kafka; read-only non-root containers; Keycloak and Mailpit on loopback only; Paddle API key and client token settings; SeaweedFS bucket init retries.
- `NAME_FILE` loading in all four services. Only named variables are read, and empty secret files are refused.
- Gateway concurrency limit and graceful shutdown.
- `scripts/backup-db.sh` and `scripts/restore-db.sh`. Backups are built in a temp folder and checksums are required. A live restore checks the dump in a scratch database, then recreates the database and restarts the services. If the live step fails after the database was emptied, the services stay stopped on purpose.
- Prod smoke test in CI, with a restore drill. It also checks that rate limiting is active. It covers all services.
- Billing reconciliation job, every 6 h (ADR 0014). It repairs through the webhook path, retries repairs that did not apply, takes the company lock, and skips unreadable provider subscriptions and reports them.
- OpenAPI specs with drift tests for all three HTTP services (auth, api-gateway, media-service), regenerated with `make openapi`. Auth's docs routes are off.
- Demo seed: `scripts/seed-demo.py` (`make demo-seed` for dev, `make prod-seed` for the production stack). It creates the two demo companies and uploads sample videos through the API. Verified: 4 videos transcoded and 2 share emails sent through the real API.
- Load test: `loadtest/run.py` (`make loadtest`, which needs `make prod-up prod-seed`). Its measured numbers are in `docs/RESUME_FACTS.md`.
- Caddy edge profile `edge` (`make prod-edge-up`): automatic HTTPS for three hostnames, in front of the frontend, the gateway and object storage. Checklist in `docs/DEPLOY_NOTES.md`.
- Signing key and KEK rotation settings in the production compose file (`JWT_PREVIOUS_PUBLIC_KEY_PATHS`, `SECRETS_ACTIVE_KEK`), with the steps in `docs/RUNBOOK.md`.
- `docs/ARCHITECTURE.md`, `docs/RUNBOOK.md`, `docs/DEPLOY_NOTES.md`, and ADRs 0013 (production stack) and 0014 (billing reconciliation).
- Measured numbers in `docs/RESUME_FACTS.md`: load test, test counts, and the number of services.

Left:
- One real run on a VM with a domain. Not done; deploying is a later round. `docs/DEPLOY_NOTES.md` is still an untested checklist.
- The Playwright journey was not run by hand against the production stack in this pass (the prod-smoke workflow includes it).
- A real Paddle sandbox run of the billing flow and of the reconciliation job. Not done.

Warning: the prod stack defaults to `BILLING_PROVIDER=fake`, which lets any company admin finish a checkout without paying. Do not expose it to anyone else.

Do not deploy yet. The first deploy is a later round, and it starts with the VM run above.

### Definition of done for this round
- `make up` starts everything; `make test` passes; CI green on `main`.
- A new company can onboard, verify its domain, connect its IdP, invite users, upload,
  transcode to multi-bitrate HLS, watch securely, and share a link with an outside
  recipient; another company cannot see any of it.
- A company can subscribe to a paid plan in sandbox; limits change; webhooks are
  verified and idempotent.
- `docs/` has ADRs, architecture, threat model, runbook, deploy notes, and
  `docs/RESUME_FACTS.md` with measured numbers only (test counts, transcode speed,
  latency of key endpoints under a small load test, number of services), each linked
  to how it was measured.

## 4. Known bugs and gaps

Found in a full review of both codebases on 2026-11-27. Tick them off as they are fixed.
"Where" is the feature that fixes it.

### Auth
- [x] **SSO callback can never succeed** (F2). `auth_service.py` passes the raw JWKS dict to
  `joserfc.jwt.decode`, which raises `ValueError("Invalid key")` (returned as 404); then
  `claims.validate()` doesn't exist on joserfc's `Token`. Unit tests mock both calls. Fix:
  import the JWKS as a `KeySet`, validate `iss`, `aud`, `exp` with a claims registry, add
  nonce and PKCE, require `email_verified`, key users by `(issuer, sub)`. Marked `KNOWN BUG` in the code.
- [x] IdP HTTP errors (token endpoint, discovery) surface as 500; discovery and JWKS are
  fetched on every login with no caching or timeout (F2).
- [x] Callback returns JSON to the browser instead of redirecting to the app; cookies lack
  `Secure`; `oauth_state` cookie never cleared; no logout; refresh doesn't check the user is active (F3a).
- [x] HS256 shared secret signs access and refresh tokens (F3a, ADR 0002).
- [x] Dev Keycloak users get a new random id (`sub`) whenever the container is recreated, which
  locks them out once their account is linked to the old one (fixed ids in the realm imports, F3a).
- [x] `oidc_client_secret` stored in plain text (F8). Envelope-encrypted; the migration encrypts existing rows.
- [x] `login-init` 404 reveals which email domains are customers (F8, minor). Same answer for every non-SSO address; the email says the rest.
- [x] Integration tests use `create_all`/`drop_all`, so they don't test migrations (CI does run them up/down/up) (F2).
- [x] `users.manager_id` and `is_master_account` are unused; no role column (F8).
- [x] Compose uses an `extra_hosts: localhost` hack so the issuer URL works in the container;
  replace with `KC_HOSTNAME` plus a backchannel URL (F3b, with moving the callback behind the gateway).
- [x] Docker image runs the seed and `--reload` on every start (F13: the `runtime` target has neither; the dev target keeps them).

### API gateway (F3b, except where marked)
- [x] **Shared HTTP client kept a cookie jar**: the refresh cookie auth set for one visitor was sent
  upstream with every later request, so a visitor with no cookie got the last signed-in user's
  session (F9). Fixed in `api-gateway/app/proxy.py` with a cookie jar that stores nothing; regression
  tests in `api-gateway/tests/test_gateway.py`, and compose-smoke checks that `/auth/refresh` without
  a cookie answers 401.
- [x] New HTTP client per request; default 5 s timeout; slow upstreams give 500 not 504, down upstreams 500 not 502.
- [x] Buffers whole request and response bodies.
- [x] Collapses multiple `Set-Cookie` headers into one.
- [x] Forwards `content-encoding` after httpx decompressed the body.
- [x] CORS preflight `OPTIONS` gets 401.
- [x] Redis down → every request 500.
- [x] Single upstream; downstream identity-header trust model (replaced by ADR 0002).
- [x] Duplicate `date`/`server` response headers.
- [x] **Gateway logs contained playback tokens** (uvicorn access log and the relay warning) (F11).

### media-service / StreamFlow backend (F2 where marked, rest F4; the old backend is deleted)
- [x] Full bearer token written to logs (`middleware/auth.ts`) (F2).
- [x] A `PrismaClient` per file (3 pools) (F2).
- [x] JWT check has no `iss`/`aud` validation (removed in F4).
- [x] `upload/complete` trusts a client-supplied `fileKey`; storage key never saved; no size or content-type limit (F4).
- [x] JIT user upsert on every request, everyone becomes `creator`, global unique email (removed in F4).
- [x] `Dockerfile.prod` fetches unpinned `prisma`/`tsx` at build/run time; port 3000 vs 3001 mismatch (F4).
- [x] Debug endpoint `/api/test`; hot-reloaded `config.json` whose values are unused (F4).
- [x] 3 high npm advisories via the Prisma CLI's `effect` dependency (GHSA-7589-6fvf-x4pw); recheck in F4. Fixed with an npm override to `effect@3.22.5`; drop it once Prisma ships a patched version.

### video-processor (F2 where marked, rest F5/F6)
- [x] Reads `process.env.DATABASE_URL_None` (typo) (F2).
- [x] Writes a hard-coded `http://localhost:9000/...` HLS URL (F2). Now writes the playlist's storage key; the column is still named `hls_url` until F4 replaces the schema (rename it to a key column then).
- [x] `Dockerfile.prod` runs `node src/index.js`, which doesn't exist (no build step); `/app/temp` not writable as `node` (F2).
- [x] Env var names differ from the backend, with silent defaults (`admin`/`password`, wrong bucket names) (F2).
- [x] Not in compose (F5: it consumes the old Debezium topic until the outbox exists).
- [x] Errors swallowed and offset committed: failed videos stay `uploaded` forever; no retries, DLQ or idempotency (F5).
- [x] Rebuilds the raw object key from the title (breaks when titles are editable) (F4/F5). Uses `raw_key` and `hls_prefix` from `video.uploaded`.
- [x] Only SIGINT handled; Docker sends SIGTERM (F5).
- [x] Long transcodes exceed the KafkaJS session timeout → rebalances and duplicate work (F5).
- [x] `baseline` profile at level 3.0 is too low for 720p; upscales small sources (F6). Fixed in F5's rewrite: Main profile, never upscaled.
- [x] `fluent-ffmpeg` deprecated; both `ffmpeg-static` and system ffmpeg bundled (F5).
- [x] KafkaJS unmaintained since Feb 2023 (F5: switch client).

### frontend (old StreamFlow app, deleted in F9)
The old app was deleted when the new one landed in F9. The items below no longer apply.
- `npm run build` failed with 8 TypeScript errors (imports from `./contexts/`, undefined `initializeApp()`,
  type-only imports, wrong props in `DashboardPage` and `VideoWatchPage`).
- `/api/config` gave the browser `http://keycloak:8080` (container hostname).
- Vite proxy targeted `localhost` inside the container.
- Pages (Landing, Dashboard, Watch, Profile) were not wired into `App.tsx`, and the Keycloak token was never refreshed.
- Public HLS bucket in the old setup (buckets are private by design since F4; playback in F7).

### Already fixed
- [x] media-postgres port clash and shared volume (F0).
- [x] Committed `media-service/dist/` and `strict-ssl=false` in `.npmrc` (F0).
- [x] Unpinned images; MinIO replaced by SeaweedFS since MinIO no longer publishes images (F0, F1).
- [x] No secret scanning (gitleaks in CI and pre-commit, F0).

## 5. How we work

### Git
- Work in this repository only. StreamFlow (https://github.com/HiteshGhanchi/StreamFlow)
  is a read-only source; never push to it.
- **No pull requests.** When a feature or a bug fix is done and `make lint` and
  `make test` pass locally, commit and push straight to `main`. CI runs on every push.
  Keep history linear (no merge commits).
- Commit messages: **one line, past tense, plain words, no prefix, no body, no trailers**.
  Examples: "Added Dockerfile and .dockerignore to the auth module",
  "Fixed media-postgres port and volume in compose". No co-author lines and no mention
  of AI or tools anywhere in commits or files.
- Several small commits per feature are better than one large one (for example one per bug in F2).
- Pushing: the `origin` remote is HTTPS. If your machine has no GitHub HTTPS login,
  push over SSH: `git push git@github.com:HiteshGhanchi/SecureStream.git main`.
- Never commit secrets, `.env` files, build output or `node_modules`. Only `.env.example`
  files. Install the hooks once with `make hooks` (gitleaks, ruff, whitespace).

### Engineering rules
- Each service: typed config validated at start-up, structured JSON logs with a request
  id, `/health` and `/ready`, unit tests, integration tests against real Postgres/Redis/
  Kafka via compose, lint and type check in CI.
- Database changes only through migrations (Alembic in `auth/`, Prisma Migrate in `media-service/`).
- Every row of tenant data carries `company_id` and every query filters by it. Write
  tests that try to read another company's data and must fail.
- Prefer boring, well-known libraries. Check current versions and docs before adding
  anything; cite sources in ADRs. Pin image tags (never `latest`).
- Record decisions in `docs/adr/` (one short file each: context, options, decision,
  consequences). Update this roadmap when a feature finishes or a plan changes.
- Be direct: if a planned item turns out wrong or not worth it, say so and write down why.

### Setting up on a new machine
```bash
git clone git@github.com:HiteshGhanchi/SecureStream.git && cd SecureStream
make setup          # Python virtualenvs + npm install
make up             # starts the stack, waits for every healthcheck
make lint && make test
```
Needs Docker with Compose v2, Python 3.12, Node 22+, `make`. If `python3` is not 3.12, run
`make setup PYTHON=python3.12`. If a host port is taken
(for example a local Postgres on 5432), override it: `AUTH_DB_PORT=55432 make up` and
`make test AUTH_DB_PORT=55432` (all overridable ports are in `.env.example`).

### Decisions already made
- Product: secure video links (ADR 0001). Name: SecureStream (check trademark before selling).
- Payments: Paddle, sandbox only this round. Dev compose and the tests simulate billing (`BILLING_PROVIDER=fake`); the code default is the real provider (ADR 0010).
- Entitlements: plan limits travel in the access token (`ent` claim), not through an internal auth endpoint (ADR 0010).
- Events: Kafka, via outbox + relay; Debezium dropped.
- StreamFlow import: plain copy with a provenance note (no history).
- Dev object storage: SeaweedFS.
- TypeScript 6 in `media-service` (typescript-eslint does not support TS 7 yet).

### Still open
- Plan prices (placeholders today), currencies (USD base), trial length, dunning policy, and flat tiers or per-seat pricing. The owner decides these before live; the list is in [`PADDLE_GO_LIVE.md`](PADDLE_GO_LIVE.md), section 3.
- Whether to keep Kafka in the cloud round or swap to a managed queue / Postgres (decide in the deploy round; code stays behind an interface).
