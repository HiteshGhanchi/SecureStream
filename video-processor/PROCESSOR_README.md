# SecureStream video processor

Turns uploaded videos into HLS renditions. A Kafka consumer that never touches a database
([ADR 0004](../docs/adr/0004-event-pipeline-outbox-and-kafka.md)): it reads `video.uploaded`,
writes renditions to object storage, and publishes what happened. media-service applies the
results to its own tables.

TypeScript, `@confluentinc/kafka-javascript` (librdkafka), FFmpeg spawned directly.

## Events

All messages are envelopes `{id, type, version, company_id, occurred_at, data}`, keyed by the
video id, on the topic named after their type.

| Direction | Type | Data |
|---|---|---|
| consumes | `video.uploaded` v1 | `video_id, raw_key, hls_prefix, content_type, size_bytes, uploader_id` |
| publishes | `video.processing` v1 | `video_id, attempt` (once per attempt) |
| publishes | `video.ready` v1 | `video_id, hls_playlist_key` (master), `poster_key, thumbnail_key, duration_seconds, width, height` (top rendition), `renditions: [{name, width, height, bandwidth}]` |
| publishes | `video.failed` v1 | `video_id, code, reason` (`reason` is shown to users) |
| publishes | `video.dlq` v1 | `original, reason, error, attempts` (for operators) |

Every message also carries Kafka headers: `event-id`, `event-type`, `event-version`, and
`request-id`. The request id is copied from the triggering event's `request-id` header (F11), so
one id follows an upload through every event it causes, including `video.dlq`. The header is left
out when the triggering event had none or the value is not a valid request id.

## One job

1. Publish `video.processing`.
2. If `<hls_prefix>master.m3u8` already exists, the output is complete (the master playlist is
   always written last, with a JSON manifest as object metadata): publish `video.ready` from the
   manifest and stop. This makes redelivery cheap.
3. Download the raw object into a fresh temp directory.
4. `ffprobe`: there must be a real video stream (cover art does not count), a positive duration,
   at most `MAX_DURATION_SECONDS`.
5. `ffmpeg`, one run for the whole ladder (see below), then one more for the poster and thumbnail.
6. Upload every file, then `master.m3u8` with the manifest (duration and the rendition list with
   the BANDWIDTH and RESOLUTION FFmpeg advertised).
7. Publish `video.ready`. The temp directory is removed on every path.

## Output

```
hls/<company_id>/<video_id>/
  master.m3u8            one variant per rendition (BANDWIDTH, RESOLUTION, CODECS)
  1080p/index.m3u8       VOD media playlist
  1080p/seg_00000.ts ... MPEG-TS segments of SEGMENT_SECONDS (default 4)
  720p/... 360p/...
  poster.jpg             frame 10% in (at least 1 s), at most 720 lines
  thumb.jpg              same frame, 320 wide
```

The ladder: 1080p (cap 6 Mbit/s), 720p (3 Mbit/s), 360p (0.9 Mbit/s), H.264 Main, CRF 21 capped
by those maxrates, AAC 128 kbit/s stereo. Only rungs no larger than the source are produced
(never upscaled); a source below 360p gets one rendition at its own size. Rungs go by the shorter
side, so a 1080x1920 portrait video gets 1080p/720p/360p in portrait. Keyframes are forced on the
same segment boundaries in every rendition, so segments line up and players switch at any segment.
FFmpeg writes the measured peak bitrate (bounded by the cap) as BANDWIDTH.

Speed: see [`docs/RESUME_FACTS.md`](../docs/RESUME_FACTS.md), measured with
`scripts/benchmark.sh` (production image, whole ladder plus images).

## Failures

| What | Result |
|---|---|
| Not a readable video, no video stream, no duration (`invalid_media`), too long (`too_long`), raw object gone (`source_missing`) | `video.failed` at once, no retry |
| Anything else (storage, network, ffmpeg crash or timeout) | retried up to `MAX_ATTEMPTS` with exponential backoff and jitter (`RETRY_BASE_DELAY_MS`), then `video.failed` (`processing_error`) and `video.dlq` with the error |
| A message that is not a valid `video.uploaded` | `video.dlq` (`malformed_event`), skipped |
| SIGTERM / SIGINT | ffmpeg is killed, the temp directory removed, nothing is published and the offset is not committed: the event is redelivered and the next worker resumes |

## Operations

- **Metrics port.** `METRICS_PORT` (unset means no server; compose uses `9464`) serves `/metrics`,
  `/health` and `/ready` on its own port. Nothing else listens: the processor has no HTTP API.
  `/ready` is `200` once the consumer is subscribed and running, and `503` while it shuts down.
  A consumer that dies later, with the process still running, is not detected.
- **Metrics.** `securestream_transcode_jobs_total` (by `outcome`), `securestream_transcode_failures_total`
  (by `code`), `securestream_transcode_retries_total`, `securestream_transcode_stage_seconds` (by
  `stage`), `securestream_transcode_realtime_factor` and `securestream_transcode_in_progress`. The
  catalog, label rules and how to add a metric are in [`docs/OBSERVABILITY.md`](../docs/OBSERVABILITY.md).
- **Logs.** JSON lines on stdout with `ts`, `level` (`warn` for warnings), `service`
  (`video-processor`), `msg`, and `request_id`, `video_id` and `event_id` for each job. The lines of
  one job are `processing video`, `transcoded` (with the timings) and `video done` (with the
  outcome). Use `make trace ID=<request id>` to see them next to the lines of the other services.

Messages are processed one at a time and offsets are committed only after a job finishes (at
least once). `max.poll.interval.ms` is sized to cover every attempt of the longest allowed
transcode; librdkafka heartbeats from a background thread, so long jobs do not trigger a
rebalance.

## Configuration

Validated at start-up; the worker refuses to start and names every missing or invalid variable.
See [`.env.example`](.env.example). Storage names match media-service.

## Tests

```bash
npm test
```

Config, ffprobe parsing, the ffmpeg arguments, the process runner (exit codes, timeouts,
cancellation), and the job logic with fakes (ready, idempotent skip, permanent failures,
retries, dead-lettering, temp cleanup, shutdown). `tests/ffmpeg.test.ts` transcodes generated
clips with real FFmpeg (full ladder with aligned segments, no upscaling, a tiny portrait source
without audio, images) and is skipped where FFmpeg is not installed (CI installs it).

## Image

`Dockerfile.prod`: Alpine with system FFmpeg, production dependencies only, runs as `node`.
Install scripts are skipped except for the Kafka client, which downloads its prebuilt
librdkafka binding (`npm rebuild @confluentinc/kafka-javascript`).
