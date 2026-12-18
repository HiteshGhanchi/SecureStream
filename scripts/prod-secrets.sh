#!/usr/bin/env bash
# Generates the secrets of the local production stack (docker-compose.prod.yml) into .secrets/prod/,
# one file per secret, mounted by compose under /run/secrets/. Never overwrites a file: the database
# volumes keep the password they were created with. Delete .secrets/prod/ together with the volumes
# (`make prod-reset`) to start again. Needs openssl.
set -euo pipefail

cd "$(dirname "$0")/.."
# Fixed on purpose: docker-compose.prod.yml mounts exactly this folder.
DIR=".secrets/prod"
command -v openssl > /dev/null || { echo "needs openssl"; exit 1; }
mkdir -p "$DIR"
chmod 700 .secrets "$DIR"
# Old public signing keys stay here while a key rotation is in progress (compose mounts this folder).
mkdir -p "$DIR/jwt_previous"
# The auth container runs as another user and must be able to read the old public keys placed here.
chmod 755 "$DIR/jwt_previous"
# Containers run as other users (10001, 1000, 101) and compose secrets keep the host owner, so the
# files are world-readable inside a directory only this user can open.
umask 022

created=0
hex() { local v; v="$(openssl rand -hex "${1:-32}")" && [[ -n "$v" ]] || { echo "openssl failed" >&2; exit 1; }; printf '%s' "$v"; }
put() { # put NAME VALUE: write once
  local file="$DIR/$1"
  if [[ -e "$file" ]]; then return; fi
  # A failed command substitution (no openssl, no entropy) gives an empty value: stop, write nothing.
  # Composite values (a JSON or URL around a generated part) are built from variables checked below.
  [[ -n "$2" ]] || { echo "empty value for $1"; exit 1; }
  # Written under another name and moved, so an interrupted run never leaves half a file behind.
  printf '%s\n' "$2" > "$file.tmp"
  chmod 644 "$file.tmp"
  mv -- "$file.tmp" "$file"
  created=$((created + 1))
  echo "created $file"
}
get() { head -n1 "$DIR/$1"; }

put auth_db_password "$(hex)"
put media_db_password "$(hex)"
put auth_database_url "postgresql+asyncpg://securestream:$(get auth_db_password)@auth-postgres:5432/securestream_auth"
put media_database_url "postgresql://securestream:$(get media_db_password)@media-postgres:5432/mediastream_db"

if [[ ! -e "$DIR/jwt_signing_key" ]]; then
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$DIR/jwt_signing_key.tmp" 2> /dev/null
  chmod 644 "$DIR/jwt_signing_key.tmp"
  mv -- "$DIR/jwt_signing_key.tmp" "$DIR/jwt_signing_key"
  created=$((created + 1))
  echo "created $DIR/jwt_signing_key"
fi
kek="$(hex)"
put secrets_keks "{\"prod-1\": \"$kek\"}"
put paddle_webhook_secret "$(hex)"  # replace with the notification destination's secret for real Paddle
put paddle_api_key "not-configured"   # replace with the sandbox API key to use BILLING_PROVIDER=paddle
put playback_token_secret "$(hex)"

id8="$(hex 8)"
put s3_media_access_key "media-$id8"
put s3_media_secret_key "$(hex)"
id8="$(hex 8)"
put s3_processor_access_key "processor-$id8"
put s3_processor_secret_key "$(hex)"
if [[ ! -e "$DIR/s3_config" ]]; then
  sed -e "s/@MEDIA_ACCESS_KEY@/$(get s3_media_access_key)/" \
      -e "s/@MEDIA_SECRET_KEY@/$(get s3_media_secret_key)/" \
      -e "s/@PROCESSOR_ACCESS_KEY@/$(get s3_processor_access_key)/" \
      -e "s/@PROCESSOR_SECRET_KEY@/$(get s3_processor_secret_key)/" \
      infra/seaweedfs/s3.prod.json.template > "$DIR/s3_config.tmp"
  chmod 644 "$DIR/s3_config.tmp"
  mv -- "$DIR/s3_config.tmp" "$DIR/s3_config"
  created=$((created + 1))
  echo "created $DIR/s3_config"
fi

put redis_gateway_password "$(hex)"
if [[ ! -e "$DIR/redis_acl" ]]; then
  # ACL files take no comments: drop the template's header.
  sed -e '/^#/d' -e "s/@GATEWAY_PASSWORD@/$(get redis_gateway_password)/" infra/redis/users.acl.template > "$DIR/redis_acl.tmp"
  chmod 644 "$DIR/redis_acl.tmp"
  mv -- "$DIR/redis_acl.tmp" "$DIR/redis_acl"
  created=$((created + 1))
  echo "created $DIR/redis_acl"
fi
put redis_url_gateway "redis://gateway:$(get redis_gateway_password)@redis:6379/0"

put grafana_admin_password "$(hex 16)"

echo "$created new secret file(s) in $DIR"
