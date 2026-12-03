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
| auth (pytest) | 277 passed |
| api-gateway (pytest) | 139 passed |
| media-service integration (vitest) | 115 passed: 97 existing, 18 cross-tenant |
| video-processor (vitest) | 61 passed |
| frontend end to end (Playwright, against the hardened stack) | 3 of 3 passed |

The cross-tenant suites are `media-service/tests/tenancy.int.test.ts` (18 tests) and
`auth/tests/test_tenancy_integration.py` (9 tests). `make test-tenancy` runs both.

How to reproduce: `make test`, `make test-tenancy` and `make e2e`, with `make up` running.

## Still to measure

These will be added once measured, not estimated: test counts per service (F13), latency of key
endpoints under a small load test (F13), and the number of services (F13).
