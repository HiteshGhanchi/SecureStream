#!/usr/bin/env bash
# Load test of the key endpoints against the local production stack (F13, loadtest/run.py).
#
#   make loadtest                              # needs `make prod-up prod-seed`
#   scripts/loadtest.sh --duration 30 --concurrency 16
#
# The gateway's rate limits are meant to stop one client, which is exactly what this is, so the
# gateway is recreated with high limits for the run and with the normal ones afterwards.
set -euo pipefail
cd "$(dirname "$0")/.."
COMPOSE="${COMPOSE:-docker compose -f docker-compose.prod.yml}"

high() {
  RATE_LIMIT_ANONYMOUS=1000000 RATE_LIMIT_PLAYBACK=1000000 \
    RATE_LIMIT_PLANS='{"free":{"user":1000000,"company":1000000},"pro":{"user":1000000,"company":1000000},"business":{"user":1000000,"company":1000000}}' \
    $COMPOSE up -d --force-recreate --wait api-gateway > /dev/null
}
normal() { $COMPOSE up -d --force-recreate --wait api-gateway > /dev/null; }

trap normal EXIT
high
python3 loadtest/run.py "$@"
