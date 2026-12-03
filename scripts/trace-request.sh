#!/usr/bin/env bash
# Prints every log line that carries one request id, from every service, oldest first.
# Usage: scripts/trace-request.sh <request id>    (the X-Request-Id header, or request_id in an error body)
set -euo pipefail
id="${1:-}"
if [ -z "$id" ]; then
  echo "usage: $0 <request id>" >&2
  exit 2
fi
docker compose logs --no-color --no-log-prefix api-gateway auth media-service media-worker video-processor 2>/dev/null \
  | jq -cR --arg id "$id" 'fromjson? | select(.request_id == $id)' \
  | jq -sc 'sort_by(.ts) | .[]'
