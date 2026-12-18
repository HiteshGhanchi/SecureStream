# Runbook

Operator tasks for SecureStream. Each task lists the commands and how to tell it worked. Run commands
from the repository root. Ports and paths: [ARCHITECTURE.md](ARCHITECTURE.md), section 3.

- **dev**: `docker-compose.yml`, `make up`. Dev passwords and a dev signing key.
- **prod**: `docker-compose.prod.yml`, `make prod-up`. Secrets as files, no dev tools. Local only; nothing is
  deployed. [DEPLOY_NOTES.md](DEPLOY_NOTES.md) is an untested checklist for a VM.

Never run both stacks at once: they publish the same host ports, and `make prod-up` refuses while dev is up.

## 1. Start and stop

```bash
make up          # dev: build, start, wait for healthchecks (up to 300 s)
make ps          # dev: status
make down        # dev: stop, keep data
make reset       # dev: stop and delete data (the dev data is gone)
make prod-up     # prod: create missing secrets, build, start, wait
make prod-ps     # prod: status
make prod-down   # prod: stop, keep data (also stops the edge, observability and demo profiles)
make prod-reset  # prod: delete the data volumes; keeps .secrets/prod/
```

It worked when every long-running service is `healthy`, the one-shot jobs show `Exited (0)`
(`kafka-init`, `object-storage-init`, `media-migrate`; `auth-migrate` in prod), and
`curl -fsS http://localhost:8001/ready` returns JSON with `"signing_keys": "loaded"`.

Optional metrics (Prometheus 127.0.0.1:9090, Grafana 127.0.0.1:3000): `make obs-up` then `make obs-check`
(waits up to 60 s for every target), or `make prod-obs-up`. Dev Grafana login is `admin` / `admin` unless
`GRAFANA_ADMIN_PASSWORD` is set. In prod it is in `.secrets/prod/grafana_admin_password`.

HTTPS edge (prod only). Export these in the same shell as `make`; the Makefile does not read `.env`:

```bash
export APP_HOST=app.example.com API_HOST=api.example.com FILES_HOST=files.example.com ACME_EMAIL=you@example.com
export FRONTEND_URL=https://app.example.com API_URL=https://api.example.com STORAGE_URL=https://files.example.com
make prod-edge-up
```

It worked when `docker compose -f docker-compose.prod.yml --profile edge ps` shows `caddy` healthy and
`curl -sS -i https://api.example.com/ready` returns 200.

## 2. Secrets

Prod secrets are files in `.secrets/prod/` (folder mode 700). `make prod-secrets` runs inside `make prod-up`,
creates missing files, and never overwrites one (`N new secret file(s)` shows 0 when none were created).
The set includes the database passwords and URLs, `jwt_signing_key` (RSA 3072), `secrets_keks`, the Paddle
files, `playback_token_secret`, the S3 keys, `redis_acl`, `redis_url_gateway` and `grafana_admin_password`.

Keep an encrypted copy off the VM. Without `secrets_keks`, stored IdP client secrets cannot be decrypted:

```bash
tar -czf - .secrets/prod | gpg -c > ~/secrets-prod-$(date -u +%Y%m%d).tar.gz.gpg
```

**Billing is simulated in prod by default** (`BILLING_PROVIDER=fake`): any company admin can finish a checkout
without paying. Do not open the stack to other people until Paddle is set up.

### Rotate the JWT signing key

Old-key tokens stay valid for up to 10 minutes, and verifiers cache the JWKS for 5 minutes, so the old public
key stays published for about 15 minutes after the switch (ADR 0002,
[auth/AUTH_README.md](../auth/AUTH_README.md#signing-keys-and-rotation)).

The prod compose file reads the old public keys from `JWT_PREVIOUS_PUBLIC_KEY_PATHS`, a JSON list that
defaults to `[]`. The `auth` service mounts `.secrets/prod/jwt_previous/` read-only at `/run/jwt_previous`,
and `make prod-secrets` creates that folder. Compose reads the variable from the shell, or from a `.env`
file next to `docker-compose.prod.yml`.

After an encrypted backup of `.secrets/prod`:

```bash
# 1. Save the current public key where auth can read it.
openssl pkey -in .secrets/prod/jwt_signing_key -pubout -out .secrets/prod/jwt_previous/old.pem
chmod 644 .secrets/prod/jwt_previous/old.pem
# 2. Make the new private key, and take the old one out of the project.
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out .secrets/prod/jwt_signing_key.new
mv .secrets/prod/jwt_signing_key <offline backup folder>/   # the old private key leaves the project
mv .secrets/prod/jwt_signing_key.new .secrets/prod/jwt_signing_key
chmod 644 .secrets/prod/jwt_signing_key   # containers run as other users; prod-secrets.sh makes the same mode
# 3. Keep the old public key accepted, and restart auth.
export JWT_PREVIOUS_PUBLIC_KEY_PATHS='["/run/jwt_previous/old.pem"]'
docker compose -f docker-compose.prod.yml up -d --force-recreate auth billing-reconcile
```

It worked when `curl -fsS http://localhost:8001/auth/.well-known/jwks.json` lists two keys with different
`kid`s and a new sign-in works. After 15 minutes, stop publishing the old key:

```bash
unset JWT_PREVIOUS_PUBLIC_KEY_PATHS    # or remove the line from .env
rm .secrets/prod/jwt_previous/old.pem
docker compose -f docker-compose.prod.yml up -d --force-recreate auth billing-reconcile
```

It worked when the JWKS lists one key again. Leave the variable unset afterwards: while it is set, auth reads
the file it names when it starts, and does not start without it. In dev, `make reset` makes a new key and
signs everyone out.

### Rotate the KEK (IdP client secrets)

`SECRETS_ACTIVE_KEK` names the KEK that new secrets are wrapped with. The prod compose file reads it from the
environment and defaults to `prod-1`. The keys themselves are in `.secrets/prod/secrets_keks` (JSON). Steps from
[auth/AUTH_README.md](../auth/AUTH_README.md#envelope-encryption):

```bash
openssl rand -hex 32       # the new key value
# 1. edit .secrets/prod/secrets_keks to hold both: {"prod-1": "<old>", "prod-2": "<new>"}
# 2. make prod-2 the active key, and restart auth and billing-reconcile:
export SECRETS_ACTIVE_KEK=prod-2
docker compose -f docker-compose.prod.yml up -d --force-recreate auth billing-reconcile
# 3. re-wrap the stored data keys:
docker compose -f docker-compose.prod.yml exec auth python rotate_secrets.py
```

It worked when step 3 ends with `Secrets per key id now: {...}` listing only `prod-2` (or `{}` when no company
has SSO). Only then remove `prod-1` from `.secrets/prod/secrets_keks` and recreate `auth` and `billing-reconcile`
again. **Removing `prod-1` before the re-wrap makes those client secrets unreadable.**

From then on, keep `SECRETS_ACTIVE_KEK=prod-2` set (in the shell, or in `.env`) for every `up` and for
`make prod-up`. If it is unset, the default `prod-1` is used. That key no longer exists, and auth refuses to
start with `SECRETS_ACTIVE_KEK must be one of the ids in SECRETS_KEKS`.

### Paddle keys (sandbox)

Only with `BILLING_PROVIDER=paddle`. The settings refuse live keys (`pdl_live_`):

```bash
export BILLING_PROVIDER=paddle PADDLE_CLIENT_TOKEN='test_...'
export PADDLE_PRODUCT_IDS='{"pro_...": "pro", "pro_...": "business"}'
export PADDLE_PRICE_IDS='{"pro": "pri_...", "business": "pri_..."}'
printf '%s\n' 'pdl_sdbx_apikey_...' > .secrets/prod/paddle_api_key
printf '%s\n' '<notification destination secret>' > .secrets/prod/paddle_webhook_secret
docker compose -f docker-compose.prod.yml up -d --force-recreate auth billing-reconcile
```

The sandbox notification destination is `https://<API host>/auth/billing/webhooks/paddle`
([checkout steps](../auth/AUTH_README.md#testing-against-paddles-sandbox)). It worked when
`curl -fsS http://localhost:8001/auth/billing/plans` names `paddle` as the provider and the destination shows
200 deliveries.

## 3. Health checks

| What | Command | Healthy |
|---|---|---|
| Gateway alive | `curl -fsS http://localhost:8001/health` | `{"status":"ok"}` |
| Gateway ready | `curl -sS -o /dev/null -w '%{http_code}\n' http://localhost:8001/ready` | `200` (Redis `down` does not fail it) |
| Frontend | `curl -fsS http://localhost:5173/healthz` | `ok` |
| auth (not published) | `exec auth python -c "import urllib.request as u; print(u.urlopen('http://127.0.0.1:8000/ready').status)"` | `200` |
| media-service (not published) | `exec media-service node -e "fetch('http://127.0.0.1:8002/ready').then(r => console.log(r.status))"` | `200` |
| media-worker, video-processor | `exec video-processor node -e "fetch('http://127.0.0.1:9464/ready').then(r => console.log(r.status))"` | `200` (same for media-worker) |
| Everything | `make ps` or `make prod-ps` | all `healthy` |

`exec` rows run in the container: `docker compose -f docker-compose.prod.yml exec <service> ...` (drop `-f` in dev).
A worker's `/ready` is true once connected. A consumer that dies later, with the process still running, is not
detected; the container restarts only when the process exits.

## 4. Logs and tracing one request

Each service writes one JSON object per line (`ts`, `level`, `service`, `msg`, `request_id` when known).
`make logs` (dev) and `make prod-logs` (prod) follow all services.

Responses carry `X-Request-Id`, and error bodies carry `request_id`. To choose your own id (letters, digits,
`.`, `_`, `:`, `-`; up to 128 characters):

```bash
curl -sS -i -H 'X-Request-Id: runbook-demo-1' http://localhost:8001/health | grep -i x-request-id
make trace ID=runbook-demo-1     # dev only; needs jq on the host
```

`make trace` prints every line with that id from the five services, sorted by time. It worked when the gateway
`request` line appears. For an upload, use the `X-Request-Id` of the `upload-complete` call. `make trace` reads
the dev stack, so for prod use:

```bash
docker compose -f docker-compose.prod.yml logs --no-color api-gateway auth media-service media-worker video-processor | grep -F 'runbook-demo-1'
```

## 5. Backup and restore

```bash
make backup          # dev: both databases
make prod-backup     # prod
```

It writes `backups/<UTC timestamp>/` (`auth.dump`, `media.dump`, `SHA256SUMS`, `manifest.txt`) and keeps the
newest 7 (`BACKUP_KEEP`). It worked when `(cd backups/<timestamp> && sha256sum -c SHA256SUMS)` prints OK for
both dumps. Copy backups off the machine (DEPLOY_NOTES has the `rsync` step).

**Object storage is not in the backup.** Videos live in the `object_storage_data` volume (named
`<project>_object_storage_data`). After a database restore, rows can point at files that are gone. Snapshot
that volume separately.

Restore into a scratch database first. The live database is not touched:

```bash
make restore FILE=backups/<timestamp>/media.dump TARGET=mediastream_restore_check        # dev
make prod-restore FILE=backups/<timestamp>/media.dump TARGET=mediastream_restore_check    # prod
```

It worked when it prints `restored ... into mediastream_restore_check`. Check it, then drop it (prod user
`securestream`; dev user `postgres`):

```bash
docker compose -f docker-compose.prod.yml exec media-postgres psql -U securestream -d postgres -c 'drop database mediastream_restore_check'
```

Restore over the live database (destructive). Restore both dumps from the same backup run:

```bash
make prod-restore FILE=backups/<timestamp>/auth.dump CONFIRM=yes     # dev: make restore ... CONFIRM=yes
make prod-restore FILE=backups/<timestamp>/media.dump CONFIRM=yes
```

The script checks `SHA256SUMS` (it refuses a dump without one unless `NO_VERIFY=yes`), stops the writers
(auth, billing-reconcile, api-gateway for `auth.dump`; media-service, media-worker for `media.dump`), and
restores into a scratch database first. If that fails, the live database is untouched. Then it recreates the
live database and restores it in one transaction, and starts the writers again.

If the live step fails after the database was emptied, the script prints `LIVE RESTORE FAILED: ... services left
stopped; rerun with <file>` and exits 1. The services stay stopped on purpose. Fix the cause, run the same
command again, and do not start the services by hand.

## 6. Demo data

`companya.com` and `companyb.com` (both verified) are created by auth at start in dev, and by
`auth-demo-bootstrap` in prod. Their owners sign in through the Keycloak stand-in, with the password published
in `keycloak/import/`.

```bash
make up && make demo-seed            # dev; needs ffmpeg on this machine
make prod-up && make prod-seed       # prod: creates the companies, then uploads
```

Each owner gets two short videos (each must reach `ready`, up to 5 minutes) and one share to an outside address.
Invitations land in Mailpit at http://localhost:8025. It worked when the last line starts with `done: sign in at`.
A re-run skips existing titles. **Never run `make prod-seed` where there are real users**: the demo passwords are
published in the repository.

## 7. Billing reconciliation

The job compares local billing state with the provider and repairs through the webhook path. The design is in
[ADR 0014](adr/0014-billing-reconciliation.md).

```bash
make billing-reconcile           # dev: dry run, changes nothing
APPLY=1 make billing-reconcile   # dev: repair
docker compose -f docker-compose.prod.yml exec billing-reconcile python -m app.jobs.reconcile_billing   # prod: dry run
```

Prod repairs (`--apply`) when its service starts and every 6 hours; read it with
`docker compose -f docker-compose.prod.yml logs billing-reconcile`. Each run writes one JSON line,
`"msg": "reconcile finished"`, with the counters as top-level keys. Its `level` is `warning` when a person must
look, `info` otherwise. A dry run reports what an applied run would change.

| Key | Meaning | Action |
|---|---|---|
| `applied` | Repairs written (a list; count it) | check the count |
| `failed` | A repair did not take effect (unmatched, ignored, already recorded) | look |
| `skipped` | The webhook path judged the snapshot stale (our row is newer) | none |
| `plans_changed` | Companies whose plan changed | none |
| `remote_missing` | A local subscription the provider does not know | look |
| `unparseable` | Provider data that could not be read; the run goes on | look |
| `remote_older` | The provider's state is older than ours | look |
| `multiple_live` | Companies with two live subscriptions (the billing page warns the owner) | look |
| `unmatched_webhooks_7d` | Webhooks from the last 7 days that match no company | look; falls as they age out |
| `checked_subscriptions`, `checked_checkouts` | How many were compared | none |

Exit code of `make billing-reconcile`: `0` nothing needs a person; `1` something does (any "look" row, so
unmatched webhooks keep it at 1 for up to a week); `2` the run itself failed, see the traceback.

## 8. OpenAPI documents

```bash
make openapi
```

It regenerates `auth/openapi.json`, `api-gateway/openapi.json` and `media-service/openapi.json` (needs the dev
virtualenvs from `make setup`). It worked when `git diff --stat -- '*openapi.json'` shows only the changes you
expected. A stale document fails its service's test, so run `make test-unit` before committing.

## 9. Upgrades and migrations

Schema changes run as one-shot jobs before the services that need them: `auth-migrate` (`alembic upgrade head`)
and `media-migrate` (`prisma migrate deploy`). If a job fails, the services waiting for it do not start.

```bash
make prod-backup                              # 1. note the backup folder
git pull                                      # 2. new code
make prod-config-check                        # 3. checks the prod compose file (needs no secrets)
make prod-up                                  # 4. rebuild, migrate, start
docker compose -f docker-compose.prod.yml ps -a auth-migrate media-migrate   # 5. both Exited (0)
make prod-ps                                  # 6. all healthy
```

If a job fails, read its logs, fix the cause, and run `make prod-up` again. If the schema is damaged, restore the
step-1 backup (section 5). The repository has no tested downgrade; to go back, restore that backup and start the
older code.

## 10. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `Not current leader` in `object-storage-init` logs, or `make up` fails on that job on a first start | SeaweedFS is not leader for a few seconds after its first start | The job retries for about 60 s by itself. If it still fails, run `make up` again and check the job logs end with the bucket lines |
| `port is already allocated` on a host port, usually 5432 | A local Postgres or other program uses it | `AUTH_DB_PORT=55432 make up`, then `make test AUTH_DB_PORT=55432`. Other ports (`MEDIA_DB_PORT`, `REDIS_PORT`, `KAFKA_PORT`, `S3_PORT`) are in `.env.example` |
| api-gateway: `Rate limiting disabled: Redis refused the rate-limit script` (error) | Redis refused the script. In prod, usually the ACL: the gateway user lacks a command, or `redis_url_gateway` has the wrong password | Compare `.secrets/prod/redis_acl` with `infra/redis/users.acl.template`, and `redis_url_gateway` with `redis_gateway_password`. Fix the file by hand (`prod-secrets` never overwrites), then `docker compose -f docker-compose.prod.yml up -d --force-recreate redis api-gateway`. Until fixed, nothing is rate limited |
| api-gateway: `Rate limiting disabled for 5s: Redis unavailable` (warning) | Redis is down, or slower than 0.25 s | `docker compose ps redis`, then `docker compose logs redis`. The gateway keeps serving (fail open, ADR 0007) |
| 401 on every call after a signing key change | The old public key left the JWKS while its tokens were still valid, or the new key is not published yet | Put the old public key back in `JWT_PREVIOUS_PUBLIC_KEY_PATHS`, recreate auth, check the JWKS lists two keys. The gateway refetches the JWKS for an unknown `kid` (at most every 30 s) |
| `403 plan_limit_reached` on an upload or a share | The plan limit is used up. `details.limit` says which: `storage`, `transcode_minutes` or `active_links` | `GET /api/media/usage` shows usage. Storage: delete videos. Links: revoke them. Minutes reset on the first of the UTC month; deleting a video does not return them. Seats answer `409 seat_limit_reached` |
| Upload stuck in `uploaded` | The outbox relay has not published `video.uploaded` | media-worker logs: `outbox relay failed`. Check Kafka is healthy. The `OutboxStuck` alert fires after 5 minutes |
| Upload stuck in `processing`, or still `uploaded` after the relay published | video-processor is down, busy or retrying | `docker compose logs video-processor` (`processing video`, `giving up after retries`). Lag: `docker compose exec kafka /opt/kafka/bin/kafka-consumer-groups.sh --bootstrap-server kafka:9094 --describe --group video-processor`. Failed jobs: `docker compose exec kafka /opt/kafka/bin/kafka-console-consumer.sh --bootstrap-server kafka:9094 --topic video.dlq --from-beginning --max-messages 5`. A `failed` video cannot be retried; the user uploads again |
| Recipient never gets the invitation or the code | Mail goes only to Mailpit, which relays nothing | Read the inbox at http://localhost:8025 (prod: loopback, or a tunnel as in DEPLOY_NOTES). Expected until real SMTP is set in the compose file |
| Paddle webhooks answer 400, or `BillingWebhookProblems` fires | `paddle_webhook_secret` differs from the destination's secret | Put the destination's secret in `.secrets/prod/paddle_webhook_secret`, recreate auth and billing-reconcile, check the destination's deliveries |
| Gateway `/ready` answers 503 | auth is down, or its signing keys are not loaded | `docker compose logs auth`, then `curl -fsS http://localhost:8001/auth/.well-known/jwks.json` |
| `make prod-up`: "The dev stack is running" | Both stacks publish the same host ports | `make down`, then `make prod-up` |
| `make prod-edge-up`: "set APP_HOST" (or another variable) | The variables are not exported in this shell | Export them in the same shell as `make` (section 1) |
| `make trace` prints nothing for a prod request | The script reads the dev stack | Use the `grep -F` command in section 4 |
