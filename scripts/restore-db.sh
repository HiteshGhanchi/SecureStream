#!/usr/bin/env bash
# Restores one database from a backup made by scripts/backup-db.sh (F13, docs/RUNBOOK.md).
#
#   scripts/restore-db.sh backups/<ts>/media.dump --target mediastream_restore_check
#       restores into a scratch database (created or replaced) and leaves the live one alone;
#   scripts/restore-db.sh backups/<ts>/auth.dump --yes
#       restores over the live database: stops the services that write to it, restores in one
#       transaction into a freshly created database (checked first in a scratch one), then starts
#       them again.
#
# COMPOSE selects the stack, as for backup-db.sh.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() { echo "usage: $0 <backup>/{auth,media}.dump (--target <database> | --yes)"; exit 2; }
[[ $# -ge 2 ]] || usage
file="$1"; shift
target=""; confirmed=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) target="${2:-}"; [[ -n "$target" ]] || usage; shift 2 ;;
    --yes) confirmed=true; shift ;;
    *) usage ;;
  esac
done
[[ -f "$file" ]] || { echo "no such file: $file"; exit 1; }
[[ -n "$target" || "$confirmed" == true ]] || usage
if [[ -n "$target" && ! "$target" =~ ^[a-z_][a-z0-9_]{0,62}$ ]]; then
  echo "target must be a plain database name"; exit 2
fi

COMPOSE="${COMPOSE:-docker compose}"
dir="$(dirname "$file")"
if [[ -f "$dir/SHA256SUMS" ]]; then
  (cd "$dir" && grep " $(basename "$file")\$" SHA256SUMS | sha256sum -c --quiet -) || { echo "checksum mismatch: $file"; exit 1; }
elif [[ "${NO_VERIFY:-}" != yes ]]; then
  echo "no SHA256SUMS next to $file: the backup may be incomplete (NO_VERIFY=yes restores it anyway)"; exit 1
fi

case "$(basename "$file")" in
  auth.dump) svc=auth-postgres; writers=(auth billing-reconcile api-gateway) ;;
  media.dump) svc=media-postgres; writers=(media-service media-worker) ;;
  *) echo "expected auth.dump or media.dump"; exit 2 ;;
esac

psql_admin() { $COMPOSE exec -T "$svc" sh -c 'psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d postgres -Atc "$0"' "$1"; }
restore_into() { $COMPOSE exec -T "$svc" sh -c 'pg_restore -U "$POSTGRES_USER" -d "$0" --clean --if-exists --no-owner --single-transaction --exit-on-error' "$1" < "$file"; }

if [[ -n "$target" ]]; then
  live=$($COMPOSE exec -T "$svc" sh -c 'echo "$POSTGRES_DB"')
  [[ "$target" != "$live" ]] || { echo "--target is the live database; use --yes to restore over it"; exit 2; }
  psql_admin "drop database if exists $target with (force)" > /dev/null
  psql_admin "create database $target" > /dev/null
  restore_into "$target"
  echo "restored $file into $target"
  exit 0
fi

running=()
for w in "${writers[@]}"; do
  if [[ -n "$($COMPOSE ps -q --status running "$w" 2> /dev/null)" ]]; then running+=("$w"); fi
done
if [[ ${#running[@]} -gt 0 ]]; then
  echo "stopping ${running[*]}"
  $COMPOSE stop "${running[@]}"
fi
scratch="restore_tmp_$$"
live_emptied=false
# Whatever happens below: drop the scratch database, and start the services again, unless the live
# database was emptied and its restore failed (then they stay stopped rather than run on nothing).
finish() {
  local status=$?
  trap - EXIT
  psql_admin "drop database if exists $scratch with (force)" > /dev/null 2>&1 || true
  if [[ "$live_emptied" == true ]]; then
    echo "LIVE RESTORE FAILED: the live database is empty; services left stopped; rerun with $file"
    exit 1
  fi
  if [[ ${#running[@]} -gt 0 ]] && ! $COMPOSE start "${running[@]}"; then
    echo "could not restart ${running[*]}; start them by hand"
    exit 1
  fi
  exit "$status"
}
trap finish EXIT
live=$($COMPOSE exec -T "$svc" sh -c 'echo "$POSTGRES_DB"')
# Recreate the database instead of cleaning it: tables from migrations newer than the dump would
# survive a --clean restore and make the next migration fail with "already exists". The restore
# runs into a scratch database first, so a bad dump never costs the live data.
psql_admin "drop database if exists $scratch with (force)" > /dev/null
psql_admin "create database $scratch" > /dev/null
if ! restore_into "$scratch"; then
  echo "restore failed; the live database was not touched"; exit 1
fi
psql_admin "drop database $scratch with (force)" > /dev/null
live_emptied=true
psql_admin "drop database \"$live\" with (force)" > /dev/null
psql_admin "create database \"$live\"" > /dev/null
restore_into "$live"
live_emptied=false
echo "restored $file over $live"
