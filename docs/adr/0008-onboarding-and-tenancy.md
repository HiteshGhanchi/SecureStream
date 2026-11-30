# ADR 0008: Self-serve onboarding, domain ownership and tenant membership

- Status: accepted
- Date: 2026-11-30

## Context

Until F8, companies were seeded by hand with an IdP, and login looked the email's domain up and
answered 404 for unknown domains, which revealed who the customers are. ADR 0001 needs companies to
sign up themselves, prove they own their domain, connect their own IdP, and work on the free plan
before SSO exists.

## Options

Membership:
1. Anyone who proves an address at a verified domain may join (with a default role).
2. Invitation only.

Invitations:
1. A separate invitations table with acceptance tokens.
2. Pre-create the account with its role; the person's first sign-in links to it by email.

Domain claims:
1. First signup owns the domain.
2. Only DNS verification gives ownership; unverified claims may coexist.

## Decision

- Membership option 1, with the company's `default_role` (creator unless an admin changes it), the
  same rule SSO JIT already followed. On an unverified domain only existing members may sign in.
- Invitations option 2. There is no token to leak or expire, and SSO and magic-link users go
  through the same linking code that F2 introduced for `(issuer, sub)`.
- Domain claims option 2: a TXT record at `_securestream-challenge.<domain>`, and a partial unique
  index on `companies(domain) WHERE domain_verified_at IS NOT NULL`. Nobody can block the real
  owner by signing up first.
- Magic links (256-bit, stored hashed, single use, 15 minutes, POSTed by the app so mail scanners
  cannot use them up) for signup and for companies without SSO. Once SSO is connected, members
  must use it.
- `login-init` answers `{"method": "email"}` for everything except SSO domains, and the email says
  what happens next. SSO domains still reveal themselves by redirecting, which is inherent to
  email-routed SSO.
- IdP client secrets are envelope-encrypted with a per-secret data key, bound to the company, and
  KEKs are identified by id and rotated by re-wrapping (AUTH_README.md).

## Consequences

- The signup and login emails do the work the API refuses to do. Email delivery becomes part of
  login (Mailpit in dev; a provider in the deploy round).
- A person who leaves a company keeps access through magic links on a verified domain until an
  admin deactivates them, or until SSO is connected (then the IdP decides). Companies that care
  should connect SSO; the UI should say so.
- Dev DNS is simulated in memory (`DNS_VERIFICATION_MODE=simulated`); a restart of auth forgets the
  records, not the verification.
- Sources: [RFC 8555 section 8.4](https://www.rfc-editor.org/rfc/rfc8555#section-8.4) (DNS
  challenge pattern), [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final) (GCM),
  [OWASP CSRF cheat sheet, verifying origin with standard headers](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html).
