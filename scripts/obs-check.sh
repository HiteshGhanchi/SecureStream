#!/usr/bin/env bash
# Waits up to 60 seconds for Prometheus to report every scrape target as up. Lists any that are not.
# Usage: scripts/obs-check.sh [prometheus url]   (default http://localhost:9090)
set -euo pipefail
url="${1:-http://localhost:${PROMETHEUS_PORT:-9090}}"
down=""
for _ in $(seq 1 30); do
  targets="$(curl -fsS "$url/api/v1/targets?state=active" || true)"
  if [ -n "$targets" ]; then
    down="$(jq -r '.data.activeTargets[] | select(.health != "up") | "\(.labels.job) \(.health) \(.lastError)"' <<<"$targets")"
    count="$(jq '.data.activeTargets | length' <<<"$targets")"
    if [ -z "$down" ] && [ "$count" -gt 0 ]; then
      echo "All $count Prometheus targets are up."
      exit 0
    fi
  fi
  sleep 2
done
echo "Prometheus targets not up after 60s:" >&2
echo "${down:-Prometheus did not answer at $url}" >&2
exit 1
