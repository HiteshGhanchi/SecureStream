# SecureStream API Gateway

The single entry point for the API. A FastAPI service that, for every request:

1. Assigns a request id (keeps a sane client `X-Request-Id`, otherwise makes one).
2. Answers CORS preflights for the allowed origins (before any authentication).
3. Routes by path prefix, rejecting paths with `.`/`..` segments (also percent-encoded):

   | Prefix | Upstream | Setting |
   |---|---|---|
   | `/auth/*` | auth | `AUTH_SERVICE_URL` |
   | `/api/media/*` | media-service | `MEDIA_SERVICE_URL` |

   Anything else is `404`. Paths are forwarded unchanged (no prefix stripping), with their
   original percent-encoding and query string.
4. Verifies the access token, except on `PUBLIC_PATHS` (login, callback, refresh, logout, JWKS,
   signup, magic-link consume, the billing plan catalog, and Paddle's webhook, which auth verifies
   by its `Paddle-Signature` instead)
   and under `PUBLIC_PATH_PREFIXES` (`/api/media/share/`, `/api/media/playback/`: recipients and
   players carry their own tokens, which media-service verifies; prefixes cover their subtree only).
5. Applies rate limits (per IP for public paths, per user and per company by plan otherwise).
6. Forwards the request with the user's token and streams the response back.

It holds no business logic and no database. Each upstream verifies the token again and does
its own authorization ([ADR 0002](../docs/adr/0002-service-trust-and-token-signing.md)).

## Trust

- The user's `Authorization` header is forwarded as is. The gateway never adds identity headers.
- Client headers that look like identity assertions (`X-User-*`, `X-Company-*`, `X-Auth-*`,
  `X-Tenant-*`) are dropped, so no upstream can be tricked into trusting one.
- `X-Forwarded-For`, `X-Forwarded-Proto`, `X-Forwarded-Host` and `X-Request-Id` are set by the
  gateway; client values are discarded (`Forwarded` and `X-Real-IP` too). `X-Forwarded-For` is
  the client IP the gateway resolved (see `TRUSTED_PROXIES`).
- In compose only the gateway, Keycloak, object storage (and later the frontend) publish ports
  on the network; auth and media-service are reachable only through the gateway. Databases,
  Redis and Kafka are bound to `127.0.0.1` for tests and local tools.

## Token verification

Auth signs access tokens with RS256 and publishes its public keys at `/auth/.well-known/jwks.json`. The gateway can verify tokens but never mint them.

1. Only `alg: RS256` with `typ: at+jwt` and a `kid` is accepted (no `none`, no HS256).
2. The `kid` is looked up in an in-memory copy of the JWKS, refreshed every `JWKS_CACHE_SECONDS`
   (300) and once more when a token names an unknown `kid` (auth rotated its key), at most every
   `JWKS_MIN_REFRESH_SECONDS` (30), so junk tokens cannot flood auth.
3. Signature, `iss` (`JWT_ISSUER`), `aud` (must contain `JWT_AUDIENCE`), `exp` and `iat` are
   checked with 30 s leeway; `sub`, `cid` and `jti` are required.

Failures are `401` with `WWW-Authenticate: Bearer`. If auth is unreachable, cached keys keep
working; with no keys at all the answer is `503`.

## Rate limits

Sliding windows in Redis ([ADR 0007](../docs/adr/0007-gateway-rate-limits.md)):

- Public paths: `RATE_LIMIT_ANONYMOUS` per client IP (default 30 per window).
- Payment-provider webhooks (`WEBHOOK_PATHS`): `RATE_LIMIT_WEBHOOK` per client IP (default 120 per
  window), a bucket of their own so a burst after a checkout never shares the anonymous one.
- Playback (`/api/media/playback/*`): `RATE_LIMIT_PLAYBACK` per client IP (default 600 per window:
  playlists and heartbeats, possibly many viewers behind one office address).
- Signed-in: the user's and the company's limit from `RATE_LIMIT_PLANS`, chosen by the token's
  `plan` claim (defaults per 60 s window: free 60/300, pro 300/1500, business 600/6000).
- One Lua script checks all windows atomically; a refused request uses no capacity and gets
  `429` with `Retry-After` and the name of the limit (`ip`, `user` or `company`).
- **Fails open**: if Redis errors or takes longer than `REDIS_TIMEOUT_SECONDS` (0.25 s),
  requests pass and Redis is skipped for `RATE_LIMIT_REDIS_RETRY_SECONDS` (5 s).

## Forwarding

- One shared connection pool (`UPSTREAM_MAX_CONNECTIONS`), explicit connect/read/write/pool
  timeouts. Redirects are passed to the client, never followed.
- Request and response bodies are streamed. Response bytes are not decoded, so
  `Content-Encoding` and `Content-Length` stay correct, and repeated headers such as several
  `Set-Cookie` are kept one by one.
- The gateway sends its own `Date`, no `Server`, and owns CORS (upstream `Access-Control-*`
  headers are dropped).
- Errors: upstream unreachable `502`, upstream too slow `504`, connection pool exhausted `503`.
  Error bodies are `{"detail": ..., "request_id": ...}`.

## Operations

- `GET /health`: liveness. `GET /ready`: `200` once auth's signing keys are loaded (`503` if
  they cannot be); also reports Redis, which does not affect readiness.
- Logs are JSON lines on stdout (`ts`, `level`, `service`, `logger`, `msg`, `request_id`). Every
  request writes one `gateway.access` line (`msg: request`) with method, path, status, duration,
  client IP, upstream, company and user id, and the request id. Health checks are logged too.
- An unhandled error is logged with its traceback and answers `500` with
  `{"detail": "Internal server error", "request_id": ...}`, so a report can be matched to the logs.
- Playback tokens are never logged: a playback path is written as `/api/media/playback/[token]/...`.
  The relay warning for an interrupted upstream logs the error, not the URL.
- Uvicorn's own access log is off. Run uvicorn with `--no-access-log --no-server-header
  --no-proxy-headers` (the Dockerfile does). `--no-access-log` does not reach the worker under
  `--reload`, so the gateway also disables the `uvicorn.access` logger in code.
- `METRICS_PORT` (unset means no server; compose uses `9464`) serves `/metrics` on its own port, from
  a background thread. It is never routed: on the app port `/metrics` answers `404`, and
  `/auth/metrics` answers `401` because it goes to auth as a normal path.
- Metrics: `http_server_request_duration_seconds` (labels `method`, `route` = `/auth/*`,
  `/api/media/*` or `unmatched`, `status_class`), `securestream_rate_limit_refusals_total`,
  `securestream_rate_limit_fail_open_total` and `securestream_gateway_upstream_errors_total`. The
  full catalog, label rules and how to add a metric are in [`docs/OBSERVABILITY.md`](../docs/OBSERVABILITY.md).
- No `/docs`: the gateway has no API of its own.

## Configuration

See [`.env.example`](.env.example) for every setting and its default. Inside compose, upstreams
are `http://auth:8000` and `http://media-service:8002`; `localhost` would be the gateway itself.

## Tests

```bash
cd api-gateway
pytest -q
```

Tests use real RS256 keys and drive the whole app with a fake upstream (`httpx.MockTransport`):
routing, spoofed headers, bad tokens, rate-limit decisions, streaming, cookies, encodings,
error statuses, request ids, CORS. The rate-limit script also runs against a real Redis when
one is reachable at `REDIS_URL` (CI provides one; skipped otherwise).
