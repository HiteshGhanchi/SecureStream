# Threat model

- Status: current as of 2026-12-03 (end of F12).
- Scope: the local round, which is the dev compose stack. Items marked **Deploy** belong to the deploy round and do not exist yet.
- Method: STRIDE per trust boundary, using the components in [`docker-compose.yml`](../docker-compose.yml). This file says what the code does now. The reasons for each design are in the ADRs it links to.

## 1. System and scope

```mermaid
flowchart LR
  subgraph Internet
    B[Browser app]
    V[Recipient browser]
    P[Paddle]
    IDP[Tenant IdP]
    MAIL[Mail to recipients]
  end
  subgraph Compose network
    G[api-gateway]
    A[auth]
    MS[media-service]
    MW[media-worker]
    VP[video-processor]
    K[(Kafka)]
    AP[(auth-postgres)]
    MP[(media-postgres)]
    RD[(Redis)]
    S3[(SeaweedFS)]
  end
  B -- "TB1 HTTPS" --> G
  V -- "TB1" --> G
  B -- "TB2 presigned POST and GET" --> S3
  V -- "TB2" --> S3
  G --> A
  G --> MS
  G --> RD
  A --> AP
  A -- "TB3 SSRF-guarded fetches" --> IDP
  A -- "REST" --> P
  P -- "signed webhook" --> G
  A --> MAIL
  MS --> MP
  MS --> S3
  MS --> MAIL
  MW --> MP
  MW --> K
  K --> VP
  VP -- "TB5 hostile media" --> S3
  VP --> K
```

The browser app talks to the gateway, to the storage (for uploads and playback) and, for billing, to Paddle's script and checkout frame. The gateway is the only published API entry point. `auth` owns companies, users, SSO, tokens, roles and billing. `media-service` owns videos, uploads, shares and playback; its `media-worker` process runs the outbox relay and the result consumer. `video-processor` transcodes uploaded media. Dev-only parts: Keycloak as the sample IdP, Mailpit for mail, and Prometheus and Grafana under the `observability` profile.

## 2. Assets

- **Video sources** in the `securestream-raw` bucket, and **renditions, posters and thumbnails** in `securestream-media`. Both buckets are private; viewers reach files only through presigned URLs.
- **Recipient email addresses**, share slugs, and **playback sessions** (who watched a video and how far).
- **Tenant data**: companies, users, roles, videos, shares, and billing state (`companies.plan` and the `ent` limits in the access token).
- **Session credentials**:
  - refresh tokens (httpOnly cookie, stored hashed);
  - access tokens (held in memory, 10 minutes);
  - playback tokens (5 minutes) and viewer tokens (4 hours by default, never past the link's expiry).
- **Secrets**:
  - the RS256 signing key;
  - `PLAYBACK_TOKEN_SECRET`, from which the playback, viewer and share-code HMAC keys are derived, each purpose with its own key;
  - `SECRETS_KEKS`, which wrap the tenant IdP client secrets;
  - the Paddle webhook secret and API key, and the S3, database and SMTP credentials.
  
  Compose sets dev-only values for these, and the files say so.
- **Magic-link tokens and share codes**, stored hashed or as HMACs.
- **Logs**: company and user ids and request ids, never tokens (ADR 0011).

## 3. Actors

- Anonymous internet users.
- Holders of a share link who have not verified their address (they have the URL only).
- Verified recipients: they have proved their address with the emailed one-time code, and hold a viewer token for one link.
- Employees, by role: viewer, creator, admin, owner.
- A malicious tenant admin, who can set their company's IdP and invite users.
- A compromised tenant IdP.
- Paddle, and anyone who forges a Paddle webhook.
- Mail scanners, which fetch links in email.
- Someone with code execution in a container, for example through an FFmpeg bug.
- The supply chain: packages, base images and CI actions.
- Operators, who can change configuration.

## 4. Trust boundaries

- **TB1: browser or recipient ↔ gateway** (the internet edge). All API traffic. Requests are not trusted until the gateway and the service have verified them.
- **TB2: browser ↔ object storage** (presigned URLs). Uploads and playback bypass the gateway, so the signature, the policy and the URL lifetime are the only controls.
- **TB3: browser ↔ tenant IdP, and auth ↔ tenant-chosen IdP URLs.** The second part is the SSRF boundary: a company admin chooses the issuer, and auth then fetches the URLs the IdP's discovery document names.
- **TB4: gateway ↔ services.** The gateway forwards the user's token. Each service verifies it again and does not trust identity headers.
- **TB5: services ↔ data stores and the processor, on the internal network.** This covers Postgres, Redis, Kafka and SeaweedFS, and the processor, which parses untrusted media from storage and is the riskiest parser.

Other edges are covered in section 6 under "Other edges": Paddle's webhook (inbound through TB1), SMTP (outbound mail), and CI and registries.

## 5. Data flows

- **Sign-in.** Tenant SSO runs the OIDC code flow with the IdP (TB3). The email domain must match a verified company domain. Magic-link sign-in is for companies without an IdP, and the app POSTs the link so mail scanners cannot use it up (ADR 0008).
- **Upload.** `init` records the video and returns a presigned POST that pins the server-chosen key, the content type and the size (TB2). `upload-complete` reads back the stored size and refuses an object larger than the declared size or the global maximum. The outbox row and the Kafka event follow (ADR 0004).
- **Processing.** The processor downloads the object (its download stops at the declared size), probes it, transcodes it to an HLS ladder and writes renditions. Results return through Kafka to media-worker, which rejects any key outside the video's own prefix (`media-service/src/results.ts`).
- **Employee playback.** An employee in the company starts playback. The service returns a playback token of 5 minutes. Playlists are rewritten with 10-minute presigned segment URLs (ADR 0005).
- **Recipient playback.** The recipient enters the one-time code (6 digits, 10-minute lifetime, 5 attempts, a resend cooldown and an hourly cap per link). The viewer token is bound to that link, video and company. Each guess reserves an attempt in one atomic `UPDATE`, so parallel guesses cannot pass the limit. Playback then follows the same path.
- **Billing.** Checkout goes to Paddle (or to the simulated provider in dev). Paddle's signed webhook (TB1, from Paddle) is the only source of billing state. `ent` is re-read at each token issue (ADR 0010).
- **Administration.** Owners and admins manage users, roles, the IdP and plans through the gateway, on `/auth/*`.

## 6. STRIDE per boundary

### TB1: browser or recipient ↔ gateway

- **Spoofing.** Tokens are RS256, checked against auth's JWKS, with `typ`, `aud` and `iss` (ADR 0002). Cookie endpoints depend on the SameSite=Strict refresh cookie and an Origin check against `csrf_trusted_origins`. The gateway drops client-sent identity headers (`X-User-*`, `X-Company-*`, `X-Auth-*`, `X-Tenant-*`).
  - Residual: a stolen access token works until it expires (10 minutes).
- **Tampering.** The gateway refuses headers over 16 KiB (431), URLs over 8 KiB (414), bodies over 64 KiB (413; 256 KiB on the Paddle webhook path), chunked bodies without Content-Length (411), any Content-Encoding (415), and requests with both Content-Length and Transfer-Encoding (400, the request smuggling guard). A body that does not match its Content-Length is refused with 400. The limit refusals close the connection. The gateway also limits Uvicorn's incomplete-event buffer to 32 KiB. Security headers that an upstream sends are replaced, not passed on.
  - Residual: no worker or concurrency limit yet (`--limit-concurrency` is in F13).
- **Repudiation.** Every response, error body and log line carries the request id (ADR 0011). Each request gets a gateway access line.
  - Residual: logs are not tamper-evident, and there is no audit log of who viewed what beyond playback sessions.
- **Information disclosure.** CORS allows only the configured exact origins. Start-up refuses `*`, `null`, paths, trailing slashes, user info and uppercase. The gateway's CORS allows only the methods and headers the app uses. Responses to credentialed requests are `no-store`. Playback tokens are redacted from logs. Security headers: `nosniff`, a `default-src 'none'` CSP, `Referrer-Policy: no-referrer` and `Cross-Origin-Resource-Policy: same-site`. HSTS is off in dev (`HSTS_SECONDS=0`).
  - Residual: no HSTS or TLS until deploy. Starlette still sends `Access-Control-Allow-Credentials` on simple responses to unknown origins. This is harmless because no `Access-Control-Allow-Origin` is sent.
- **Denial of service.** Rate limits per user, per company (by plan) and per IP on public paths (ADR 0007). The size limits above. media-service sets a 20-second header timeout, a 30-second request timeout and a 64 KiB JSON limit.
  - Residual: rate limits fail open when Redis is down (ADR 0007). No load balancer header timeouts yet (**Deploy**). Volumetric DDoS is out of scope.
- **Elevation of privilege.** Every service verifies the token itself (TB4). Clickjacking is blocked by `frame-ancestors 'none'` and `X-Frame-Options: DENY` on the app and on the API.
  - Residual: none beyond the above.

### TB2: browser or recipient ↔ object storage

- **Spoofing and tampering.** Uploads use a presigned POST that pins the server-chosen key, content type and size range (F4). SeaweedFS enforces the policy (verified). `upload-complete` refuses an object whose stored size is zero, larger than the declared size or larger than the global maximum.
- **Information disclosure.** The buckets are private. Presigned GET URLs are issued only for HLS segments (10 minutes, `SEGMENT_URL_TTL_SECONDS`), posters and thumbnails (1 hour by default, `IMAGE_URL_TTL_SECONDS`). Playback tokens last 5 minutes.
  - Residual: a copied presigned URL works until it expires, up to 10 minutes after a revocation (accepted, see section 7).
- **Denial of service.** A 5 GB ceiling for sources and the per-plan maximum upload size (plan `max_upload`).
  - Residual: no quota on storage beyond the plan's storage limit.
- **Repudiation.** Upload events carry the request id from the outbox to the processor and back (ADR 0011).
- **Residual.** Uploads are not scanned for malware (out of scope). Viewers never get a presigned URL for a raw upload, so an uploaded file is not offered back as a download.

### TB3: browser ↔ tenant IdP, and auth ↔ tenant-chosen IdP URLs

- **Spoofing.** The OIDC flow uses state, a nonce and PKCE. Auth validates `iss`, `aud` and `exp`, requires `email_verified`, and keys users by `(issuer, sub)` (F2). The email domain must equal a verified domain of the company (`auth_service.py`, ADR 0008), so a tenant cannot sign in a user from another tenant's domain.
- **Information disclosure and SSRF (fixed in F12).** The issuer and every endpoint its discovery document names (`jwks_uri`, `token_endpoint`) are fetched only over `https`, and only to addresses that are global and not multicast (`is_global`). Loopback, private, link-local (including cloud metadata), CGNAT and unspecified addresses are refused. IPv6 forms that carry an IPv4 address (`::/96`, `64:ff9b::/96`, `64:ff9b:1::/48`) are refused, and IPv4-mapped, 6to4 and Teredo addresses are checked as the IPv4 address they carry. Operator rewrites in `OIDC_BACKCHANNEL_REWRITES` are trusted; that is how dev Keycloak is reached. Redirects are not followed. Error messages are fixed strings that do not echo an IdP response. `connect_sso` answers 400 `idp_not_allowed`.
  - Residual: DNS rebinding between auth's name check and httpx's own lookup is not covered (accepted, see section 7). A tenant admin can still make auth send requests to any public host they name; auth uses the response only if it is the expected discovery JSON.
- **Denial of service.** IdP requests have a 5-second timeout. Discovery and JWKS are cached.
  - Residual: a slow public IdP can hold a request for up to the timeout.
- **Repudiation.** Sign-in and IdP failures are logged with request ids.
- **Out of scope.** The security of each tenant's IdP.

### TB4: gateway ↔ services

- **Spoofing.** Each service verifies the user's token itself: media-service against auth's JWKS, auth against its own keys (ADR 0002). No service trusts identity headers from the client or from the gateway.
- **Tampering.** The gateway replaces upstream security headers and drops upstream CORS headers. It also rejects dot segments in paths, and forwards paths unchanged.
- **Elevation of privilege (fixed in F12).** Plan limits come from the token's `ent` claim. Auth always issues `ent`, falling back to the free plan's limits and logging an error if the plan row is missing. media-service refuses a token without a valid `ent` (401 `invalid_token`), so a missing claim no longer skips the storage, minutes and link checks.
- **Information disclosure and cross-tenant access (IDOR).** Every query filters by `company_id`. A foreign id and a missing id both answer 404 with the same body and change nothing. The cross-tenant suites check this (section 9).
  - Residual: the services are reachable on the compose network without the gateway, so the gateway's rate limits and size limits do not apply to them. Their token checks still apply. Metrics on port 9464 are reachable from containers on that network (no tenant data is in them, ADR 0011).
- **Denial of service.** media-service caps share lists at 500 and video lists at 100 per page. Auth caps user lists at 1000.
- **Repudiation.** Request ids are passed from the gateway to the services.

### TB5: services ↔ data stores and the processor, on the internal network

- **Tampering and elevation (hostile media).** The processor parses untrusted files.
  - Its FFmpeg is upgraded through the Alpine repositories, and images are Trivy-gated (ADR 0012).
  - `ffprobe` and `ffmpeg` get `-protocol_whitelist file -format_whitelist mov,matroska` before every `-i`. Verified: mp4, mov, mkv and webm are accepted; an HLS playlist or an ffconcat file is refused.
  - The probe rejects frames over 8192 pixels on a side, more than 8192×4320 pixels, more than 32 streams and more than 240 frames per second. The frame rate is read from `avg_frame_rate`; a 0/0 rate (common in browser WebM recordings) skips that check.
  - Download stops at the size declared at upload. The existing timeouts remain (probe 60 s, transcode 2 h) and the maximum duration is 4 hours (`MAX_DURATION_SECONDS`).
  - The container runs as uid 1000 with a read-only root filesystem, `cap_drop: ALL`, `no-new-privileges`, 3 GiB of memory (`PROCESSOR_MEM_LIMIT`, default `3g`) and 256 processes. Scratch space is the `processor_temp` volume, which is cleared at start-up before the processor consumes jobs, so leftovers from a crash do not stay on disk.
  - Residual: code execution in the processor can read every company's raw uploads and write every rendition, because storage identity is per service and not per company. It can publish events, because Kafka is unauthenticated. There is no egress filtering and no disk quota on the temp volume.
- **Storage identities.** One SeaweedFS identity per service (the shared Admin identity is gone). media-service and media-worker can read, write and list both buckets. video-processor can read `securestream-raw` and read, write and list `securestream-media`. A `PutObject` or `ListObjects` by the processor on the raw bucket gets AccessDenied (verified).
  - Residual: per-company storage keys need IAM, which is **Deploy**.
- **Information disclosure.** Redis (rate-limit counters) and Kafka (events, which carry tenant ids) are unauthenticated and reachable on the internal network (accepted, section 7). Auth and media-service each have their own Postgres, with dev passwords in compose.
  - Residual: anyone who can reach those ports on the compose network can read or change them.
- **Spoofing.** The processor is trusted to publish results. media-worker checks each result's keys against the video's prefix (`results.ts`), so a forged result cannot point at another video's objects. A forged status for the video itself is not detectable.
- **Denial of service.** The processor has a 3 GiB memory limit and 256 processes. The other app containers have 512 processes each. Postgres, Redis and Kafka have no limits.
- **Elevation of privilege (containers).** The app containers (auth, gateway, media-service, media-worker, video-processor, frontend) run non-root and read-only, with all capabilities dropped and `no-new-privileges`. Infrastructure containers get `no-new-privileges` only, because their entrypoints drop privileges with syscalls and need to chown.

### Other edges

- **Paddle webhooks** (inbound, through TB1). HMAC-signed with a 60-second tolerance, events stored by id and applied once (ADR 0010). The body is capped at 256 KiB at the gateway and in auth. Chunked webhooks are refused with 411.
  - Residual: Paddle must send a Content-Length. The fake provider does; the real sandbox must be checked before live use.
- **SMTP** (outbound). Share invitations carry the sender's address, the video title (in the subject line and the body) and up to 500 characters of message. Codes and magic links go to the recipient's address.
  - Residual: the message of a legitimate sender is not reviewed.
- **CI and registries.** Actions are pinned by commit SHA, images by digest, and Trivy runs as a digest-pinned image, never through `trivy-action` (its tags were hijacked in March 2026, ADR 0012). The security workflow fails on fixable HIGH and CRITICAL findings, and runs weekly.
  - Residual: the accepted exceptions in section 7.

## 7. Accepted risks and deferred work

Accepted for the local round, with the round that removes each one.

- **Redis and Kafka are unauthenticated** and run in plain text on the internal network. Redis holds rate-limit counters; Kafka carries the events. **F13 and deploy:** authentication and TLS inside the network.
- **DNS rebinding in the OIDC guard.** The guard resolves the name, and httpx resolves it again. A changing answer between the two is not caught. **Deploy:** connect to the address the guard checked.
- **`style-src 'unsafe-inline'`** stays in the app's CSP, because the Paddle overlay has not been checked in a sandbox browser (open question 5 in the plan). The other CSP directives are restrictive.
- **node-tar advisories.** 18 advisories are ignored in `.trivyignore.yaml`. They concern `tar` 7.5.24 under `@confluentinc/kafka-javascript` → `@mapbox/node-pre-gyp`, which unpacks Confluent's prebuilt binary at image build only, never at runtime. The entries match only that version at two lockfiles and one installed path, so other `tar` versions and paths are still reported. The library pins `tar ^7.5.16`, which blocks every fix. **Expires 2027-03-01**, or when the library allows tar 8.
- **cross-spawn 7.0.6** in `media-service` is a dev-only dependency (eslint and the Prisma CLI), not in the production image, with a Windows-only advisory. The fixed 7.1.x releases came out on 2026-11-28, under the two-week rule. **Update on or after 2026-12-12; the exception expires 2026-12-19.**
- **HSTS and `upgrade-insecure-requests`** are not set. HSTS belongs at the TLS edge, and browsers ignore it over plain http. **Deploy.** The gateway already reads `HSTS_SECONDS`.
- **No egress filtering.** The processor and the services can reach any address the container network allows. **Deploy:** an egress policy that allows only storage and Kafka for the processor.
- **One storage identity per service.** Code running in media-service or the processor has that service's access to every company's objects. **Deploy:** IAM with narrower keys.
- **Revocation delay.** Playback URLs and segments stay valid for up to 10 minutes after a share is revoked, and access tokens stay valid for up to 10 minutes after a user is deactivated or a plan changes (ADR 0005, ADR 0010).
- **Rate limits fail open** when Redis is down (ADR 0007).
- **Former employees** keep magic-link access on a verified domain until an admin deactivates them (ADR 0008).
- **Watermark is a deterrent only** (ADR 0001, ADR 0009). Screen capture is not prevented.
- **No tamper-evident audit log.** Playback sessions and request ids are the record.
- **Metrics** on port 9464 are unauthenticated inside the compose network, and carry no tenant labels (ADR 0011).
- **Grafana** allows anonymous viewing and has dev admin credentials. Dev only, bound to 127.0.0.1. **F13:** remove anonymous access.
- **Dev secrets** are in compose and in `infra/seaweedfs/s3.json`, and are labelled dev-only. **F13:** secrets as files. **Deploy:** a KMS for the KEKs.
- **Processor limits.** The temp volume has no disk quota.
- **Gateway concurrency.** Uvicorn runs one worker without `--limit-concurrency`. **F13.**
- **Auth entrypoint.** The dev image still runs the seed and `--reload` on start. **F13:** a prod profile, with migrations split out and no seed.
- **Paddle reconciliation.** Done in **F13**: a job compares local billing state with Paddle's API and repairs drift ([ADR 0014](adr/0014-billing-reconciliation.md)). It has never run against a real Paddle sandbox. (F10 deferred it.)
- **Deploy-round items:** load balancer header and body timeouts, egress policy, IAM for storage, KMS for the KEKs, and TLS.

## 8. Out of scope

- DRM.
- Preventing screen capture or recording.
- Forensic marking of each viewer (F7b, deferred).
- Malware scanning of uploads.
- Volumetric DDoS.
- The security of tenant IdPs and of Paddle.
- Host compromise.
- Compliance programmes. GDPR retention is not implemented: webhook payloads have no retention job (ADR 0010).

## 9. How this is tested

- **Headers:** `api-gateway/tests/test_headers.py` (proxied, error, preflight and 500 responses; upstream copies replaced; `Cache-Control`; HSTS off by default), and `media-service/tests/app.test.ts` (helmet configuration).
- **CORS and origins:** `api-gateway/tests/test_config.py` (valid and invalid origins), `api-gateway/tests/test_gateway.py` (preflights, `null` and unknown origins), and `auth/tests/test_secrets_and_csrf.py`.
- **Size limits:** `api-gateway/tests/test_limits.py`, `auth/tests/test_limits.py`, and `media-service/tests/limits.int.test.ts`.
- **SSRF guard:** `auth/tests/test_oidc_provider.py`, which runs offline with an injected resolver.
- **Processor:** `video-processor/tests/media.test.ts` and `video-processor/tests/ffmpeg.test.ts` (whitelist before `-i`, rejected playlists and concat files, dimension and stream caps).
- **Atomic share-code attempts:** `media-service/tests/playback.int.test.ts` ("parallel wrong guesses cannot get past the attempt limit").
- **Cross-tenant matrices:**
  - `media-service/tests/tenancy.int.test.ts`: 18 tests. Ten id-route cases answer 404 identical to a missing id and change nothing; lists and usage exclude the other company; a coverage test fails on any `:param` route without a case.
  - `auth/tests/test_tenancy_integration.py`: 9 tests. Three id routes, five token-scoped reads, and a coverage test over every signed-in route.
  - `frontend/e2e/journey.spec.ts`, step 8: Company B's token, through the gateway, gets 404 on nine routes naming Company A's video, share or user.
  - `make test-tenancy` runs the two service suites. `make test-integration` runs them too.
- **Scans and images:** `.github/workflows/security.yml` (lockfiles, Dockerfile misconfigurations, the five app images; weekly and on push), `make scan` (the same gates locally), and the per-service workflows. They check that the image runs as non-root on a read-only filesystem with no package managers. The compose smoke test checks the headers, a 413, and non-root read-only containers.
</content>
