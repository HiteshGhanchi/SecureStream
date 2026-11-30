# SecureStream API Gateway

The API gateway is a standalone FastAPI service in front of SecureStream backend services.

It currently:

- Verifies `Authorization: Bearer <access-token>` using the same JWT settings as auth-service.
- Requires `type == "access"` and valid `user_id`, `company_id`, and expiry claims.
- Removes client-supplied authorization and identity headers.
- Adds trusted `X-User-Id` and `X-Company-Id` headers before forwarding.
- Applies a Redis-backed sliding-window rate limit per `(company_id, user_id)`.
- Forwards requests to the configured upstream service.

Business authorization remains in the downstream service. The gateway does not query PostgreSQL.

## Local development

```bash
docker compose up --build
```

Gateway API docs are available at `http://localhost:8001/docs` and its health endpoint is `http://localhost:8001/health`.

Run gateway unit tests without Redis:

```bash
cd api-gateway
pytest -q
```

## Sliding-window rate limiting

Redis stores one sorted set per identity. Each request is inserted with its timestamp as the score. A Lua script atomically removes entries older than the configured window, checks the current count, and inserts the new request only when capacity remains. This avoids race conditions between separate cleanup, count, and insert commands and works consistently across multiple gateway replicas.

The current default is 60 requests per 60 seconds. Configure it with `RATE_LIMIT_REQUESTS` and `RATE_LIMIT_WINDOW_SECONDS`.

## Configuration

```dotenv
AUTH_JWKS_URL=http://localhost:8000/auth/.well-known/jwks.json
JWT_ISSUER=securestream-auth
JWT_AUDIENCE=api-gateway
REDIS_URL=redis://localhost:6379/0
AUTH_SERVICE_URL=http://localhost:8000
RATE_LIMIT_REQUESTS=60
RATE_LIMIT_WINDOW_SECONDS=60
PUBLIC_PATHS=["/auth/login-init","/auth/callback","/auth/refresh","/auth/logout","/auth/logout-all","/auth/.well-known/jwks.json"]
TRUSTED_PROXIES=[]
```

Inside Docker Compose, use `redis://redis:6379/0`, `http://auth:8000` and `http://auth:8000/auth/.well-known/jwks.json`; `localhost` refers to the gateway container itself.

`PUBLIC_PATHS` are matched exactly and skip token verification, so unauthenticated clients can reach the login endpoints. They are still rate limited, keyed by client IP instead of user.

`TRUSTED_PROXIES` lists the IPs or CIDR ranges allowed to assert a client IP through `X-Forwarded-For`. When empty, the header is ignored and the direct peer address is used, which is correct for local development. Behind a load balancer it must list the balancer's ranges, otherwise every anonymous request shares one rate-limit bucket.

## Token verification

Auth signs access tokens with RS256 and publishes its public keys at `/auth/.well-known/jwks.json` ([ADR 0002](../docs/adr/0002-service-trust-and-token-signing.md)). The gateway can verify tokens but never mint them.

For each request the gateway:

1. Reads the token header: only `alg: RS256` with `typ: at+jwt` and a `kid` is accepted (no `none`, no HS256 unless the legacy flag is on).
2. Looks the `kid` up in its in-memory copy of the JWKS. The copy is refreshed every `JWKS_CACHE_SECONDS` (300), and once more when a token names an unknown `kid` (auth rotated its key), at most every `JWKS_MIN_REFRESH_SECONDS` (30), so junk tokens cannot flood auth.
3. Verifies the signature, `iss` (`JWT_ISSUER`), `aud` (must contain `JWT_AUDIENCE`), `exp` and `iat` with 30 s leeway, and requires `sub`, `cid` and `jti`.

If auth is unreachable the cached keys keep working; with no cached keys at all the gateway answers `503`.

`ACCEPT_LEGACY_HS256=true` (with `JWT_SECRET`) also accepts the old shared-secret tokens. It exists only for the switch-over (one access-token lifetime) and is deleted in F3b.
