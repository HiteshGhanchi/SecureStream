# Measured facts

Only numbers that were measured, each with how to reproduce it. Re-measure after changes that
could move them; replace numbers instead of keeping stale ones.

## Transcode speed (F6, 2026-11-30)

What is timed: the production pipeline for one video. That is the built `transcode()` from
`video-processor/dist/media.js` and the production image's FFmpeg. It covers the full HLS ladder
(1080p, 720p and 360p in one FFmpeg run, H.264 Main and AAC, 4 s segments) plus the poster and
thumbnail. Download and upload time are not included. Each number is the median of 3 runs on a
60 s 1080p30 clip with audio.

| Source | FFmpeg threads | Time per minute of video | Speed |
|---|---|---|---|
| Test pattern (`testsrc2`), low complexity | 2 (default) | 12.2 s | 4.9× realtime |
| Test pattern plus temporal noise, high complexity | 2 (default) | 39.2 s | 1.5× realtime |
| Test pattern, low complexity | 8 | 9.4 s | 6.4× realtime |
| Test pattern plus temporal noise, high complexity | 8 | 27.0 s | 2.2× realtime |

Environment: Intel Core Ultra 7 265H (16 logical CPUs), Docker on WSL2, FFmpeg 8.1.3 (Alpine
package in `video-processor/Dockerfile.prod`), libx264 `veryfast`, CRF 21 with a maxrate cap per
rendition.

How to reproduce: `video-processor/scripts/benchmark.sh` (set `FFMPEG_THREADS=8` for the second
pair). Raw runs at the time of writing:

- 2 threads: low 12053 / 12218 / 12746 ms, high 40368 / 39168 / 39226 ms.
- 8 threads: low 9459 / 9421 / 9290 ms, high 27255 / 26927 / 26963 ms.

What to take from it:
- The noisy source is a stand-in for hard, camera-like footage, so real videos should land between
  the two rows.
- Four times the threads gives only 1.3 to 1.45 times the speed, because three encoders already
  share one decode. More throughput comes from more processor instances, not more threads per
  job (relevant for `docs/DEPLOY_NOTES.md` in F13).

## Security hardening (F12, 2026-12-03)

What is measured, all on the same machine on 2026-12-03, before and after the F12 commits:

- The fixable HIGH and CRITICAL findings Trivy 0.76.2 reports for each app image (`--ignore-unfixed`).
  The "after" column counts findings after the documented exceptions in `.trivyignore.yaml`.
- The uncompressed size of each app image.

| Image | Fixable HIGH and CRITICAL, before | after |
|---|---|---|
| api-gateway | 9 | 0 |
| auth | 16 | 0 |
| media-service | 44 | 0 (18 node-tar advisories excepted) |
| video-processor | 180 | 0 (18 node-tar advisories excepted) |
| frontend | 27 | 0 |

The lockfile scan (`trivy fs` over the repository) reports 0 after the exceptions.

How to reproduce: `make scan` (the same Trivy gates as `.github/workflows/security.yml`, after `docker compose build`).

| Image | Size before (MB) | Size after (MB) |
|---|---|---|
| api-gateway | 157 | 165 |
| auth | 226 | 234 |
| media-service | 312 | 317 |
| video-processor | 358 | 364 |
| frontend | 66 | 79.6 |

The sizes grew because the runtime images now carry the OS upgrade layer (`apt-get upgrade` or
`apk upgrade`), which is what removes the OS findings. The frontend grew the most, by 13.6 MB.

How to reproduce: `docker compose build --pull`, then
`docker image ls --format 'table {{.Repository}}\t{{.Size}}' | grep securestream`.

Test counts after F12 (the last run on 2026-12-03):

| Suite | Result |
|---|---|
| auth (pytest) | 298 passed |
| api-gateway (pytest) | 141 passed |
| media-service integration (vitest) | 116 passed, 18 of them cross-tenant |
| video-processor (vitest) | 64 passed |
| frontend end to end (Playwright, against the hardened stack) | 3 of 3 passed |

The cross-tenant suites are `media-service/tests/tenancy.int.test.ts` (18 tests) and
`auth/tests/test_tenancy_integration.py` (9 tests). `make test-tenancy` runs both.

How to reproduce: `make test`, `make test-tenancy` and `make e2e`, with `make up` running.

## Load test of the key endpoints (F13, 2026-12-18)

What is timed: each key endpoint, through the gateway, with 8 keep-alive connections. Each endpoint
gets a fresh sign-in and playback session, then a 3 s warm-up. Only requests that start inside the
measured window are counted, and req/s is divided by that window. The table shows two complete runs
from the same day: 60 s per endpoint and 20 s per endpoint.

| Endpoint | 60 s run req/s | 60 s run p50 / p95 / p99 (ms) | 20 s run req/s | 20 s run p50 / p95 / p99 (ms) |
|---|---|---|---|---|
| gateway `GET /health` | 4246.5 | 1.8 / 2.1 / 3.0 | 4270.4 | 1.8 / 2.1 / 3.1 |
| auth `GET /auth/billing/plans` (public) | 568.6 | 10.5 / 27.2 / 76.0 | 584.7 | 10.3 / 27.4 / 67.8 |
| media `GET /api/media/videos` (list) | 458.0 | 14.2 / 30.7 / 68.7 | 439.6 | 14.9 / 32.4 / 66.9 |
| media `GET /api/media/usage` | 460.0 | 14.5 / 30.9 / 50.0 | 459.4 | 14.6 / 31.1 / 48.9 |
| media `GET master.m3u8` (playback token) | 482.6 | 14.2 / 30.0 / 43.6 | 485.4 | 14.1 / 29.4 / 43.4 |
| media `POST` heartbeat (not stored: sent faster than the interval) | 503.2 | 12.1 / 30.9 / 71.1 | 511.5 | 11.9 / 30.2 / 68.5 |

Errors: 0 in every endpoint of both runs. Requests per endpoint: the health check made 254,810 in the
60 s run and 85,416 in the 20 s run. Each of the other five endpoints made between 27,487 and 34,123
in the 60 s run and between 8,799 and 11,699 in the 20 s run.

Heartbeat caveat: the load test sends heartbeats faster than half the heartbeat interval. The server
answers those with 204 without a write, so the heartbeat row measures the request path only, not a
stored heartbeat.

Environment: 12th Gen Intel Core i5-12500H (16 logical CPUs), 15 GB RAM, Docker on Linux. The
production stack (`docker-compose.prod.yml`) ran with the gateway's rate limits raised for the run,
and the client ran on the same host as the server.

How to reproduce: `make prod-up prod-seed`, then `make loadtest ARGS="--duration 60"` for the 60 s run
(plain `make loadtest` runs 20 s per endpoint). To keep the raw numbers, add
`ARGS="--duration 60 --json loadtest/results/run.json"` (the folder is git-ignored). Options: `ARGS="--duration 30 --concurrency 16"`.
The script is `loadtest/run.py`, and `scripts/loadtest.sh` raises and restores the gateway's limits.

What to take from it:
- One laptop talking to itself. The numbers show the cost of each code path (gateway, token check,
  database, storage), not what a deployment would serve. Capacity needs a load generator on another
  machine and a server that matches the target.
- The gateway health check is the fastest (about 4,250 req/s at 1.8 ms p50). The five calls that go
  through auth or media-service land between about 440 and 585 req/s, with p50 between 10.3 and 14.9 ms.
- The heartbeat row is not a stored heartbeat (see the caveat above). Do not read it as the cost of
  saving a heartbeat.

## Test counts (F13, 2026-12-18)

| Suite | Result |
|---|---|
| auth (pytest) | 183 unit + 146 integration = 329 |
| api-gateway (pytest, Redis tests included) | 157 |
| media-service (vitest) | 64 unit + 116 integration = 180 |
| video-processor (vitest) | 71 |
| frontend (vitest) | 41 unit |
| **Total** | **778** |

The gateway test `test_a_repeated_request_id_does_not_get_around_the_limit` (`api-gateway/tests/test_rate_limit.py`)
covers a rate-limit bypass found in review: repeating an `X-Request-Id` header used to get around the limit.
It runs against a real Redis (the `real_redis` fixture), so it is one of the tests skipped without Redis.

The Playwright journeys were not run in this pass.

How to reproduce: `make up`, then `make test-unit` (auth unit, gateway, media-service unit,
video-processor, frontend) and `make test-integration` (auth and media-service integration). The gateway's
Redis tests skip when Redis is not reachable on `localhost:6379`, so start the stack first, or the gateway
count is lower.

## Number of services (F13, 2026-12-18)

`docker-compose.prod.yml` defines 22 services, counted as the top-level keys under `services:` by reading
the file. Five of them run application images built from this repository: auth, api-gateway, media-service,
video-processor and frontend. The other 17 are media-worker (the media-service image in a second process),
the two databases, Redis, Kafka and its init job, object storage and its init job, Keycloak and Mailpit (the
stand-ins), the migration jobs (auth-migrate, media-migrate), the demo bootstrap, billing-reconcile, Caddy,
Prometheus and Grafana.

How to reproduce: `docker compose -f docker-compose.prod.yml --profile demo --profile edge --profile observability config --services | wc -l`
should print 22. The profile flags are needed because some services are opt-in.
