# ADR 0007: Gateway rate limits per user, company and plan; fail open

- Status: accepted
- Date: 2026-11-30

## Context

The gateway rate-limits every request in Redis. Until F3b it had one limit per user and
answered every request with 500 when Redis was down, so a Redis outage took the whole
product down. F3b adds per-tenant and per-plan limits and must decide what happens without
Redis.

The limits protect upstream capacity and stop one tenant or script from crowding out the
others. They are not a security boundary: every protected request already carries a verified
token, login itself happens at the company's IdP, and video bytes never pass through the
gateway (presigned URLs, ADR 0005).

## Options

Limits:
1. Per user only: one company with many users can still flood the system.
2. Per user and per company, sized by plan (chosen).

Redis unavailable:
1. Fail closed (429 or 503): strictest, but a cache outage becomes a full outage.
2. Fail open (chosen): requests pass unthrottled while Redis is down.
3. Local in-memory fallback limits: per replica, so the effective limit grows with the
   replica count; more code for a rare case.

## Decision

- Signed-in requests are checked against two sliding windows at once: the user's
  (`gateway:rl:user:<cid>:<uid>`) and the company's (`gateway:rl:company:<cid>`). Sizes come
  from the token's `plan` claim (`RATE_LIMIT_PLANS`; unknown plans get the default plan).
  Defaults per 60 s: free 60/300, pro 300/1500, business 600/6000.
- Public endpoints (login, refresh, logout, JWKS) are limited per client IP
  (`RATE_LIMIT_ANONYMOUS`, 30 per 60 s), with the client IP taken from `X-Forwarded-For`
  only behind `TRUSTED_PROXIES`.
- One Lua script checks every window and records the request only if all have room, so a
  refused request uses no capacity. A refusal is `429` with `Retry-After` and names the limit
  (`ip`, `user` or `company`).
- **Fail open.** Redis calls time out after 0.25 s; after a failure the gateway skips Redis for
  `RATE_LIMIT_REDIS_RETRY_SECONDS` (5 s) and logs a warning, so an outage costs one short
  timeout per 5 s instead of one per request. `/ready` reports Redis but does not fail on it.

## Consequences

- A Redis outage removes throttling but not availability. Abuse during an outage is bounded by
  upstream capacity; F11 should alert on the warning so an outage is not silent.
- Plan changes (F10) take effect when the next access token is issued (at most 10 minutes).
- The multi-key script needs all keys on one Redis node; with Redis Cluster they would need a
  shared hash tag (for example `{<cid>}`). Not needed for a single node.
- Limits are a fairness tool. Brute-force protection for credentials stays with the IdPs, and
  the email one-time codes in F7 need their own per-recipient attempt limits.
