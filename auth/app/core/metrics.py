"""Prometheus metrics.

Served on their own port (METRICS_PORT, off unless set), never on the app port. Labels are fixed
enumerations only: company, user, video and request ids stay in the logs (tests/test_metrics.py
checks this). The gateway has the same HTTP metric (api-gateway/app/metrics.py).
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

LOGINS = Counter(
    "securestream_logins_total",
    "Sign-in attempts by method and outcome.",
    ["method", "outcome"],
)
TOKEN_REFRESHES = Counter(
    "securestream_token_refreshes_total",
    "Refresh-token exchanges by outcome.",
    ["outcome"],
)
BILLING_WEBHOOKS = Counter(
    "securestream_billing_webhooks_total",
    "Billing webhooks received, by outcome.",
    ["outcome"],
)
PLAN_LIMIT_REFUSALS = Counter(
    "securestream_plan_limit_refusals_total",
    "Requests refused because the company's plan limit was reached.",
    ["limit"],
)

_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"})

# Every label value that can appear in a business counter. Anything else is folded into "other",
# so a new error code cannot create unbounded series.
LOGIN_OUTCOMES = frozenset(
    {
        "success",
        "idp_error",
        "state_mismatch",
        "login_rejected",
        "account_disabled",
        "sso_not_configured",
        "seat_limit",
        "idp_timeout",
        "idp_unavailable",
        "login_failed",
        "invalid",
        "expired",
        "used",
        "sso_required",
        "rate_limited",
        "other",
    }
)


def method_label(method: str) -> str:
    return method if method in _METHODS else "_OTHER"


def status_class(status: int) -> str:
    return f"{status // 100}xx" if 100 <= status < 600 else "5xx"


def observe_request(method: str, route: str, status: int, seconds: float) -> None:
    HTTP_DURATION.labels(method_label(method), route, status_class(status)).observe(seconds)


def count_login(method: str, outcome: str) -> None:
    LOGINS.labels(method, outcome if outcome in LOGIN_OUTCOMES else "other").inc()


def start_metrics_server(port: int) -> WSGIServer:
    """Serves /metrics on its own port from a background thread. Call shutdown() and
    server_close() on the result to stop it."""
    # All interfaces inside the container; compose exposes the port to the network, never the host.
    server, _ = start_http_server(port, addr="0.0.0.0")  # noqa: S104
    return server
