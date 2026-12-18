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
runs for 20 s after a 3 s warm-up. The table shows two complete runs from the same day.

| Endpoint | Run 1 req/s | Run 1 p50 / p95 / p99 (ms) | Run 2 req/s | Run 2 p50 / p95 / p99 (ms) |
|---|---|---|---|---|
| gateway `GET /health` | 4292.8 | 1.8 / 2.0 / 2.6 | 4230.3 | 1.8 / 2.1 / 3.0 |
| auth `GET /auth/billing/plans` (public) | 604.3 | 9.9 / 25.2 / 68.1 | 605.0 | 9.9 / 25.7 / 71.4 |
| media `GET /api/media/videos` (list) | 484.6 | 13.0 / 29.2 / 76.8 | 474.6 | 13.2 / 29.4 / 82.2 |
| media `GET /api/media/usage` | 492.4 | 13.3 / 28.2 / 50.9 | 477.2 | 13.5 / 30.7 / 54.4 |
| media `GET master.m3u8` (playback token) | 525.3 | 12.7 / 27.4 / 42.0 | 519.4 | 13.0 / 28.4 / 41.1 |
| media `POST` heartbeat | 542.0 | 11.2 / 27.4 / 69.1 | 531.7 | 11.2 / 27.6 / 75.2 |

Errors: 0 in every endpoint of both runs. Requests per endpoint: the health check made about 85,000 in
each run, and each of the other five endpoints between 9,491 and 12,101.

Environment: 12th Gen Intel Core i5-12500H (16 logical CPUs), 15 GB RAM, Docker on Linux. The
production stack (`docker-compose.prod.yml`) ran with the gateway's rate limits raised for the run,
and the client ran on the same host as the server.

How to reproduce: `make prod-up prod-seed`, then `make loadtest`. To keep the raw numbers, add
`ARGS="--json loadtest/results/run.json"` (the folder is git-ignored). Options: `ARGS="--duration 30 --concurrency 16"`.
The script is `loadtest/run.py`, and `scripts/loadtest.sh` raises and restores the gateway's limits.

What to take from it:
- One laptop talking to itself. The numbers show the cost of each code path (gateway, token check,
  database, storage), not what a deployment would serve. Capacity needs a load generator on another
  machine and a server that matches the target.
- The gateway health check is the fastest (about 4,250 req/s at 1.8 ms p50). The five calls that go
  through auth or media-service land between about 475 and 605 req/s, with p50 between 9.9 and 13.5 ms.

## Test counts (F13, 2026-12-18)

| Suite | Result |
|---|---|
| auth (pytest) | 182 unit + 146 integration = 328 |
| api-gateway (pytest, Redis tests included) | 156 |
| media-service (vitest) | 64 unit + 116 integration = 180 |
| video-processor (vitest) | 71 |
| frontend (vitest) | 41 unit |
| **Total** | **776** |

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
