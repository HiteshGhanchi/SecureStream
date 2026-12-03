# SecureStream media service

Videos and their lifecycle: uploads straight to object storage, the company library, editing
and deletion, and the events that drive transcoding. TypeScript, Express 5, Prisma 7 on
Postgres, zod, jose.

Reached only through the gateway at `/api/media/*` (paths are not rewritten). Every request
needs an access token from auth, which this service verifies itself
([ADR 0002](../docs/adr/0002-service-trust-and-token-signing.md)).

## API

All routes need `Authorization: Bearer <access token>`. Errors are
`{"detail", "code", "details"?, "request_id"}`.

| Method and path | What | Who |
|---|---|---|
| `POST /api/media/videos/uploads` | Start an upload: creates the video (`pending_upload`) and returns a presigned POST | owner, admin, creator |
| `POST /api/media/videos/:id/upload-complete` | Check the stored object, mark the video `uploaded`, emit `video.uploaded` | the uploader |
| `GET /api/media/videos` | The company library, newest first. `q` (title/description), `status`, `uploader=me`, `limit` (1-100, default 20), `cursor` | everyone in the company |
| `GET /api/media/videos/:id` | One video | everyone in the company |
| `PATCH /api/media/videos/:id` | Change `title` and/or `description` | the uploader, owner, admin |
| `DELETE /api/media/videos/:id` | Delete the storage objects, then the video; emit `video.deleted` | the uploader, owner, admin |

| `POST /api/media/videos/:id/playback` | Start watching: playlist URL with a playback token, watermark text | everyone in the company |
| `POST /api/media/videos/:id/shares` | Share with outside recipients: `{emails, expires_at?, max_views?, message?}`, one link each, invitation emailed | the uploader, owner, admin |
| `GET /api/media/videos/:id/shares` | Links with status, views and progress | the uploader, owner, admin |
| `DELETE /api/media/videos/:id/shares/:shareId` | Revoke a link (idempotent) | the uploader, owner, admin |
| `GET /api/media/videos/:id/views` | Every playback: who, when, how far, completed | the uploader, owner, admin |
| `GET /api/media/usage` | This month's usage (storage, processing seconds, active links) and the plan's limits | everyone in the company |

Public (no access token; the gateway lets these subtrees through, rate-limited per IP):

| Method and path | What |
|---|---|
| `GET /api/media/share/:slug` | Link landing page: status, who shared it, masked recipient. No title or poster. |
| `POST /api/media/share/:slug/code` | Email a 6-digit code to the link's recipient |
| `POST /api/media/share/:slug/verify` | `{code}` → viewer token for this link, title, poster |
| `POST /api/media/share/:slug/playback` | With `Authorization: Bearer <viewer token>`: start watching |
| `GET /api/media/playback/:token/master.m3u8` | Master playlist |
| `GET /api/media/playback/:token/:rendition/index.m3u8` | Media playlist, segments as presigned URLs |
| `POST /api/media/playback/:token/heartbeat` | `{position_seconds, playing}` every `heartbeat_interval_seconds` |

A video of another company answers exactly like a video that does not exist (`404`). Unfinished
uploads are listed only to their uploader.

### Uploading

1. `POST /uploads` with `{filename, contentType, sizeBytes, title?, description?}`. The type must
   be in `ALLOWED_CONTENT_TYPES` (`415` otherwise) and the size at most `MAX_UPLOAD_BYTES`
   (`413`). The response has `upload: {method: "POST", url, fields, expires_at}`.
2. The browser POSTs `multipart/form-data` to `url`: every entry of `fields`, then the file as
   `file`. The presigned policy pins the storage key, the content type and a size of at most the
   declared `sizeBytes`, so storage itself refuses anything else (verified against SeaweedFS:
   `EntityTooLarge` / `AccessDenied`). Video bytes never pass through the API.
3. `POST /:id/upload-complete`. The service reads the object's real size and type from storage
   (`409 upload_missing` / `upload_invalid` if absent or different), then in one transaction
   marks the video `uploaded` and writes the `video.uploaded` outbox event. Calling it again, even
   concurrently, returns the video and never emits a second event.

The storage key is chosen by the server: `raw/<company_id>/<video_id>`. Renditions go under
`hls/<company_id>/<video_id>/` (written by the processor, F5/F6). The filename is only stored
for display.

### Statuses

`pending_upload` → `uploaded` → `processing` → `ready` | `failed`. The last three come from the
processor's events (see Worker). `failure_reason` is a readable sentence for users.

A ready video also has `renditions` (`[{name, width, height}]`, highest first) and
`thumbnail_url` / `poster_url`: presigned GET URLs valid for `IMAGE_URL_TTL_SECONDS` (1 hour),
signed fresh in every response. Storage keys are never returned; playlists are served by the
playback endpoint (F7).

### Plan limits (F10)

The limits come from the access token's `ent` claim ([ADR 0010](../docs/adr/0010-billing-entitlements-and-paddle.md));
`null` means unlimited. A token without the claim (issued before F10) gets only the global limits.

| Limit | Checked at | Measured as | Answer |
|---|---|---|---|
| Upload size | upload start | the declared size, against the plan's maximum (never above `MAX_UPLOAD_BYTES`, 5 GB) | `413 too_large`, `details.reason` `plan` or `global` |
| Storage | upload start | sum of uploaded source files; unfinished uploads reserve their size for a day (never less than their upload link's lifetime), since a large upload can run long after its link was issued | `403 plan_limit_reached`, `details.limit: storage` |
| Processing minutes | upload start | `usage_months`, added once per `video.ready`, per UTC month; deleting a video does not give minutes back. A soft cap: uploads already started still finish | `403 plan_limit_reached`, `details.limit: transcode_minutes` |
| Active share links | share creation | links not revoked, not expired, view limit not reached; a batch over the limit is refused whole | `403 plan_limit_reached`, `details.limit: active_links` |

Checks and the rows they create run under a per-company advisory lock, so concurrent requests cannot
together exceed a limit. After a downgrade nothing is removed: existing videos and links keep working;
only new uploads and links are refused.

## Playback

Implements [ADR 0005](../docs/adr/0005-playback-security.md).

1. Starting playback (employee, or recipient with a viewer token) checks access, opens a
   **playback session**, and returns `playlist_url`, `heartbeat_url`, `expires_at` and
   `watermark.text` (the viewer's email). The URL carries a 5-minute **playback token** in its
   path, bound to the session, video, company and viewer. Players cannot add headers, and with the
   token in the path the master playlist's relative variant URIs resolve without rewriting.
2. Every playlist request verifies the token and checks access **again**: the video still exists
   and is ready; for a recipient, the link is not revoked or expired. A revoked recipient gets
   `403 link_revoked` on the next playlist request.
3. Media playlists are rewritten: each segment becomes a presigned GET URL valid for
   `SEGMENT_URL_TTL_SECONDS` (10 minutes). Only segments of renditions the video has are signed;
   other URI lines are dropped. Video bytes go straight from storage to the player.
4. When the token or a segment URL expires, the player starts playback again (`401
   playback_expired` from playlists).

Views: each playback start counts once, except a restart by the same viewer within
`VIEW_DEDUPE_MINUTES` (30). For links with `max_views`, the check and the increment are one
statement, so concurrent starts cannot exceed the limit.

Limits, stated plainly:
- A presigned segment URL cannot be recalled. A revoked recipient keeps the segment URLs they
  already received until they expire (at most 10 minutes), then gets nothing new.
- The moving watermark and the missing download button are in the player (F9); they deter and
  trace, they do not prevent copying. DRM is out of scope.

## Share links

One link per recipient, a 12-character base62 slug (about 71 bits). The recipient proves they
own the address: `POST /code` emails a 6-digit code (expires in 10 minutes; only the newest code
works; at most 5 per hour and one per minute per link). `POST /verify` allows 5 wrong tries per
code, consumes the code once, and returns a **viewer token** scoped to that link (4 hours, never
past the link's expiry). Codes are stored as an HMAC keyed by a key derived from
`PLAYBACK_TOKEN_SECRET`. Playback tokens, viewer tokens and code hashes each use their own
derived key, so one can never pass as another.

Statuses: `active`, `revoked`, `expired`, `exhausted` (view limit reached; a reload within the
window still plays), `unavailable` (video not ready or gone). Invitations and codes go out by SMTP
(Mailpit in dev, inbox at http://localhost:8025). An invitation that fails to send still creates
the link, with `email_sent: false`.

Heartbeats update the session (furthest position; seconds watched, counted only while playing,
at most 3 intervals per heartbeat; heartbeats faster than half the interval are ignored). Each
heartbeat and each playback start is also written to the outbox and published to
`playback.events` for analytics and usage metering.

## Data

Prisma schema in [`prisma/schema.prisma`](prisma/schema.prisma), migrations in `prisma/migrations/`.

- `videos`: `company_id` and `uploader_id` are auth's ids (no foreign keys across services);
  `uploader_display` is the uploader's email at upload time (ADR 0003, from the token's `email`
  claim). Ids are UUIDv7, so ordering by id is ordering by creation; pagination uses the id as
  the cursor.
- `outbox`: events written in the same transaction as the change ([ADR 0004](../docs/adr/0004-event-pipeline-outbox-and-kafka.md)).
  Envelope fields `id, type, version, company_id (companyId), occurred_at, data`; `key` is the
  video id (Kafka message key). `published_at` is set when the worker has published the row.
  `request_id` (`VARCHAR(128)`, F11) is the `X-Request-Id` of the request that wrote the row, or null.
  It is not part of the envelope: the relay sends it as the `request-id` Kafka header
  ([ADR 0011](../docs/adr/0011-observability.md)).
- `processed_events`: ids of events from the processor already applied (deduplication).
- `share_links`, `share_codes`, `playback_sessions`: share links, one-time codes (hash only),
  and playback sessions. All carry `company_id`, and all are deleted with their video.

| Event | Data |
|---|---|
| `video.uploaded` v1 | `video_id, raw_key, hls_prefix, content_type, size_bytes, uploader_id` |
| `playback.started` v1 → `playback.events` | `session_id, video_id, viewer_kind, user_id, share_link_id, counted_as_view` |
| `playback.heartbeat` v1 → `playback.events` | `session_id, video_id, viewer_kind, position_seconds, playing` |
| `video.ready` v1 (consumed) | `video_id, hls_playlist_key, duration_seconds`, and since F6 `poster_key, thumbnail_key, renditions` (optional) |
| `video.deleted` v1 | `video_id, deleted_by` |

Every query filters by the caller's `company_id`. Search escapes `%`, `_` and `\`.

## Worker

`node dist/worker.js` (compose service `media-worker`, same image as the API) runs two loops:

- **Outbox relay.** Claims unpublished rows with `SELECT ... FOR UPDATE SKIP LOCKED` (batches of
  `RELAY_BATCH_SIZE`), publishes them with an idempotent producer (`acks=all`) to the topic named
  by their type, then marks them published in the same transaction. At least once, in order per
  video (run one relay; a second one is safe but can interleave a video's events). Polls every
  `RELAY_POLL_INTERVAL_MS` when idle, backs off up to 30 s on errors. Each message carries the Kafka
  headers `event-id`, `event-type`, `event-version`, and `request-id` when the row has one (rows
  written before F11 have none).
- **Results consumer** (group `media-service`; `video.processing`, `video.ready`, `video.failed`).
  Each event is applied in one transaction with its id inserted into `processed_events`, so a
  redelivered event changes nothing. Only the video of the company named in the envelope is
  touched; statuses never move backwards (`ready` and `failed` only from `uploaded`/`processing`).
  A `video.ready` with any key (playlist, poster, thumbnail) outside the video's own prefix is
  rejected. A `video.ready`
  for a video deleted meanwhile removes the renditions the processor just wrote. Malformed events
  are logged and skipped; database or storage errors make the event be delivered again.

Published outbox rows and processed ids older than `EVENT_RETENTION_DAYS` are pruned hourly.

The worker serves `/health` and `/ready` on `METRICS_PORT` (see Operations). `/ready` is true once
the producer and the consumer are connected, and false while the worker shuts down. A consumer that
dies later, with the process still running, is not detected.

## Operations

- **Request ids.** Every request has one (see the gateway README). The id is returned in the
  `X-Request-Id` header and in every error body as `request_id`. The processor's results carry the
  request id of the upload that caused them, and media-worker logs it.
- **Logs.** JSON lines on stdout with `ts`, `level` (`warn` for warnings), `service` (`media-service`
  or `media-worker`), `msg` and `request_id` when known. The API writes one line per request
  (`msg: request completed`, with `req.method`, `req.url` and `res.statusCode`); health checks are
  not logged. Playback tokens are written as `[token]`. `Authorization` and `Cookie` headers are
  redacted.
- **Metrics port.** `METRICS_PORT` (unset means no server; compose uses `9464`) serves `/metrics`,
  `/health` and `/ready` on its own port. The app port (`PORT`, default 8002) does not serve
  metrics, and the config refuses a `METRICS_PORT` equal to `PORT`. The API's `/ready` on the metrics
  port is always `200`; the worker's reflects its connections.
- **Metrics.** The API exports `http_server_request_duration_seconds`, `securestream_uploads_started_total`,
  `securestream_uploads_completed_total`, `securestream_playback_starts_total` and
  `securestream_plan_limit_refusals_total`. The worker exports the outbox, processor-event and
  pipeline gauges (`securestream_outbox_*`, `securestream_processor_events_total`,
  `securestream_video_ready_seconds`, `securestream_videos`, `securestream_kafka_consumer_lag`,
  `securestream_monitor_errors_total`). The catalog is in [`docs/OBSERVABILITY.md`](../docs/OBSERVABILITY.md).
- **Consumer lag.** The lag metric reads the processor's consumer group (`PROCESSOR_GROUP_ID`,
  default `video-processor`, which must match the processor's `KAFKA_GROUP_ID`) and media-service's
  own group. The Kafka admin API is used, and a failure shows as no value, counted in
  `securestream_monitor_errors_total`.

## Running

```bash
cp .env.example .env    # adjust if needed
npm ci && npm run generate
npm run migrate         # prisma migrate deploy
npm run dev
```

In compose, the `media-migrate` service (the image's `migrate` stage) applies migrations once
before `media-service` starts; the runtime image contains neither the Prisma CLI nor dev
dependencies. Configuration is validated at start-up (`src/config.ts`); see `.env.example`.

## Tests

```bash
npm test                    # unit: auth, validation, limits, config (no database)
npm run test:integration    # against Postgres: DATABASE_URL, default localhost:5433/mediastream_test
```

The integration suite applies the migrations, empties the tables before each test, and covers
the upload flow, the outbox, pagination and search, permissions, and cross-tenant isolation
(another company cannot list, read, edit, delete or complete a video, and cannot tell it exists).
It also covers the relay (order, envelopes, broker failures, batch size, two relays at once,
pruning) and the results consumer (transitions, duplicates, stale and cross-company events, orphan
cleanup). Tokens are real RS256 JWTs; storage and Kafka are fakes, and the Kafka wiring is
exercised in the compose stack. CI also checks the migrations match
the schema (`prisma migrate diff --exit-code`).
