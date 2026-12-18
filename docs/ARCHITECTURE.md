# Architecture

How the parts of SecureStream fit together, what each one owns, and what it trusts. The commands
are in [RUNBOOK.md](RUNBOOK.md), the reasons for the choices are in the [ADRs](adr/), and the
threats and accepted risks are in [THREAT_MODEL.md](THREAT_MODEL.md). Current as of 2026-12-18.

## 1. What the system is

SecureStream sends confidential video through secure links. A company's senders sign in with the
company's own identity provider (OIDC, routed by email domain) and upload video. The video is
transcoded to an adaptive HLS stream. A sender shares a video with an outside recipient through a
personal link: the recipient verifies an emailed one-time code and watches with a moving
watermark. Playback tokens and segment URLs are short-lived, and the storage buckets are private.
Plans and limits are paid through Paddle in sandbox mode. Leak tracing is not built (section 8).

## 2. Diagram

Solid arrows are normal traffic. Dotted arrows are the optional Caddy edge (prod only). Keycloak and
Mailpit are stand-ins for a real identity provider and mail relay, and Paddle is external.

```mermaid
flowchart LR
  BR["Browser (sender or recipient)"]
  subgraph EDGE["Public edge"]
    CADDY["Caddy (prod edge, optional)"]
    FE["frontend: nginx serving the SPA"]
  end
  subgraph NET["Compose network"]
    GW["api-gateway :8001"]
    AUTH["auth :8000"]
    MS["media-service :8002"]
    MW["media-worker"]
    VP["video-processor (FFmpeg)"]
    K[("Kafka")]
    APG[("auth-postgres")]
    MPG[("media-postgres")]
    RD[("Redis")]
    S3[("SeaweedFS S3 :8333")]
  end
  KC["Keycloak (stand-in IdP)"]
  MP["Mailpit (stand-in SMTP)"]
  PD["Paddle (sandbox)"]
  subgraph OBS["observability profile"]
    PROM["Prometheus"] --> GRAF["Grafana"]
  end

  BR -.-> CADDY
  CADDY -.-> FE
  CADDY -.-> GW
  BR -- "HTTP: app files" --> FE
  BR -- "HTTP JSON with Bearer token" --> GW
  BR -- "presigned POST and GET: upload bytes, HLS segments" --> S3
  GW -- "HTTP: forwards the user's token" --> AUTH
  GW -- "HTTP: forwards the user's token" --> MS
  GW -- "Redis: rate-limit counters" --> RD
  GW -- "JWKS: public signing keys" --> AUTH
  MS -- "JWKS: public signing keys" --> AUTH
  AUTH -- "OIDC: discovery, code exchange, IdP JWKS" --> KC
  AUTH -- "REST (httpx): checkouts, subscriptions" --> PD
  PD -- "HTTP webhook, HMAC signed, through the gateway" --> GW
  AUTH -- "SMTP: magic links" --> MP
  MS -- "SMTP: invitations and one-time codes" --> MP
  AUTH -- "SQL" --> APG
  MS -- "SQL, outbox row in the same transaction" --> MPG
  MW -- "SQL: relay reads outbox, results applied" --> MPG
  MW -- "outbox events to Kafka" --> K
  K -- "video.uploaded" --> VP
  VP -- "video.processing, ready, failed, dlq" --> K
  K -- "processor results to media-worker" --> MW
  MS -- "signs presigned URLs, reads object size" --> S3
  VP -- "reads raw upload, writes HLS renditions" --> S3
  PROM -- "scrape :9464" --> GW & AUTH & MS & MW & VP
```

The gateway, the frontend and object storage listen on the host address `BIND_HOST`. In dev, the
databases, Redis, Kafka, Keycloak, Mailpit and the metrics stack bind to 127.0.0.1. In prod, the databases,
Redis and Kafka publish nothing, and Keycloak, Mailpit and the metrics stack stay on loopback. The
services themselves (auth, media-service, the workers and the processor) are reachable only on the compose network.

## 3. Services

| Service | Role | Language | Port | Owns | Trusts |
|---|---|---|---|---|---|
| frontend | React app (Vite build) served by nginx | TypeScript, nginx | 8080 in the container; 5173 on the host | nothing (static files) | nothing on the server side; its CSP limits what the page loads |
| api-gateway | Single API entry. Routes `/auth/*` and `/api/media/*`, verifies tokens, rate limits, request ids | Python (FastAPI) | 8001 on the host (`BIND_HOST`); 9464 metrics | Redis rate-limit counters only | auth's JWKS for token keys; never identity headers from a client |
| auth | Companies, users, SSO, sessions, roles, onboarding, seats, billing | Python (FastAPI, SQLAlchemy, Alembic) | 8000 (not published); 9464 metrics | auth-postgres: companies, users, refresh and magic-link tokens (hashed), IdP settings (client secret encrypted), plans, subscriptions, invoices, webhook events. The signing key | IdP ID tokens after checks; Paddle webhooks by HMAC signature; the Origin header on cookie endpoints |
| media-service | Videos, uploads, library, share links, playback, heartbeats | TypeScript (Express 5, Prisma) | 8002 (not published); 9464 metrics | media-postgres: videos, outbox, processed events, share links, share codes (HMAC), playback sessions, monthly usage | auth's tokens by JWKS (audience `media-service`, plan limits in the `ent` claim); processor results only after a key-prefix check |
| media-worker | Same image as media-service. Runs the outbox relay and the results consumer | TypeScript | 9464 metrics only | no tables of its own; writes to media-postgres | the same as media-service; Kafka gives order, not trust |
| video-processor | Turns an upload into the HLS ladder, a poster and a thumbnail | TypeScript, FFmpeg | 9464 metrics only; no HTTP API | nothing persistent (a temp volume, cleared at start) | Kafka messages (the broker has no authentication); the uploaded file is treated as hostile input |
| Kafka | Event bus, one KRaft broker | Apache Kafka 4.3.2 | 9094 inside; 9092 on the host in dev only | seven topics: `video.uploaded`, `video.processing`, `video.ready`, `video.failed`, `video.deleted`, `video.dlq`, `playback.events` | nothing: no authentication (accepted risk) |
| auth-postgres | auth's database | PostgreSQL 18.7 | 5432 (host 127.0.0.1 in dev) | database `securestream_auth` | n/a |
| media-postgres | media's database | PostgreSQL 18.7 | 5432 (host 127.0.0.1:5433 in dev) | database `mediastream_db` | n/a |
| Redis | Rate-limit counters | Redis 7.4 | 6379 (host 127.0.0.1 in dev) | counters only | n/a (prod: ACL, the gateway's user only) |
| SeaweedFS | S3-compatible object storage | SeaweedFS 4.53 | 8333 (S3 API) | buckets `securestream-raw` (uploads) and `securestream-media` (HLS, posters, thumbnails); both private | presigned signatures; one identity per service |
| Caddy | HTTPS for three hostnames (prod only, profile `edge`) | Caddy 2.10 | 80, 443 | certificates (`caddy_data`) | nothing |
| Keycloak | Stand-in tenant IdP with demo realms. Not a production IdP | Keycloak 26.8.1 | 8080 (loopback) | demo users | n/a |
| Mailpit | Stand-in SMTP relay. Catches all mail in one inbox | Mailpit v1.34.0 | 1025 SMTP inside; 8025 inbox (loopback in prod) | captured mail | n/a |
| Prometheus, Grafana | Metrics and dashboard (optional, profile `observability`) | Prometheus 3.16, Grafana 13.3.2 | 127.0.0.1:9090, 127.0.0.1:3000 | 3 days of metrics | scrape port 9464 of each service |

## 4. Key flows

### 4.1 Sign in with SSO

1. The user enters a work email on `/login`. The app calls `POST /auth/login-init` through the gateway.
2. For a verified company with SSO connected, auth answers `method: sso` with the IdP's redirect URL,
   and sets an `oauth_state` cookie (state, nonce, PKCE verifier; 10 minutes). Any other address gets
   `method: email`, and a magic link is mailed where the address may use one.
3. The browser goes to the company's IdP and signs in there.
4. The IdP redirects to `GET /auth/callback` on the gateway, which forwards it to auth. Auth compares
   the `state` value before it makes any database or IdP call.
5. Auth exchanges the code at the IdP's token endpoint with the PKCE verifier. It checks the ID token
   against the IdP's JWKS (signature, `iss`, `aud`, `azp`, `exp`, `iat`, `nonce`, `email_verified`),
   checks that the email domain belongs to the company, and finds or creates the user by
   `(company, issuer, sub)`.
6. Auth stores a refresh token (only its hash is kept) and sets it as an httpOnly, `SameSite=Strict`
   cookie. It answers with a 303 redirect to the app. No token appears in a URL.
7. The app calls `POST /auth/refresh` and gets an access token (RS256 JWT, 10 minutes). It keeps the
   token in memory and sends it as `Authorization: Bearer` on every later call.

Magic-link sign-in ends the same way: the app posts the link's token to `POST /auth/magic-link/consume`,
and the session starts as in step 6.

### 4.2 Upload and transcode

1. The app calls `POST /api/media/videos/uploads` with the file name, type and size. Media creates the
   video in status `pending_upload` and returns a presigned POST. The policy pins the storage key
   (`raw/<company_id>/<video_id>`), the content type and the size.
2. The browser POSTs the file straight to SeaweedFS, bucket `securestream-raw`. Video bytes never pass
   through the API.
3. The app calls `POST /api/media/videos/:id/upload-complete`. Media reads the stored object's size
   and type. In one transaction it sets the video to `uploaded` and writes a `video.uploaded` row to
   the outbox, with the request id. A repeated call emits nothing.
4. media-worker's relay claims unpublished outbox rows (`FOR UPDATE SKIP LOCKED`) and publishes each to
   its topic, keyed by video id. The Kafka headers are `event-id`, `event-type`, `event-version` and
   `request-id`. The row is marked published after the send. Delivery is at least once.
5. video-processor (consumer group `video-processor`) takes the job. It publishes `video.processing`,
   downloads the raw object, probes it with ffprobe, and runs one FFmpeg pass for the ladder (360p,
   720p, 1080p, never upscaled). It also makes the poster and the thumbnail.
6. It uploads the renditions under `hls/<company_id>/<video_id>/` in `securestream-media`, and writes
   `master.m3u8` last. The processor has no database access.
7. The processor publishes `video.ready`. A permanent problem (not a video, too long, source gone)
   publishes `video.failed` at once. Other errors are retried with backoff, then `video.failed` and
   `video.dlq`.
8. media-worker's results consumer (group `media-service`) applies each event in one transaction with
   its id recorded, so a repeat changes nothing. It rejects any key outside the video's own prefix.
   The status moves `uploaded`, `processing`, then `ready` or `failed`. The library polls until it
   sees `ready`.

### 4.3 Share and watch

1. The sender calls `POST /api/media/videos/:id/shares` with one or more recipient addresses and,
   optionally, an expiry and a view limit. Each address gets its own link (a 12-character slug), and
   an invitation is mailed. A failed mail still leaves the link in place.
2. The recipient opens `/s/:slug`. `GET /api/media/share/:slug` returns the link's status and a
   masked address, but no title and no poster.
3. The recipient asks for a code (`POST /api/media/share/:slug/code`). Media mails a 6-digit code,
   valid 10 minutes, and allows 5 wrong tries per code.
4. `POST /api/media/share/:slug/verify` with the code returns a viewer token for this link only
   (4 hours, never past the link's expiry).
5. `POST /api/media/share/:slug/playback` with the viewer token opens a playback session. The answer
   holds the playlist URL (with a 5-minute playback token in its path), the heartbeat URL, and the
   watermark text (the recipient's email). A view counts once per viewer in a 30-minute window.
6. The player fetches `master.m3u8` and the rendition playlists. Every request checks the video and
   the link again: a revoked, expired or used-up link gets 403 at once. Media rewrites each segment
   line to a presigned GET URL valid for 10 minutes, and hls.js fetches the segments from SeaweedFS.
   Segment URLs already handed out stay valid until they expire.
7. The page draws the watermark (email and current time) over the frame, with no download control,
   and sends heartbeats to `POST /api/media/playback/:token/heartbeat`. Each heartbeat updates the
   session (furthest position, seconds watched) and goes through the outbox to `playback.events`.
8. When the playback token or a segment URL expires, the player starts playback again. A sender or
   a company member uses the same path with the access token at `POST /api/media/videos/:id/playback`.

## 5. Tenancy and trust model

- **`company_id` on every tenant row.** Every media-service table has it except `processed_events`,
  which holds event ids only. auth's tenant tables (users, IdP settings, billing) have it too. The
  `plans` table is a global catalog and has no company.
- **Every query filters by company.** The company comes from the verified token (`cid`), never from a
  request body or a header.
- **Every service verifies the token itself.** The gateway and media-service check the RS256 signature
  against auth's JWKS, and check `iss`, `aud`, `exp` and the token type (`at+jwt`). auth checks its own
  tokens with its own keys. Only RS256 is accepted. Nothing is trusted just because another service sent it.
- **The gateway drops identity headers.** Client headers such as `X-User-*`, `X-Company-*`,
  `X-Auth-*` and `X-Tenant-*` are removed. The gateway adds none of its own, so no service has an
  identity header to trust.
- **Another company's data answers 404.** A foreign id and a missing id get the same 404 and change
  nothing. The cross-tenant suites check this: media-service `tests/tenancy.int.test.ts` (18 tests),
  auth `tests/test_tenancy_integration.py` (9 tests), and step 8 of the Playwright journey.
- **Storage access is per service and per object.** Each service has its own SeaweedFS identity.
  media-service reads and writes both buckets. video-processor reads raw uploads and writes renditions
  only. Viewers get presigned URLs for segments, posters and thumbnails, never for the raw upload.
- **Known gaps.** A storage identity is per service, not per company. Redis and Kafka have no
  authentication. The services can be reached on the compose network without the gateway, though
  their own token checks still apply. See [THREAT_MODEL.md](THREAT_MODEL.md) section 7.

## 6. Security controls

The full threat analysis (STRIDE per trust boundary, assets, accepted risks) is in
[THREAT_MODEL.md](THREAT_MODEL.md). This table lists the controls and where each is checked.

| Control | Where | How it is checked |
|---|---|---|
| RS256 access tokens, JWKS, `typ: at+jwt`, `aud` and `iss` checks | auth, api-gateway, media-service | tests in each service; ADR 0002 |
| Refresh tokens hashed, rotated on use, reuse ends the session | auth | auth tests (refresh and reuse) |
| OIDC state, nonce and PKCE; `email_verified` required; users keyed by `(issuer, sub)` | auth | `auth/tests` (ID-token and callback tests) |
| SSRF guard on tenant IdP URLs: https and public addresses only | auth | `auth/tests/test_oidc_provider.py` (offline) |
| IdP client secrets envelope-encrypted, bound to the company | auth | `auth/tests`; `rotate_secrets.py` for KEK changes |
| Identity headers dropped; dot segments refused; size limits (431, 414, 413, 411, 415, 400) | api-gateway | `api-gateway/tests/test_headers.py`, `test_limits.py` |
| Rate limits per user, company and IP by plan; fail open without Redis | api-gateway | ADR 0007; `RateLimitFailingOpen` alert |
| Presigned POST pins key, type and size; buckets private; segment URLs 10 min | media-service, SeaweedFS | media-service integration tests; THREAT_MODEL TB2 |
| Playback token 5 min; viewer token 4 h; share code 6 digits, 5 tries, atomic | media-service | `media-service/tests/playback.int.test.ts` |
| Playlists re-check the link on every request; revoked gives 403 | media-service | media-service integration tests |
| Paddle webhooks: HMAC check, 60 s tolerance, stored by event id, applied once | auth | `auth/tests/test_billing_*` (signature, duplicates, forged company) |
| Result events checked against the video's own key prefix | media-worker | media-service tests |
| Processor: ffprobe and ffmpeg accept only local files and mov or matroska; caps on size, streams and frame rate | video-processor | `video-processor/tests/media.test.ts`, `ffmpeg.test.ts` |
| Containers: non-root, read-only root, `cap_drop: ALL`, `no-new-privileges`, pinned by digest | all app images | compose smoke test; `make scan` |
| Image and dependency scan gate (fixable HIGH and CRITICAL) | CI | `.github/workflows/security.yml`; ADR 0012 |
| Production secrets as files; Redis ACL; no host ports for databases, Redis or Kafka | docker-compose.prod.yml | `make prod-config-check` |
| Security headers, exact-origin CORS, strict CSP | api-gateway, media-service, frontend | `api-gateway/tests/test_headers.py`; media-service helmet tests |
| Request ids in logs; tokens redacted from logs | all services | compose smoke test (a playback token sent to the gateway is not logged) |

## 7. Where each ADR applies

- [ADR 0001](adr/0001-product-secure-video-links.md): the product (secure links); shapes the whole system.
- [ADR 0002](adr/0002-service-trust-and-token-signing.md): RS256 tokens, JWKS, forwarded token. Sections 3, 4.1, 5.
- [ADR 0003](adr/0003-user-identity-in-media-data.md): media stores ids and a display snapshot, no user copy. Sections 3, 5.
- [ADR 0004](adr/0004-event-pipeline-outbox-and-kafka.md): outbox, relay, Kafka, processor without a database. Section 4.2.
- [ADR 0005](adr/0005-playback-security.md): playback token in the path, rewritten playlists. Section 4.3.
- [ADR 0006](adr/0006-billing-placement-and-provider.md): billing in auth, Paddle behind an interface. Section 3.
- [ADR 0007](adr/0007-gateway-rate-limits.md): rate limits per user, company and IP; fail open. Sections 3, 6.
- [ADR 0008](adr/0008-onboarding-and-tenancy.md): magic-link signup, DNS domain proof, invitations. Section 4.1.
- [ADR 0009](adr/0009-frontend-app.md): SPA on the gateway, token in memory, page watermark. Sections 4.1, 4.3.
- [ADR 0010](adr/0010-billing-entitlements-and-paddle.md): `ent` claim, webhooks as billing truth. Sections 3, 6.
- [ADR 0011](adr/0011-observability.md): request ids, metrics on port 9464, label rules. Sections 3, 6.
- [ADR 0012](adr/0012-dependency-scanning-and-image-hardening.md): Trivy gate, pinned digests, hardened images. Section 6.

## 8. Not built

- **Leak tracing (F7b, deferred).** No per-viewer renditions exist. The watermark is drawn by the page,
  so it deters and shows a leak after the fact, but does not stop copying.
- **OpenTelemetry tracing.** Not built. A request is followed by its request id in the logs and
  headers, with `make trace`.
- **Alertmanager.** Not built. Alert rules are evaluated, and firing alerts show on the Prometheus
  Alerts page. Nothing sends a notification.
- **Real mail and live payments.** Mailpit catches all mail, and nothing reaches a recipient. Paddle
  runs in sandbox only, and the settings refuse live keys.
- **A production identity provider.** Keycloak is a stand-in with demo realms.
- **A cloud deployment.** Not in this round. [DEPLOY_NOTES.md](DEPLOY_NOTES.md) is a checklist for a
  first VM run, not a tested runbook.
