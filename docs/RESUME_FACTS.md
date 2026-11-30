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

## Still to measure

These will be added once measured, not estimated: test counts per service (F13), latency of key
endpoints under a small load test (F13), and the number of services (F13).
