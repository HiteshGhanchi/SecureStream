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
| publishes | `video.ready` v1 | `video_id, hls_playlist_key, duration_seconds, width, height` |
| publishes | `video.failed` v1 | `video_id, code, reason` (`reason` is shown to users) |
| publishes | `video.dlq` v1 | `original, reason, error, attempts` (for operators) |

## One job

1. Publish `video.processing`.
2. If `<hls_prefix>index.m3u8` already exists, the rendition is complete (the playlist is always
   written last): publish `video.ready` from its metadata and stop. This makes redelivery cheap.
3. Download the raw object into a fresh temp directory.
4. `ffprobe`: there must be a real video stream (cover art does not count), a positive duration,
   at most `MAX_DURATION_SECONDS`.
5. `ffmpeg`: one H.264 (Main) / AAC rendition at most 720 lines high, never upscaled, even
   dimensions, keyframes forced on `SEGMENT_SECONDS` boundaries, VOD playlist. F6 replaces this
   with the full ladder.
6. Upload segments, then the playlist with `duration-seconds`, `width`, `height` metadata.
7. Publish `video.ready`. The temp directory is removed on every path.

## Failures

| What | Result |
|---|---|
| Not a readable video, no video stream, no duration (`invalid_media`), too long (`too_long`), raw object gone (`source_missing`) | `video.failed` at once, no retry |
| Anything else (storage, network, ffmpeg crash or timeout) | retried up to `MAX_ATTEMPTS` with exponential backoff and jitter (`RETRY_BASE_DELAY_MS`), then `video.failed` (`processing_error`) and `video.dlq` with the error |
| A message that is not a valid `video.uploaded` | `video.dlq` (`malformed_event`), skipped |
| SIGTERM / SIGINT | ffmpeg is killed, the temp directory removed, nothing is published and the offset is not committed: the event is redelivered and the next worker resumes |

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
clips with real FFmpeg and is skipped where FFmpeg is not installed (CI installs it).

## Image

`Dockerfile.prod`: Alpine with system FFmpeg, production dependencies only, runs as `node`.
Install scripts are skipped except for the Kafka client, which downloads its prebuilt
librdkafka binding (`npm rebuild @confluentinc/kafka-javascript`).
