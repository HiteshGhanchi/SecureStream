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

Dev compose does this on first start (`GENERATE_DEV_SIGNING_KEY=true`, written to the
gitignored `auth/.keys/`). Never enable that elsewhere: each replica would invent its own key.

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
