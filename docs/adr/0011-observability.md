# ADR 0011: Observability (request ids, logs, metrics, alerts)

- Status: accepted
- Date: 2026-12-03
- Builds on: ADR 0004 (the request id travels in a Kafka header), ADR 0007 (the fail-open alert)

## Context

F11 asks for request ids end to end, structured logs in every service, Prometheus metrics (request
rate and latency per route, transcode queue depth and duration, failures), a dashboard in compose,
and tracing only if it fits cleanly.

The system has five processes: api-gateway and auth (Python, FastAPI), media-service (the API and
the `media-worker` process, TypeScript, Express) and video-processor (TypeScript). An upload crosses
four of them: the HTTP call, the outbox, Kafka to the processor, and the results back through Kafka.

Constraints from earlier ADRs: services other than the gateway are not published (ADR 0002), the
processor never touches a database and the envelope is a contract (ADR 0004), and every tenant row
carries `company_id` (ADR 0003). Tenant identifiers must not become metric labels, because each
distinct value makes a new time series.

## Options

Which Python library to use for metrics:

1. `prometheus-fastapi-instrumentator` 8.1.0. It labels requests by their handler. The gateway
   has one catch-all route, so that label would say nothing. The library also serves `/metrics` on
   the app port.
2. `prometheus-client` 0.26.0 used directly: one histogram and a small middleware per service.

Which Node library to use:

1. `prom-client`. Deprecated on npm in favour of `@prometheus-io/client`.
2. `@prometheus-io/client` 0.16.1, which has the same API.

Where metrics are served:

1. On the app port at `/metrics`. The gateway would have to block the path, and a client that
   reaches the app could read the metrics.
2. On a separate port (9464) that is never published. The gateway never routes to it.

Tracing:

1. OpenTelemetry SDKs with a collector and a trace store (Jaeger or Tempo). This needs a
   collector and a store that add hundreds of MB of RAM, and there is no official OpenTelemetry
   instrumentation for `@confluentinc/kafka-javascript` (only KafkaJS). The outbox would need
   manual context handling, and the Python FastAPI and httpx instrumentations are beta.
2. Request ids, logs and metrics now, with a seam for tracing later.

Where the request id travels with an event:

1. In the event envelope. The envelope is the ADR 0004 contract, and changing it changes every
   consumer.
2. In a Kafka header named `request-id`. Headers are where CloudEvents binary mode and
   OpenTelemetry put context, and no consumer has to change to ignore it.

Kafka consumer lag and outbox backlog:

1. A separate exporter (kafka-exporter) and another container.
2. The worker computes the gauges itself, from the database and the Kafka admin API, and caches
   them for 10 seconds.

Dashboards and alerts:

1. Prometheus and Grafana, with an Alertmanager for notifications.
2. Prometheus and Grafana only, opt-in under a compose profile. Alert rules are checked with
   promtool, and firing alerts are read on the Prometheus page. No notifications are sent yet.

## Decision

**Libraries.** Python services use `prometheus-client` 0.26.0 directly. Node services use
`@prometheus-io/client` 0.16.1, which replaces the deprecated `prom-client` with the same API. The
Python services call `disable_created_metrics()`, so no `_created` series is written: they double the
series count and nothing uses them.

**Metrics port.** Every service serves its metrics on port 9464 inside the compose network. The port
is off unless `METRICS_PORT` is set. It is never published to the host, and the gateway never routes
to it: `/metrics` answers 404 on the gateway port, and `/auth/metrics` answers 401 because it goes to
auth as a normal path. The media-service API refuses a `METRICS_PORT` equal to its `PORT`. Accepted
risk: any container on the compose network can scrape the metrics. They carry no tenant data.

**One HTTP histogram everywhere:** `http_server_request_duration_seconds{method, route, status_class}`.
The name follows the OpenTelemetry HTTP semantic convention, so dashboards survive a move to OTel.

- `route` is always a template: `/auth/company/users/{user_id}` in auth, `/api/media/videos/:id` in
  media-service, `/auth/*` or `/api/media/*` in the gateway. A request that matches nothing is
  `unmatched`.
- `method` is one of the standard methods. Anything else is `_OTHER`.
- `status_class` is `2xx`, `4xx` and so on. Status codes outside 100 to 599 are `5xx`.
- `/health` and `/ready` are not counted.
- In Express, the route label records the mount path in `res.locals`. Express restores
  `req.baseUrl` when a handler fails with `next(err)`, so it cannot be read when the response ends.

**Forbidden labels.** `company_id`, `user_id`, `video_id`, `request_id`, `email`, `path`, `error` and
`token` never appear as a label. A test in each service checks the registry for them. Auth's
sign-in counter folds unknown outcomes into `other`, so a new error code cannot create new series.

**Request ids.** The client's `X-Request-Id` is kept if it matches `^[A-Za-z0-9._:-]{1,128}$`. Otherwise
the service makes a new one. The id is returned in the response header and in every error body. Auth
and the gateway add `request_id` to error bodies, including unhandled 500s, which answer JSON with
the id. Before, their unhandled errors had no id to match against the logs.

- media-service stores the id in a new `outbox.request_id` column (`VARCHAR(128)`).
- The relay publishes it as the Kafka header `request-id`. It is not an envelope field.
- The processor copies the header onto every event it publishes for that message, including
  `video.dlq`.
- media-worker logs the id on every result it applies.
- `video_id` stays the correlation key for asynchronous work. The request id is the key for one
  request.

**Logs.** Every service writes JSON lines to stdout with `ts` (ISO 8601, UTC), `level` (a word),
`service`, `msg`, and `request_id` when one is known. Playback tokens are redacted from logged paths
(`/api/media/playback/[token]/...`). The gateway's relay warning logs the error, not the URL.
Uvicorn's own access log is turned off in the gateway, because it logged raw paths. Turning it off
with `--no-access-log` is not enough under `--reload`, so the gateway disables the logger in code.

**Pipeline gauges.** media-worker computes these when Prometheus scrapes:

- the outbox backlog and the age of its oldest unpublished row (from the database);
- the videos waiting for or in processing (from the database);
- Kafka consumer lag per group and topic (from the admin API, with a 3-second timeout per call).

The results are cached for 10 seconds, and concurrent scrapes share one load. If the database or
Kafka does not answer, the gauges show no value (labelled series disappear, the others are NaN).
`securestream_monitor_errors_total{source}` counts the failure once, and the alert
`PipelineMonitorFailing` fires on it. The other pipeline alerts cannot fire during an outage, so
this one covers that case.

**Tracing: not this round.** Propagation is kept in place: request ids everywhere, the gateway
passes `traceparent` through, and Kafka headers can carry it. When tracing is added (the deploy
round), the gateway must start new traces for untrusted clients instead of passing theirs on.

**Dashboards and alerts.** Prometheus v3.16.0 and Grafana 13.3.2 run only under the compose profile
`observability` (`make obs-up`). Both bind to `127.0.0.1`. Grafana has a provisioned Prometheus
datasource and one dashboard, read-only for anonymous visitors. Alert rules are in
`infra/observability/prometheus/alerts.yml`, with unit tests in `alerts.test.yml`. Both are checked by
promtool in CI. There is no Alertmanager.

Grafana moved to 13.3.2 (CVE fixes) on 2026-12-09. Follow-up: move Prometheus to its next 3.16 patch
release once that release is two weeks old (none exists yet on 2026-12-09).

## Consequences

- The gateway and auth each have a logging and request id module. Each service is built from its own
  folder, so the code is copied, not shared. The two copies must be kept in step; both have a comment
  that says so.
- Python logs use `warning` for the warn level, and Node logs use `warn`. Queries that filter by level
  must allow for both.
- The gateway writes an access line for every request, including health checks. The other services
  leave health checks out of their logs.
- `/ready` on media-worker and video-processor only reflects start-up: it is true once the consumer
  is subscribed, and false at shutdown. A consumer that dies later, while the process keeps running,
  is not detected. This is a known limitation. Both services restart with `restart: unless-stopped`
  when the process exits.
- Only five of the nine alerts have unit tests. `GatewayLatencyHigh`, `TranscodeBacklog`,
  `TranscodeDeadLetters` and `BillingWebhookProblems` are checked by the CI config check, not by a
  rule test.
- The gauges depend on the database and Kafka answering within 3 seconds (Kafka) or the query time
  (database). Under a slow broker, the gauges show no value for a while, and that is visible on the
  dashboard as gaps.
- The observability profile adds about 320 MiB of RAM (measured, see `docs/OBSERVABILITY.md`). It is
  opt-in, so the default stack does not pay for it.
- Traces do not exist yet. An incident spanning the gateway, the outbox and the processor is followed
  by request id in the logs, which is manual.
- Metric names and labels are a contract for dashboards and alerts. Changing one needs a change to
  the dashboard and the alert rules in the same change.
</content>
