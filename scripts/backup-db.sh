#!/usr/bin/env bash
# Backs up both databases with pg_dump's custom format (compressed, restorable selectively), run
# inside each postgres container so client and server versions match (F13, docs/RUNBOOK.md).
#
#   scripts/backup-db.sh                       # dev stack
#   COMPOSE="docker compose -f docker-compose.prod.yml" scripts/backup-db.sh   # production stack
#
# Writes backups/<UTC timestamp>/{auth,media}.dump, SHA256SUMS and manifest.txt, and keeps the
# newest $BACKUP_KEEP backups (default 7). Object storage is not included (see the runbook).
set -euo pipefail
cd "$(dirname "$0")/.."

COMPOSE="${COMPOSE:-docker compose}"
BACKUP_DIR="${BACKUP_DIR:-backups}"
BACKUP_KEEP="${BACKUP_KEEP:-7}"
[[ "$BACKUP_KEEP" =~ ^[1-9][0-9]*$ ]] || { echo "BACKUP_KEEP must be a number of at least 1"; exit 2; }
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
final="$BACKUP_DIR/$stamp"
# Written under a hidden name and renamed at the end, so a failed run never leaves a folder that
# looks like a backup (and never counts towards retention).
mkdir -p "$BACKUP_DIR"
tmp="$(mktemp -d "$BACKUP_DIR/.tmp-XXXXXX")"
out="$tmp"
chmod 700 "$BACKUP_DIR" "$out"
trap 'rm -rf -- "$tmp"' EXIT

declare -A SERVICES=([auth]=auth-postgres [media]=media-postgres)
{
  echo "created_utc: $stamp"
  echo "compose: $COMPOSE"
} > "$out/manifest.txt"

for name in auth media; do
  svc="${SERVICES[$name]}"
  echo "==> $name ($svc)"
  # Uses the container's own POSTGRES_USER and POSTGRES_DB over the local socket.
  $COMPOSE exec -T "$svc" sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --no-owner' > "$out/$name.dump"
  version=$($COMPOSE exec -T "$svc" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "show server_version"')
  db=$($COMPOSE exec -T "$svc" sh -c 'echo "$POSTGRES_DB"')
  tables=$($COMPOSE exec -T "$svc" sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "select count(*) from information_schema.tables where table_schema = '"'"'public'"'"'"')
  echo "$name: database=$db postgres=$version tables=$tables bytes=$(wc -c < "$out/$name.dump")" >> "$out/manifest.txt"
done

(cd "$out" && sha256sum auth.dump media.dump > SHA256SUMS)
[[ ! -e "$final" ]] || { echo "$final already exists (another backup in the same second); try again"; exit 1; }
mv -- "$out" "$final"
out="$final"
echo "backup written to $out"
cat "$out/manifest.txt"

# Keep the newest $BACKUP_KEEP backups.
mapfile -t all < <(find "$BACKUP_DIR" -mindepth 1 -maxdepth 1 -type d -name '20*Z' | sort)
excess=$(( ${#all[@]} - BACKUP_KEEP ))
for (( i = 0; i < excess; i++ )); do
  old="${all[$i]}"
  rm -f -- "$old/auth.dump" "$old/media.dump" "$old/SHA256SUMS" "$old/manifest.txt"
  rmdir -- "$old"
  echo "removed old backup $old"
done
