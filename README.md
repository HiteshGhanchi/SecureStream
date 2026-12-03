# SecureStream

Secure, traceable video links for companies. Send a confidential video to anyone,
inside or outside your company: every viewer is identified, every view is measured,
and a leaked copy can be traced back to the person who leaked it.

> Status: early development (F0 to F12 done; F7b deferred). **Start with [`docs/ROADMAP.md`](docs/ROADMAP.md)**:
> the product, the feature plan and its status, known bugs, and how we work.
> Key technical decisions are in [`docs/adr/`](docs/adr/). The threat model is in [`docs/THREAT_MODEL.md`](docs/THREAT_MODEL.md).

## What's in this repo

| Folder | Service | Stack | State |
|---|---|---|---|
| [`auth/`](auth/AUTH_README.md) | Companies, users, SSO broker (OIDC per email domain), RS256 tokens, plans, seats and billing (simulated in dev compose; Paddle sandbox optional) | Python, FastAPI, SQLAlchemy, Alembic | Working |
| [`api-gateway/`](api-gateway/API_README.md) | Token check, rate limits, routing to auth and media | Python, FastAPI, Redis | Working |
| [`media-service/`](media-service/MEDIA_README.md) | Videos, uploads, library, secure playback, share links with email codes, viewer analytics, plan limits (storage, minutes, links, upload size); outbox relay and result consumer (`media-worker`) | TypeScript, Express, Prisma, Kafka | Working |
| [`video-processor/`](video-processor/PROCESSOR_README.md) | Kafka worker: validates uploads, transcodes to an HLS ladder (1080p/720p/360p) with poster and thumbnail | TypeScript, Kafka, FFmpeg | Working |
| [`frontend/`](frontend/README.md) | Product UI: landing, sign-in, library, upload, watch page, sharing, admin, recipient page | React, Vite, React Router, hls.js, TypeScript | Working |
| `keycloak/` | Dev-only identity provider for sample tenant companies | Keycloak | Realms `companya`, `companyb` |
| `infra/` | Dev infrastructure config (object storage credentials) | SeaweedFS | Dev only |

Where the StreamFlow code came from: [`docs/reference/streamflow/IMPORT.md`](docs/reference/streamflow/IMPORT.md).

Shared infrastructure in compose: Postgres (one per service), Redis (rate limits), Kafka
(events, ADR 0004), S3-compatible object storage (SeaweedFS, private buckets `securestream-raw`
and `securestream-media`).

## Quick start

Requirements: Docker with Compose v2, Python 3.12, Node 22+, `make`.

```bash
make setup      # per-service virtualenvs + npm install (needed for tests and lint)
make up         # build and start everything; waits until all services are healthy
make test       # unit tests, then integration tests against the compose databases
make lint       # ruff + mypy (Python), eslint + tsc (TypeScript)
make e2e        # browser tests of the whole product against the running stack (needs make up)
make test-tenancy # the cross-tenant suites for auth and media-service (needs make up)
make scan       # Trivy gates locally: lockfiles, Dockerfiles, app images (needs docker compose build)
make obs-up     # optional: also start Prometheus and Grafana (see docs/OBSERVABILITY.md)
make help       # every command
```

`make up` works without a `.env` file: every setting has a dev-only default in
[`docker-compose.yml`](docker-compose.yml). To override one (for example a host port
already in use on your machine), copy [`.env.example`](.env.example) to `.env`:

```bash
AUTH_DB_PORT=55432 make up
make test AUTH_DB_PORT=55432
```

In dev compose billing runs in simulated mode (`BILLING_PROVIDER=fake`): there is no Paddle account and
no money moves. Choosing, changing and cancelling a plan go through signed webhooks, as they would
with Paddle. To use Paddle's sandbox instead, see [Billing in the auth README](auth/AUTH_README.md#billing-f10).

### Local endpoints

| URL | What |
|---|---|
| http://localhost:5173 | The app (production build behind nginx; for live reload see [`frontend/README.md`](frontend/README.md)) |
| http://localhost:8001 | API gateway, the only API entry point (`/auth/*`, `/api/media/*`) |
| http://localhost:8080 | Keycloak admin (dev credentials `admin` / `admin`) |
| http://localhost:8025 | Mailpit: every email the stack sends (share invitations, one-time codes) |
| http://127.0.0.1:9090 | Prometheus, with `make obs-up`: metrics, targets and alert rules ([`docs/OBSERVABILITY.md`](docs/OBSERVABILITY.md)) |
| http://127.0.0.1:3000 | Grafana, with `make obs-up`: the SecureStream dashboard (anonymous viewing; dev admin `admin` / `admin`) |
| 127.0.0.1:5432 / 5433 | auth-postgres / media-postgres (host only) |
| 127.0.0.1:6379 | Redis (host only) |
| 127.0.0.1:9092 | Kafka, host only (containers use `kafka:9094`) |
| http://localhost:8333 | S3 API (dev key in `infra/seaweedfs/s3.json`; anonymous access is denied) |

Published ports bind to `127.0.0.1`. To reach them from another machine or a VM, set `BIND_HOST` in
`.env`. Publishing on all interfaces exposes the dev credentials (Keycloak `admin` / `admin`) to your
network. HSTS is off in dev (`HSTS_SECONDS=0` in [`api-gateway/.env.example`](api-gateway/.env.example));
it belongs at the TLS edge when the stack is deployed.

Sample tenants (all passwords `TestPassword123!`, dev-only):

| Company | Email domain | Users | Keycloak realm |
|---|---|---|---|
| Company A | `companya.com` | `alice@companya.com`, `bob@companya.com` | `companya` |
| Company B | `companyb.com` | `testuser@companyb.com` | `companyb` |

### Logs, request ids and metrics

Every service writes JSON log lines, and every request has an id: the `X-Request-Id` response
header, and `request_id` in every error body and log line. To follow one request across the
services, run `make trace ID=<request id>`. Metrics are served on port 9464 inside the compose
network only. How to run the dashboards, the metric catalog and the alert rules are in
[`docs/OBSERVABILITY.md`](docs/OBSERVABILITY.md). The decision is in
[ADR 0011](docs/adr/0011-observability.md).

## How we work

- Work lands directly on `main` when a feature or bug fix is done: small, focused commits with clear messages, linear history (no merge commits).
- Run `make lint` and `make test` before pushing; CI runs on every push to `main`.
- Database changes only through migrations (Alembic in `auth/`, Prisma Migrate in `media-service/`).
- Every row of tenant data carries `company_id` and every query filters by it.
- Secrets never enter git: `.env.example` files only, gitleaks in CI and as a pre-commit hook (`make hooks`).
- Decisions go in [`docs/adr/`](docs/adr/) (context, options, decision, consequences).

## CI

Each service has its own workflow with path filters (`.github/workflows/`): lint, type check,
tests (integration tests use real Postgres/Redis service containers), plus a full-history
gitleaks scan and a compose smoke test that starts the whole stack and waits for every healthcheck.
The smoke test also starts the observability profile and checks the metrics and the request id of
an upload. An observability workflow checks the Prometheus config, the alert rules (with their
unit tests) and the Grafana dashboard.
