# Deploy notes: first demo on one VM

Nothing in this file has been run on a real VM or a real domain. The first run will need fixes.
Deploying is a later round (see [ROADMAP.md](ROADMAP.md), F13). Use this as a checklist to follow
and correct, not as a tested runbook.

This describes the production stack (`docker-compose.prod.yml`) behind the Caddy edge
(`make prod-edge-up`) on a single VM. It is for a demo. Do not put customer data on it.

The prod compose file and `make prod-edge-up` exist only on branch `code-review-left`, which is
not pushed yet. Push it, or copy the repo to the VM (see section 2).

## 1. Sizing

These numbers are estimates, not measurements.

- Target: 8 GB RAM, 2-4 vCPU, 40 GB or more of disk.
- The heavy parts are Kafka, Keycloak (a Java process) and FFmpeg. The video processor is capped at
  `PROCESSOR_MEM_LIMIT` (default `3g`).
- Measured in F11 ([ROADMAP.md](ROADMAP.md)): the app services that serve metrics use 67 to 114 MiB
  each. Prometheus and Grafana (optional, `make prod-obs-up`) use about 320 MiB together.
- Add 2 to 4 GB of swap as a safety net. A transcode under load can push an 8 GB machine into swap.

Prices are approximate. Check current pricing before you create anything.

| Provider | Size | Approx. cost | Notes |
|---|---|---|---|
| Hetzner Cloud | about 8 GB RAM | roughly 8-15 EUR/month | x86, the same architecture as a typical dev machine. |
| Oracle Cloud Always Free (Ampere ARM) | up to 4 OCPU, 24 GB | $0 | Creating the VM often fails with capacity errors. Idle instances can be reclaimed or terminated. Images must be arm64, and the project images are untested on arm64. |
| AWS EC2 (t3.large or t4g.large) | 2 vCPU, 8 GB | about $50-60+/month | Set a billing alarm before you start. t4g is ARM, so the same arm64 caveat applies. |

## 2. Access

1. Create an Ubuntu 24.04 VM and add your SSH public key when you create it.
2. Connect. The default user is `ubuntu` on AWS and Oracle, and `root` on Hetzner.

```bash
ssh -i ~/.ssh/<your-key> ubuntu@<VM_IP>
```

3. Firewall. Allow only SSH from your own IP, and ports 80 and 443 from anywhere.

```bash
sudo ufw default deny incoming
sudo ufw allow from <YOUR_IP> to any port 22 proto tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw enable
```

Docker writes its own firewall rules and can bypass ufw for published ports. The compose file binds
everything except Caddy to `127.0.0.1`, so check after start (section 5).

4. Never publish Postgres, Redis, Kafka, Keycloak or Mailpit on a public address. The prod compose
   file publishes no host port for Postgres, Redis or Kafka. Keycloak and Mailpit bind to
   `127.0.0.1` only.
5. Install Docker Engine with the Compose plugin (follow the Ubuntu steps at docs.docker.com), then
   install the other tools.

```bash
sudo apt-get update && sudo apt-get install -y git make openssl
docker compose version
```

6. Get the code. Either push the branch and clone it, or copy the working tree from your laptop.
   Do not copy a local `.secrets/` folder unless you mean to reuse those secrets.

```bash
git clone <repo-url> && cd SecureStream && git checkout code-review-left
```

7. DNS. Create three A records that point to the VM's public IP:

```
app.example.com    A  <VM_IP>
api.example.com    A  <VM_IP>
files.example.com  A  <VM_IP>
```

Wait until they resolve (`dig +short app.example.com`). Caddy needs them to get certificates.

## 3. Configuration

Export these in the shell where you run `make`. The Makefile checks the shell environment, not
`.env`, so a value that exists only in `.env` fails the check.

```bash
export APP_HOST=app.example.com
export API_HOST=api.example.com
export FILES_HOST=files.example.com
export ACME_EMAIL=you@example.com
export FRONTEND_URL=https://app.example.com
export API_URL=https://api.example.com
export STORAGE_URL=https://files.example.com
```

- `APP_HOST`, `API_HOST`, `FILES_HOST`: hostnames only, no scheme. Caddy serves the app, the API
  gateway and object storage under these names.
- `ACME_EMAIL`: contact address for Let's Encrypt.
- `FRONTEND_URL`, `API_URL`, `STORAGE_URL`: full `https://` addresses. They feed CORS, the redirect
  after sign-in, the storage CORS origin, and the frontend build. `API_URL` is built into the
  frontend, so change it only with a rebuild (`make prod-edge-up` builds).
- `BIND_HOST` must stay `127.0.0.1` or stay unset. `make prod-edge-up` refuses anything else.

Start the stack:

```bash
make prod-edge-up
```

This creates the missing files in `.secrets/prod/` (existing files are kept), builds the images and
starts everything with the `edge` profile. On first start Caddy requests a certificate for each of
the three names. Ports 80 and 443 must be reachable from the internet for that to work.

## 4. What must change before real use

Be blunt: this stack is not safe for other people yet.

- **Billing is fake by default.** `BILLING_PROVIDER` defaults to `fake`, so any company admin can
  finish a checkout without paying. Before anyone else uses the box, switch to the Paddle sandbox.
  Export these, then write the two secret files:

```bash
export BILLING_PROVIDER=paddle
export PADDLE_CLIENT_TOKEN=<sandbox client token>
export PADDLE_PRODUCT_IDS='<JSON, see the billing section of auth/AUTH_README.md>'
export PADDLE_PRICE_IDS='<JSON, same section>'
printf '%s\n' '<sandbox API key>' > .secrets/prod/paddle_api_key
printf '%s\n' '<notification destination secret>' > .secrets/prod/paddle_webhook_secret
```

`paddle_api_key` holds the placeholder `not-configured` until you replace it. Compose reads the
secret files only when a container starts, so recreate the services that use them:

```bash
docker compose -f docker-compose.prod.yml --profile edge up -d --force-recreate auth billing-reconcile
```

In the Paddle sandbox, point the notification destination at
`https://api.example.com/auth/billing/webhooks/paddle`.

- **Keycloak is a stand-in.** It runs in dev mode with the dev admin login and the demo realms. The
  demo realms only accept localhost redirect URIs, so demo SSO sign-in will not work on your domain.
  Real tenants bring their own identity provider.
- **Mailpit is not a mail relay.** Invitations and one-time codes go to Mailpit's inbox and reach no
  one. `docker-compose.prod.yml` sets `SMTP_URL: smtp://mailpit:1025` as a literal value in the
  `auth` and `media-service` environment. Exporting a different `SMTP_URL` does nothing. Real mail
  needs an edit to that file, which is not part of this round. To read the demo inbox, tunnel to it
  from your laptop:

```bash
ssh -i ~/.ssh/<your-key> -L 8025:127.0.0.1:8025 ubuntu@<VM_IP>
# then open http://localhost:8025 in your browser
```

- **Secrets live on the VM disk** in `.secrets/prod/`. That folder holds the database passwords (the
  database volumes keep the passwords they were created with), `secrets_keks` (needed to decrypt
  identity provider client secrets) and the signing key. Back it up separately, encrypted, and off
  the VM:

```bash
tar -czf - .secrets/prod | gpg -c > ~/secrets-prod-$(date -u +%Y%m%d).tar.gz.gpg
```

- **Backups stay on the VM until you copy them.** `make prod-backup` writes
  `backups/<UTC timestamp>/` with `auth.dump`, `media.dump`, `SHA256SUMS` and `manifest.txt`. It keeps
  the newest 7 (`BACKUP_KEEP`). Copy them to your laptop or other storage:

```bash
make prod-backup
rsync -av ubuntu@<VM_IP>:SecureStream/backups/ ./vm-backups/
```

Restore with `make prod-restore` (plain `make restore` targets the dev stack), or call the script with
`COMPOSE` set as below. First restore into a scratch database:

```bash
COMPOSE="docker compose -f docker-compose.prod.yml" ./scripts/restore-db.sh backups/<ts>/media.dump --target mediastream_restore_check
```

Then, only when you mean it, restore over the live database. This stops the services that write to
it, and restores in one transaction:

```bash
COMPOSE="docker compose -f docker-compose.prod.yml" ./scripts/restore-db.sh backups/<ts>/auth.dump --yes
```

- **Object storage is not in the database backup.** Video files are in the SeaweedFS volume
  (`object_storage_data`). Back that up separately (for example a disk snapshot). Without it, restored
  database rows can point at video files that no longer exist.
- **HSTS is set by Caddy** (`max-age=31536000`, one year). Once a browser has seen it, that browser
  refuses plain HTTP to the host for a year. Turn it on only after HTTPS works.
- **Paddle origins in the CSP are not checked in a browser** (ROADMAP F10). Checkout may be blocked
  by the Content-Security-Policy until someone checks it.

## 5. Verify after start

Check that the services are up. The edge profile must be named, or `caddy` is missing from the list.
The one-shot jobs (`auth-migrate`, `media-migrate`, `kafka-init`, `object-storage-init`) should show
as exited with code 0.

```bash
docker compose -f docker-compose.prod.yml --profile edge ps
```

Check the API through the public name:

```bash
curl -sS -i https://$API_HOST/ready
```

Open `https://$APP_HOST` in a browser and check the certificate. Optional, for the two demo companies
(sign-in still needs the stand-in Keycloak, see section 4):

```bash
docker compose -f docker-compose.prod.yml --profile demo run --rm auth-demo-bootstrap
```

Check the rate limiter. This should print nothing:

```bash
docker compose -f docker-compose.prod.yml logs api-gateway | grep 'Rate limiting disabled'
```

Any line means Redis refused the rate-limit script or is down. The gateway then fails open and does
not limit requests (ADR 0007).

Check that only ports 22, 80 and 443 listen on all addresses. Everything else should be on
`127.0.0.1`:

```bash
sudo ss -tlnp
```

## 6. Cost and safety

- Snapshot the VM before the first run, and again before any change to `.secrets/prod/` or the volumes.
- Stop the VM when you are not using it. Most clouds still charge for the disk and some for the IP.
  Destroy it when you are done, after copying the backups off.
- Keep a static IP (a Hetzner primary IP, an AWS Elastic IP). A changed IP breaks the DNS records.
- Rebuilding the VM and requesting new certificates again and again can hit Let's Encrypt limits.
  Keep the `caddy_data` volume if you can.
- `make prod-reset` deletes every data volume. Keep that in mind before you run it.
- Turn off fake billing (section 4) before you invite anyone.
- Never put real customer data on this box.
