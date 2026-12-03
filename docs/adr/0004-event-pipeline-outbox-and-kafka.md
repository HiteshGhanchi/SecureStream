# ADR 0004: Event pipeline, transactional outbox and Kafka

- Status: accepted
- Date: 2026-11-27

## Context

StreamFlow used Debezium CDC on the `Video` table: the processor reacted to raw
row changes and wrote results back into the backend's table with raw SQL. Errors
were swallowed and offsets committed, so failed videos stayed `uploaded` forever.
We need explicit, versioned events (`video.uploaded`, `video.ready`,
`video.failed`), each service owning its own database, and (per ADR 0001) a
high-volume stream of playback heartbeats feeding analytics and usage metering.

## Options

1. Keep Debezium CDC on the table.
2. Transactional outbox table published by Debezium's outbox event router.
3. Transactional outbox table published by a small relay.
4. Postgres-only job queue (for example pg-boss), no broker.

## Decision

Option 3, with Kafka as the broker.

- media-service writes the domain change and an `outbox` row in one transaction.
- A relay claims rows with `SELECT ... FOR UPDATE SKIP LOCKED`, publishes, marks them sent; at-least-once.
- Envelope: `{id, type, version, company_id, occurred_at, data}`; messages keyed by `video_id`.
- Topics: `video.uploaded`, `video.processing`, `video.ready`, `video.failed`, `video.dlq`, `playback.events`.
- The processor never touches a database: it consumes `video.uploaded` and publishes results; media-service consumes them and updates its own tables.
- Consumers deduplicate with a `processed_events (event_id)` table; output storage keys are deterministic so a replay overwrites rather than duplicates.
- Client library: `@confluentinc/kafka-javascript` (librdkafka, KafkaJS-compatible API). KafkaJS has had no release since February 2023.
- Long transcodes: `max.poll.interval.ms` sized for the longest allowed video, or pause the partition while working.

## Consequences

- Debezium dropped: no extra JVM, no `wal_level=logical`, no replication slot that retains WAL indefinitely while the connector is down, no superuser credentials in a connector config.
- Relay adds ~0.5–1 s publish latency; fine for transcoding and analytics.
- Option 4 is technically enough for the transcode queue alone and much cheaper to host; we keep Kafka because playback analytics is a genuine multi-consumer stream. Publishing and consuming stay behind a small interface so the cloud round can swap brokers (SQS, Pub/Sub) or drop to Postgres if hosting cost demands it.
- Kafka is the heaviest component locally; its memory needs are recorded in DEPLOY_NOTES (F13).

## Implementation notes (F5, 2026-11-30)

- The relay and the results consumer run in one `media-worker` process (same image as the API).
  One relay instance keeps per-video order; `SKIP LOCKED` makes a second one safe, not ordered.
- `video.deleted` (written since F4) gets its own topic; nothing consumes it yet. A `video.ready`
  for a deleted video makes media-service delete the orphaned renditions instead.
- Processor idempotency: the playlist is uploaded last with its probe results as object metadata;
  if it exists, a redelivered `video.uploaded` only republishes `video.ready`. Verified by
  rewinding the consumer group in the running stack: no re-transcoding, no state change.
- Failures: permanent media problems fail at once; others retry with backoff, then `video.failed`
  plus `video.dlq` (reason, error, attempts). On SIGTERM the job is cancelled without committing
  the offset (verified: redelivered and completed after a restart mid-transcode).
- `max.poll.interval.ms` covers every attempt of the longest transcode; librdkafka heartbeats in
  the background. Images skip npm install scripts except the client's prebuilt-binary download.

## F11 note (2026-12-03)

The `outbox` row has a `request_id` column, which the relay sends as the Kafka header `request-id` (not an envelope field, so the envelope above is unchanged); the processor copies it onto each event it publishes for that message. See [ADR 0011](0011-observability.md).

Sources: [Confluent JavaScript client](https://www.confluent.io/blog/introducing-confluent-kafka-javascript/), [Confluent client docs](https://docs.confluent.io/kafka-clients/javascript/current/overview.html).
