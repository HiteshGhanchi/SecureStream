#!/usr/bin/env bash
# Checks docker-compose.prod.yml (F13): the same third-party image pins as the dev file, and none of
# the dev-only settings. Runs without the secrets (it only renders the config).
set -euo pipefail
cd "$(dirname "$0")/.."

fail=0
dev_images=$(docker compose -f docker-compose.yml --profile observability config --images | sort -u)
prod_config=$(docker compose -f docker-compose.prod.yml --profile observability config --no-interpolate 2> /dev/null \
  || docker compose -f docker-compose.prod.yml --profile observability config)
prod_images=$(docker compose -f docker-compose.prod.yml --profile observability config --images | sort -u)

# Every third-party image in prod is pinned the same way as in dev.
while read -r image; do
  case "$image" in securestream-*) continue ;; esac
  if ! grep -qxF "$image" <<< "$dev_images"; then
    echo "prod uses $image, which docker-compose.yml does not pin"
    fail=1
  fi
done <<< "$prod_images"

# Nothing from the dev setup leaks in.
check_absent() {
  if grep -qE -- "$1" <<< "$prod_config"; then
    echo "docker-compose.prod.yml contains $2"
    fail=1
  fi
}
check_absent '--reload' "--reload"
check_absent 'dev-only' "a dev-only value"
check_absent 'GF_AUTH_ANONYMOUS_ENABLED: "true"' "anonymous Grafana access"
check_absent 'VITE_DEV_TOOLS: "true"' "the frontend dev tools"
check_absent 'GENERATE_DEV_SIGNING_KEY' "the dev signing key generator"
check_absent 'COOKIE_SECURE: "false"' "insecure cookies"
check_absent 'source: \./(auth|api-gateway)$' "a source mount"
# SECRETS_ACTIVE_KEK only names a key and PADDLE_CLIENT_TOKEN is public by design, and JWT_PREVIOUS_PUBLIC_KEY_PATHS lists public key files. Keycloak (KC_*) is the stand-in tenant IdP and keeps its dev admin login; it is not deployed.
if grep -vE '^ +(KC_|SECRETS_ACTIVE_KEK:|PADDLE_CLIENT_TOKEN:|JWT_PREVIOUS_PUBLIC_KEY_PATHS:)' <<< "$prod_config" | grep -qE '[A-Z0-9_]*(PASSWORD|SECRET|KEY|KEKS|TOKEN|DATABASE_URL|REDIS_URL)[A-Z0-9_]*: [^/ ]'; then
  echo "docker-compose.prod.yml contains an inline secret"
  fail=1
fi

# A password inside a URL under any name (smtp://user:pass@host, postgres://user:pass@host).
if grep -vE '^ +KC_' <<< "$prod_config" | grep -qE '://[^/@ :]+:[^/@ ]+@'; then
  echo "docker-compose.prod.yml contains a password inside a URL"
  fail=1
fi

# auth and its migrations run the production image (only the opt-in demo bootstrap uses `dev`).
for svc in auth auth-migrate; do
  if ! docker compose -f docker-compose.prod.yml config --format json \
    | python3 -c "import json,sys; s=json.load(sys.stdin)['services']['$svc']; sys.exit(0 if s['build'].get('target') == 'runtime' else 1)"; then
    echo "$svc does not build auth's runtime target"
    fail=1
  fi
done

# Databases, Redis and Kafka publish no host port.
for svc in auth-postgres media-postgres redis kafka; do
  if docker compose -f docker-compose.prod.yml config --format json \
    | python3 -c "import json,sys; s=json.load(sys.stdin)['services']['$svc']; sys.exit(0 if s.get('ports') else 1)"; then
    echo "$svc publishes a host port"
    fail=1
  fi
done

# The stand-ins (dev admin login, an inbox with login codes) are loopback only, even with BIND_HOST=0.0.0.0.
for svc in keycloak mailpit; do
  if ! BIND_HOST=0.0.0.0 docker compose -f docker-compose.prod.yml config --format json \
    | python3 -c "import json,sys; s=json.load(sys.stdin)['services']['$svc']; sys.exit(0 if all(p['host_ip'] == '127.0.0.1' for p in s.get('ports', [])) else 1)"; then
    echo "$svc is published beyond loopback"
    fail=1
  fi
done

if [[ $fail -ne 0 ]]; then exit 1; fi
echo "docker-compose.prod.yml: ok"
