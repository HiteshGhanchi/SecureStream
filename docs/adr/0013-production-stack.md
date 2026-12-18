# ADR 0013: Production stack, run locally first

- Status: accepted
- Date: 2026-12-18
- Builds on: ADR 0002 (every service verifies tokens itself), ADR 0012 (image and runtime hardening)

## Context

F13 makes the project fit to deploy: production images, secrets that are not in the environment, no
dev tools, backups, and checks in CI. This round stays local. Nothing is deployed to a cloud or a VM;
the first real deployment is a later round (ROADMAP, section 1).

So the stack has to be production-shaped on one machine, and the dev stack (`docker-compose.yml`)
must keep its conveniences: dev passwords, a dev signing key, hot reload and the seed. Both stacks
publish the same host ports, so only one runs at a time (`make prod-up` refuses while dev is up).

## Options

Where the production setup lives:

1. Kubernetes or ECS. Full orchestration, managed secrets and rolling deploys. Rejected: out of scope
   for a local-first round. It would add a cluster to run before the app is proven on one machine.
2. One compose file with profiles for dev and prod. Rejected: dev conveniences (dev image targets with
   the seed and reload, the dev signing key, dev passwords) would leak into prod unless every line
   were guarded. One missed guard is a production leak.
3. A separate `docker-compose.prod.yml` that reuses the third-party services of `docker-compose.yml`
   with `extends`. Chosen.

Where secrets live:

1. Environment variables. Rejected: they show in `docker inspect` and are easy to log.
2. Docker swarm secrets. Rejected: they need swarm mode, which a single host does not need. Compose
   file secrets give the same `/run/secrets/` mount without it.
3. One file per secret, mounted under `/run/secrets/`. Chosen.

## Decision

- **A separate compose project.** `docker-compose.prod.yml` sets `name: securestream-prod`. Keycloak,
  Mailpit, Kafka, `kafka-init`, `object-storage-init` and Prometheus are reused from
  `docker-compose.yml` with `extends`, so their image pins live in one place.
  `scripts/prod-config-check.sh` fails if the pins drift apart.
- **Secrets are files.** `scripts/prod-secrets.sh` writes one file per secret into `.secrets/prod/` and
  never overwrites one. Compose mounts them under `/run/secrets/`. Each service gets the path in a
  `NAME_FILE` variable. A service reads only the named variables, and an empty secret file is refused.
  The prod-smoke workflow checks that no app container has a secret value in its environment.
- **Images and migrations.** Auth builds its `runtime` target: no seed, no `--reload`, no writable
  path. Its `dev` target is used only by the opt-in `auth-demo-bootstrap` service (profile `demo`),
  the one place `seed.py` runs. Migrations are one-shot jobs (`auth-migrate`, `media-migrate`), and the
  services that need the schema wait for them to complete.
- **No host ports for data.** Postgres, Redis and Kafka publish no host port. Redis needs a password:
  its ACL file (`infra/redis/users.acl.template`) turns the default user off and lets the gateway's user
  run only the commands of its rate-limit script.
- **Hardening.** App containers are read-only, run as non-root users, drop all capabilities
  (`cap_drop: ALL`), set `no-new-privileges`, and have a 64 MiB `/tmp` and a pid limit. Infrastructure
  containers keep `no-new-privileges`. All containers rotate their logs.
- **Stand-ins on loopback.** Keycloak (`start-dev`, standing in for a tenant's identity provider) and
  Mailpit (standing in for an SMTP relay) publish only on `127.0.0.1`, whatever `BIND_HOST` says.
  Keycloak keeps its dev admin login. Billing runs simulated (`BILLING_PROVIDER=fake`) unless Paddle
  sandbox credentials are set. A simulated checkout completes without payment.
- **Optional public edge.** The `edge` profile adds Caddy with automatic HTTPS for three hostnames
  (`APP_HOST`, `API_HOST`, `FILES_HOST`), in front of `frontend:8080`, `api-gateway:8001` and
  `object-storage:8333` (`infra/caddy/Caddyfile`). Caddy listens on ports 80 and 443. `BIND_HOST` must
  stay `127.0.0.1` behind it, and `make prod-edge-up` checks that.
- **Backups.** `scripts/backup-db.sh` dumps both databases in pg_dump's custom format, writes
  `SHA256SUMS`, and keeps the newest 7 backups. `scripts/restore-db.sh` restores first into a scratch
  database. A restore over the live database stops the writers, recreates the live database, restores
  it in one transaction, and starts the writers again. If the live step fails after the database was
  emptied, the services stay stopped on purpose. Object storage is not in the backup.
- **Guards.** `scripts/prod-config-check.sh` checks that third-party image pins match the dev file, that
  no dev-only value is set, that no secret or password is inline (including inside URLs), that auth
  builds its runtime target, that the data services publish no host port, and that the stand-ins stay
  on loopback. The `prod-smoke` workflow runs that check, starts the stack, probes it (readiness,
  no seed, no reload, no secrets in the environment, non-root, read-only), runs the Playwright journey,
  and runs a backup and restore drill. It runs when the relevant paths change, weekly, and by hand.

## Consequences

- One command set (`make prod-secrets prod-up`) starts a production-shaped stack on one machine. The
  dev stack is unchanged.
- Drift between the dev and prod image pins is caught in CI. Other settings that the two files share
  are not checked, so a change to one file must be copied to the other by hand.
- **The stack has never run on a real VM.** Nothing here has been tested with a real DNS name, Caddy
  obtaining a certificate, a host firewall, disk sizing, or a host reboot. `docs/DEPLOY_NOTES.md` is an
  untested checklist for that step.
- Keycloak and Mailpit are stand-ins, not part of a deployment. Billing is simulated by default. The
  Paddle sandbox run is not done.
- Next steps, in order: one real run on a VM with a domain (a later round), then the Paddle sandbox
  run described in `auth/AUTH_README.md`.

Sources (not fetched again in this pass; check before relying on them):

- [Compose `extends`](https://docs.docker.com/reference/compose-file/extends/) and
  [Compose secrets](https://docs.docker.com/reference/compose-file/secrets/).
- [Redis ACL](https://redis.io/docs/latest/operate/oss_and_stack/management/security/acl/).
- [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https).
