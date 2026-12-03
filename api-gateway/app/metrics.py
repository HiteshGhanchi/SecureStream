"""Prometheus metrics.

Served on their own port (METRICS_PORT, off unless set), never on the app port. Labels are fixed
enumerations only: company, user and request ids stay in the logs (tests/test_metrics.py checks
this). auth has the same HTTP metric (auth/app/core/metrics.py): keep the two in step.
"""

import os

# Must be set before prometheus_client is imported: drops the `_created` series.
os.environ.setdefault("PROMETHEUS_DISABLE_CREATED_SERIES", "True")

from wsgiref.simple_server import WSGIServer  # noqa: E402

from prometheus_client import Counter, Histogram, start_http_server  # noqa: E402

# Named after the OpenTelemetry HTTP semantic convention, so dashboards survive a move to OTel.
HTTP_DURATION = Histogram(
    "http_server_request_duration_seconds",
    "Duration of HTTP requests handled by this service.",
    ["method", "route", "status_class"],
    buckets=(0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10, 30),
)
RATE_LIMIT_REFUSALS = Counter(
    "securestream_rate_limit_refusals_total",
    "Requests refused by a rate limit, by bucket and by the limit that refused.",
    ["bucket", "limit"],
)
RATE_LIMIT_FAIL_OPEN = Counter(
    "securestream_rate_limit_fail_open_total",
    "Requests let through without a rate-limit check because Redis was unavailable (ADR 0007).",
)
UPSTREAM_ERRORS = Counter(
    "securestream_gateway_upstream_errors_total",
    "Requests the gateway could not forward, by upstream and kind.",
    ["upstream", "kind"],
)

_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"})


def method_label(method: str) -> str:
    return method if method in _METHODS else "_OTHER"


def status_class(status: int) -> str:
    return f"{status // 100}xx" if 100 <= status < 600 else "5xx"


def observe_request(method: str, route: str, status: int, seconds: float) -> None:
    HTTP_DURATION.labels(method_label(method), route, status_class(status)).observe(seconds)


def start_metrics_server(port: int) -> WSGIServer:
    """Serves /metrics on its own port from a background thread. Call shutdown() and
    server_close() on the result to stop it."""
    # All interfaces inside the container; compose exposes the port to the network, never the host.
    server, _ = start_http_server(port, addr="0.0.0.0")  # noqa: S104
    return server
