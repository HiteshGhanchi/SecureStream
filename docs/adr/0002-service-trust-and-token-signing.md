# ADR 0002: Service-to-service trust and token signing

- Status: accepted
- Date: 2026-11-27

## Context

Auth issues HS256 access and refresh tokens with one shared secret. The gateway
verifies them with that same secret, so it could also mint tokens. The gateway
injects `X-User-Id` / `X-Company-Id`; any service that trusted those headers could
be impersonated by anything that reaches it directly (auth is published on host
port 8000 today). More services (media, processor) will need to verify identity.

## Options

1. Gateway forwards the user's access token; every service verifies it.
2. Gateway mints a short-lived internal token signed with a key only it holds.
3. Network isolation plus trusted headers.

Each pairs with moving from HS256 to an asymmetric algorithm, so services can verify but not mint.

## Decision

Option 1 with RS256.

- Auth holds the private key and publishes a JWKS at `/auth/.well-known/jwks.json` (keys identified by `kid`; two keys during rotation).
- Access token claims: `iss`, `aud` (list of services), `sub` (user id), `cid` (company id), `role`, `plan`, `jti`, `iat`, `exp`. Lifetime 10 minutes.
- The gateway verifies and forwards the original token; each service verifies it again (`iss`, `aud`, `exp`, algorithm pinned). No service trusts identity headers.
- Refresh tokens become opaque random strings stored hashed, rotated on every use, with reuse detection (a reused token revokes the whole family).
- Only the gateway, frontend, object storage and dev Keycloak publish host ports.
- Migration: for one access-token lifetime the gateway also accepts HS256 tokens behind a flag; then that path is deleted.

RS256 over EdDSA: universally supported by JWT libraries and managed gateways; size and speed differences do not matter at our volume.

## Consequences

- Option 2 rejected: makes the gateway a second token issuer with its own key to protect, for little gain over `aud` checks.
- Option 3 rejected as the only control: one misconfigured port or SSRF breaks all isolation.
- Every service needs a small JWKS-caching verifier (PyJWT `PyJWKClient` in Python, `jose` in TypeScript).
- Short access tokens bound revocation delay to 10 minutes.
- Implemented in F3a (auth) and F3b (gateway).

## Implementation notes (F3a, 2026-11-30)

- `kid` is the RFC 7638 thumbprint of the public key; the token header carries `typ: at+jwt`
  (RFC 9068) so an access token cannot be confused with any other JWT auth may sign later.
- Key rotation: the previous public key stays in the JWKS (`JWT_PREVIOUS_PUBLIC_KEY_PATHS`)
  until tokens it signed have expired; verifiers refetch the JWKS on an unknown `kid`,
  throttled. Steps in `auth/AUTH_README.md`.
- Refresh families also have an absolute lifetime (30 days from login), so rotation cannot
  keep a session alive forever. Concurrent refreshes with one token are serialised with
  `SELECT ... FOR UPDATE`; the loser counts as reuse, so the app must not refresh in parallel.
- `role` and `plan` are placeholders (`creator`, `free`) until F8 and F10.
- The gateway already verifies RS256 in F3a (otherwise logins would break until F3b); its
  HS256 fallback exists behind `ACCEPT_LEGACY_HS256`, off by default, and is deleted in F3b.
  Sources: [RFC 7519](https://www.rfc-editor.org/rfc/rfc7519), [RFC 7638](https://www.rfc-editor.org/rfc/rfc7638),
  [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068),
  [OAuth 2.0 Security BCP (RFC 9700) 4.14, refresh token rotation](https://www.rfc-editor.org/rfc/rfc9700#section-4.14).
