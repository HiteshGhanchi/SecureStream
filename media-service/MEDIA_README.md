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

## Data

Prisma schema in [`prisma/schema.prisma`](prisma/schema.prisma), migrations in `prisma/migrations/`.

- `videos`: `company_id` and `uploader_id` are auth's ids (no foreign keys across services);
  `uploader_display` is the uploader's email at upload time (ADR 0003, from the token's `email`
  claim). Ids are UUIDv7, so ordering by id is ordering by creation; pagination uses the id as
  the cursor.
- `outbox`: events written in the same transaction as the change ([ADR 0004](../docs/adr/0004-event-pipeline-outbox-and-kafka.md)).
  Envelope fields `id, type, version, company_id (companyId), occurred_at, data`; `key` is the
  video id (Kafka message key). `published_at` is set when the worker has published the row.
- `processed_events`: ids of events from the processor already applied (deduplication).

| Event | Data |
|---|---|
| `video.uploaded` v1 | `video_id, raw_key, hls_prefix, content_type, size_bytes, uploader_id` |
| `video.ready` v1 (consumed) | `video_id, hls_playlist_key, duration_seconds`, and since F6 `poster_key, thumbnail_key, renditions` (optional) |
| `video.deleted` v1 | `video_id, deleted_by` |

Every query filters by the caller's `company_id`. Search escapes `%`, `_` and `\`.

## Worker

`node dist/worker.js` (compose service `media-worker`, same image as the API) runs two loops:

- **Outbox relay.** Claims unpublished rows with `SELECT ... FOR UPDATE SKIP LOCKED` (batches of
  `RELAY_BATCH_SIZE`), publishes them with an idempotent producer (`acks=all`) to the topic named
  by their type, then marks them published in the same transaction. At least once, in order per
  video (run one relay; a second one is safe but can interleave a video's events). Polls every
  `RELAY_POLL_INTERVAL_MS` when idle, backs off up to 30 s on errors.
- **Results consumer** (group `media-service`; `video.processing`, `video.ready`, `video.failed`).
  Each event is applied in one transaction with its id inserted into `processed_events`, so a
  redelivered event changes nothing. Only the video of the company named in the envelope is
  touched; statuses never move backwards (`ready` and `failed` only from `uploaded`/`processing`).
  A `video.ready` with any key (playlist, poster, thumbnail) outside the video's own prefix is
  rejected. A `video.ready`
  for a video deleted meanwhile removes the renditions the processor just wrote. Malformed events
  are logged and skipped; database or storage errors make the event be delivered again.

Published outbox rows and processed ids older than `EVENT_RETENTION_DAYS` are pruned hourly.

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
