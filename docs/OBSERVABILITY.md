# Observability

How to run the local metrics and dashboards, read the logs, follow one request across services,
and what each metric and alert means. The decisions are in [ADR 0011](adr/0011-observability.md).

## Running it

The metrics stack is opt-in. The default `make up` does not start Prometheus or Grafana.

| Command | What it does |
|---|---|
| `make obs-up` | Starts the whole stack plus Prometheus and Grafana, and waits until they are healthy |
| `make obs-check` | Waits up to 60 seconds for Prometheus to report every scrape target as up (needs `curl` and `jq`) |
| `make trace ID=<request id>` | Prints every log line with that request id, oldest first (needs `jq`) |
| `make down` | Stops the stack, including the observability containers. Data volumes are kept |

| URL | What |
|---|---|
| http://127.0.0.1:9090 | Prometheus: targets, the query page, and the Alerts page |
| http://127.0.0.1:3000 | Grafana, the "SecureStream overview" dashboard. Anonymous visitors can view it |

Sign in to Grafana as `admin` with password `admin` to edit. That default is for development
only: set `GRAFANA_ADMIN_PASSWORD` to change it. `PROMETHEUS_PORT` and `GRAFANA_PORT` change the
host ports. Both bind to `127.0.0.1`.

Prometheus keeps 3 days of data or 512 MB, whichever comes first. Its scrape interval is 15 seconds.

Every service serves its metrics on port 9464 inside the compose network. Nothing is published
to the host. Prometheus reaches each service at `<service>:9464`
([`infra/observability/prometheus/prometheus.yml`](../infra/observability/prometheus/prometheus.yml)).

## Logs

Every service writes one JSON object per line to stdout.

| Field | In | Meaning |
|---|---|---|
| `ts` | all | ISO 8601 time, UTC, milliseconds |
| `level` | all | Level word. Python services write `warning`, Node services write `warn` |
| `service` | all | `api-gateway`, `auth`, `media-service`, `media-worker`, `video-processor` |
| `msg` | all | Short message, for example `request`, `upload completed`, `video done` |
| `request_id` | when known | The request that caused the line (see below) |
| `logger` | Python | The logger name |
| `video_id`, `event_id`, `type`, `outcome`, ... | where relevant | Extra fields of the line |

Access lines (one per request):

- **api-gateway** (`msg: "request"`): `method`, `path`, `status`, `duration_ms`, `client_ip`,
  `upstream`, `company_id`, `user_id`. Health checks are logged too.
- **auth** (`msg: "request"`): `method`, `route` (the template, such as `/auth/company/users/{user_id}`),
  `status`, `duration_ms`. Health checks are not logged.
- **media-service** (pino, `msg: "request completed"`): `req.method`, `req.url`, `res.statusCode`,
  `responseTime`, and `company_id` and `user_id` when signed in. Health checks are not logged.

Redaction: a playback token in a path is written as `[token]`, in the gateway and in media-service.
The gateway and media-service do not log `Authorization` or cookie headers.

The gateway's other log lines do not include the request path. Uvicorn's own access log is off there.

## Request ids

Every request has an id:

- If the client sends `X-Request-Id` and it matches `^[A-Za-z0-9._:-]{1,128}$`, the service keeps it.
  Otherwise the service makes a new random id.
- The id is returned in the `X-Request-Id` response header.
- Error bodies carry it as `request_id`, including unhandled 500s.
- Every log line of the request carries it as `request_id`.
- When media-service stores an outbox event, the id is saved with the row. The relay publishes it
  as the Kafka header `request-id`, and the processor copies it onto every event it publishes for
  that message. media-worker logs it when it applies a result.

Ids are not envelope fields. The event envelope is the contract in ADR 0004, and the id is
context, so it travels in a header.

### Following one request

Copy the id from an error body or from the `X-Request-Id` header, then:

```bash
make trace ID=0190a3b4c5d6e7f8a9b0c1d2e3f4a5b6
```

The script reads the logs of the five services and prints each line with that id, sorted by time.

An upload from start to finish, with one id (the upload-complete call), as seen locally:

1. `api-gateway`: `request`, `path: /api/media/videos/<id>/upload-complete`, `status: 200`
2. `media-service`: `upload completed`
3. `video-processor`: `processing video`, then `transcoded`, then `video done` (`outcome: ready`)
4. `media-worker`: `processor event` with `type: video.processing`, then `type: video.ready`
   (`outcome: applied`)

The service lines of steps 2 to 4 carry the video id as `video_id`. Use it to find everything about
one video, including work done under other request ids (for example, the processor run that a
redelivery started).

## Metrics

The HTTP metric is the same in the three HTTP services, and the Node worker services add their own
metrics. Node services also expose the default metrics of their client library (`process_*`,
`nodejs_*`). Python services expose the default `process_*` and `python_*` metrics.

### Catalog

Names, labels and where each is recorded. "Route" and "status" are the values of the labels.

**All HTTP services**

| Metric | Type | Labels | Recorded in |
|---|---|---|---|
| `http_server_request_duration_seconds` | histogram | `method`, `route`, `status_class` | api-gateway: [`app/observability.py`](../api-gateway/app/observability.py) (`/auth/*`, `/api/media/*`, `unmatched`). auth: [`app/core/observability.py`](../auth/app/core/observability.py) (route template). media-service: [`src/metrics.ts`](../media-service/src/metrics.ts) (`httpMetrics`) |

`status_class` is `2xx`, `3xx`, `4xx` or `5xx`. `method` is one of GET, POST, PUT, PATCH, DELETE,
OPTIONS, HEAD, or `_OTHER`. `/health` and `/ready` are not counted.

**api-gateway** ([`app/metrics.py`](../api-gateway/app/metrics.py), [`app/main.py`](../api-gateway/app/main.py), [`app/proxy.py`](../api-gateway/app/proxy.py))

| Metric | Type | Labels | Values |
|---|---|---|---|
| `securestream_rate_limit_refusals_total` | counter | `bucket`, `limit` | `bucket`: `anonymous`, `playback`, `webhook`, `plan`. `limit`: `ip`, `user`, `company` |
| `securestream_rate_limit_fail_open_total` | counter | none | Requests let through because Redis failed (ADR 0007) |
| `securestream_gateway_upstream_errors_total` | counter | `upstream`, `kind` | `upstream`: `auth`, `media`. `kind`: `busy` (pool exhausted, 503), `timeout` (504), `unavailable` (502) |

**auth** ([`app/core/metrics.py`](../auth/app/core/metrics.py))

| Metric | Type | Labels | Values and where recorded |
|---|---|---|---|
| `securestream_logins_total` | counter | `method`, `outcome` | `method`: `sso`, `magic_link` (`auth_router.py`, `onboarding_router.py`). `outcome` is one of a fixed list (success, idp_error, state_mismatch, login_rejected, account_disabled, seat_limit, rate_limited, and others); anything else is `other` |
| `securestream_token_refreshes_total` | counter | `outcome` | `ok`, `missing` (no cookie), `rejected` (`auth_router.py`) |
| `securestream_billing_webhooks_total` | counter | `outcome` | Refused: `too_large`, `invalid_signature`, `malformed` (body is not a webhook event). Handled: `applied`, `duplicate`, `stale`, `unmatched`, `ignored` (`billing_router.py`, `billing_service.py`) |
| `securestream_plan_limit_refusals_total` | counter | `limit` | `seats` (`services/seats.py`) |

**media-service API** ([`src/metrics.ts`](../media-service/src/metrics.ts))

| Metric | Type | Labels | Recorded in |
|---|---|---|---|
| `securestream_plan_limit_refusals_total` | counter | `limit` | `max_upload` (`videos/routes.ts`), `storage`, `transcode_minutes`, `active_links` (`usage.ts`, `planLimitError`) |
| `securestream_uploads_started_total` | counter | none | `videos/routes.ts` (presigned upload issued) |
| `securestream_uploads_completed_total` | counter | none | `videos/routes.ts` (upload completed, first time only) |
| `securestream_playback_starts_total` | counter | `viewer`, `counted` | `playback.ts`. `viewer`: `user` or `recipient`. `counted`: `true` or `false` (false when a restart within the dedupe window does not count as a view) |

**media-worker** ([`src/pipeline-metrics.ts`](../media-service/src/pipeline-metrics.ts), [`src/relay.ts`](../media-service/src/relay.ts), [`src/results.ts`](../media-service/src/results.ts), [`src/worker.ts`](../media-service/src/worker.ts))

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `securestream_outbox_published_total` | counter | `type` | Outbox events published to Kafka, by event type |
| `securestream_outbox_relay_failures_total` | counter | none | Relay batches that failed and will be retried |
| `securestream_processor_events_total` | counter | `type`, `outcome` | Processor results consumed. `outcome`: `applied`, `duplicate`, `stale`, `orphan`, `rejected`, or `malformed` (`type` is then the topic) |
| `securestream_video_ready_seconds` | histogram | none | Upload complete to playable, end to end. Recorded when a `video.ready` moves a video to `ready` |
| `securestream_outbox_unpublished` | gauge | none | Outbox rows not yet published |
| `securestream_outbox_oldest_unpublished_age_seconds` | gauge | none | Age of the oldest unpublished row; 0 when there is none |
| `securestream_videos` | gauge | `status` | Videos `uploaded` or `processing` (the transcode queue) |
| `securestream_kafka_consumer_lag` | gauge | `group`, `topic` | Messages not yet consumed. Groups: `video-processor` (`PROCESSOR_GROUP_ID`) on `video.uploaded`, and `media-service` on the processor's topics |
| `securestream_monitor_errors_total` | counter | `source` | Failed pipeline gauge reads: `db` or `kafka` |

The gauges are computed at scrape time and cached for 10 seconds. If the database or Kafka does
not answer, the gauges show no value: the labelled series disappear, the others are NaN. The
`securestream_monitor_errors_total` counter records the failure.

**video-processor** ([`src/metrics.ts`](../video-processor/src/metrics.ts), [`src/job.ts`](../video-processor/src/job.ts), [`src/consume.ts`](../video-processor/src/consume.ts))

| Metric | Type | Labels | Meaning |
|---|---|---|---|
| `securestream_transcode_jobs_total` | counter | `outcome` | `video.uploaded` messages handled: `ready`, `failed`, `dead_lettered`, `malformed` |
| `securestream_transcode_failures_total` | counter | `code` | Videos that could not be processed: `invalid_media`, `too_long`, `source_missing` (permanent), `processing_error` (retries used up) |
| `securestream_transcode_retries_total` | counter | none | Attempts that failed and were retried |
| `securestream_transcode_stage_seconds` | histogram | `stage` | Time in each stage: `download`, `probe`, `transcode`, `upload` |
| `securestream_transcode_realtime_factor` | histogram | none | Transcode seconds per second of video (below 1 is faster than real time) |
| `securestream_transcode_in_progress` | gauge | none | Videos being processed now |

### Label rules

- Labels are fixed enumerations. A label value comes from a short list in code, never from
  input. Unknown values are folded into `other` (or `_OTHER` for methods).
- Never use as a label: `company_id`, `user_id`, `video_id`, `request_id`, `email`, `path`, `error`,
  `token`. Each service has a test that fails if one appears in its registry.
- Route labels are templates (`/api/media/videos/:id`), never the raw path.
- Ids, emails and error messages belong in the logs.
- Each label multiplies the number of series. Estimate the count as the product of the values
  each label can take, and keep it small.

### Adding a metric

1. Define it in the service's metrics module (`app/core/metrics.py`, `app/metrics.py`,
   `src/metrics.ts`, `src/pipeline-metrics.ts` or `video-processor/src/metrics.ts`), not inline
   at the call site.
2. Name it `securestream_<what>_<unit>`. Counters end in `_total`. Durations are in seconds.
3. Choose labels from fixed lists. Fold anything unknown into `other`.
4. Record it where the event happens, and check the change with the service's tests.
5. Add it to this catalog. Add a panel to the dashboard, or an alert with a rule test in
   `alerts.test.yml`, if it needs one.
6. Run `make lint` and the service's unit tests.

## Alerts

Rules are in [`infra/observability/prometheus/alerts.yml`](../infra/observability/prometheus/alerts.yml).
Prometheus shows firing alerts on its Alerts page. There is no Alertmanager, so nothing sends
notifications yet.

| Alert | Fires when | Severity | First look |
|---|---|---|---|
| `TargetDown` | `up == 0` for 2 minutes: Prometheus cannot scrape a service's port 9464 | critical | `make ps` (is the container up and healthy?) and its logs. Check that `METRICS_PORT` is set |
| `High5xxRate` | More than 5% of a service's requests are 5xx over 5 minutes, with more than 0.1 requests per second | critical | The "Gateway 5xx ratio" and "Errors by route" panels. Then the service's logs, for lines with the 5xx status |
| `GatewayLatencyHigh` | Gateway p95 above 1 second for 10 minutes | warning | "Gateway latency" and "p95 by route". Look for upstream errors in `securestream_gateway_upstream_errors_total` |
| `OutboxStuck` | The oldest unpublished outbox row is older than 60 seconds for 5 minutes | critical | media-worker logs for `outbox relay failed`, whether Kafka is up, and `securestream_outbox_relay_failures_total` |
| `PipelineMonitorFailing` | `securestream_monitor_errors_total` increases over 5 minutes, for 5 minutes | warning | media-worker logs for `pipeline gauges:` lines. The `source` label says `db` or `kafka`. While this fires, `OutboxStuck` and `TranscodeBacklog` cannot |
| `TranscodeBacklog` | More than 10 messages of processor lag for 15 minutes, or more than 10 videos `uploaded` | warning | "Videos waiting" and "Kafka consumer lag". Then video-processor logs and `securestream_transcode_in_progress` |
| `TranscodeDeadLetters` | A job was dead-lettered in the last 30 minutes | warning | video-processor logs for `giving up after retries` (it has the error), and the `video.dlq` topic |
| `RateLimitFailingOpen` | Redis failed a rate-limit check in the last 5 minutes | warning | Redis container and logs. Until Redis is back, the gateway does not enforce rate limits (ADR 0007) |
| `BillingWebhookProblems` | An invalid signature or an unmatched webhook in the last hour | warning | auth logs for the webhook. A bad signature can mean the webhook secret does not match the provider's |

Five of the nine rules have unit tests in
[`alerts.test.yml`](../infra/observability/prometheus/alerts.test.yml): `TargetDown`, `OutboxStuck`,
`High5xxRate`, `PipelineMonitorFailing` and `RateLimitFailingOpen`. All nine are checked for valid
syntax by promtool in CI.

## Dashboard

The dashboard "SecureStream overview" is provisioned from
[`infra/observability/grafana/dashboards/securestream-overview.json`](../infra/observability/grafana/dashboards/securestream-overview.json).
It has five sections:

- **Health**: targets up, gateway requests per second by route, gateway 5xx ratio, gateway latency
  (p50, p95, p99).
- **Services**: top routes by rate, p95 by route, and errors by route for auth and media-service.
- **Pipeline**: outbox backlog and its oldest age, Kafka consumer lag, videos waiting, transcode
  stage time (p50 and p95), realtime factor (p50), upload to ready (p95), transcode outcomes and
  processor events applied, both over the last hour.
- **Business**: uploads, playback starts, logins by outcome, billing webhooks, plan limit refusals,
  and rate-limit refusals with fail-open.
- **Runtime**: resident memory of each process, and the Node event loop lag (p99).

## Resource use

Measured on 2026-12-03 after one end-to-end run, with `docker stats`. These are single snapshots,
not a load test.

| Container | Memory | Limit |
|---|---|---|
| prometheus | 42 MiB | 300 MB (`mem_limit: 300m`) |
| grafana | 281 MiB | 512 MB (`mem_limit: 512m`) |

The observability profile therefore adds about 320 MiB.

The application services that serve metrics, in the same run:

| Service | Memory |
|---|---|
| api-gateway | 79 MiB |
| auth | 114 MiB |
| media-service | 74 MiB |
| media-worker | 67 MiB |
| video-processor | 84 MiB |

## CI

- [`observability.yml`](../.github/workflows/observability.yml) runs when `infra/observability/**`
  changes. It checks the Prometheus config and the rules with promtool, runs the alert unit tests,
  and checks that the dashboard is valid JSON.
- [`compose-smoke.yml`](../.github/workflows/compose-smoke.yml) starts the stack with the
  `observability` profile, so Prometheus scrapes every service, and then checks:
  - every scrape target is up (`scripts/obs-check.sh`);
  - a transcode job reached `ready`, using the metric in Prometheus;
  - the request id of an upload appears in media-service (`upload completed`), video-processor
    (`processing video`) and media-worker (`processor event`, `video.ready`);
  - `/metrics` is not routed by the gateway (404), `/auth/metrics` answers 401, and port 9464 is
    not published;
  - a playback token sent to the gateway does not appear in its logs.

## Not done, and why

- **Tracing.** No OpenTelemetry instrumentation exists for the Kafka client in use, the outbox would
  need manual context handling, and a collector and trace store add hundreds of MB. Request ids,
  the `traceparent` pass-through in the gateway, and Kafka headers keep the way open. See ADR 0011.
- **Alertmanager.** Alerts show on the Prometheus page only. Notifications need a destination
  that the project has not chosen yet.
- **Long retention.** Prometheus keeps 3 days. Longer history needs a larger volume and a decision
  on where it lives, which belongs to the deploy round.
- **Dependency updates.** Grafana moves to 13.3.2 (CVE fixes), and Prometheus to its next patch
  release once it is two weeks old (on or after 2026-12-08).
</content>
