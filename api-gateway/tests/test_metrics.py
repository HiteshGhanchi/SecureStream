"""Gateway metrics and logs: route labels, refusals, fail-open, the metrics port, and that neither
/metrics nor identifying labels leak."""

import json
import logging
import urllib.request

import httpx
import pytest
from prometheus_client import REGISTRY

from app.metrics import start_metrics_server
from app.observability import JsonFormatter, redact_path, route_label
from app.rate_limit import Decision, Limit
from tests.test_gateway import bearer, client, limiter, upstream  # noqa: F401  (fixtures)

FORBIDDEN_LABELS = {"company_id", "user_id", "video_id", "request_id", "email", "path", "error", "token"}


def sample(name: str, labels: dict[str, str] | None = None) -> float:
    return REGISTRY.get_sample_value(name, labels or {}) or 0.0


def requests_counted(route: str, status_class: str, method: str = "GET") -> float:
    return sample(
        "http_server_request_duration_seconds_count",
        {"method": method, "route": route, "status_class": status_class},
    )


async def test_proxied_requests_are_counted_by_upstream_route(client) -> None:  # noqa: F811
    before = requests_counted("/api/media/*", "2xx")
    response = await client.get("/api/media/videos/0b6c1d9e-1111-2222-3333-444455556666", headers=bearer())
    assert response.status_code == 200
    assert requests_counted("/api/media/*", "2xx") == before + 1


async def test_unknown_paths_and_methods_are_folded(client) -> None:  # noqa: F811
    before = requests_counted("unmatched", "4xx")
    await client.get("/no/such/thing", headers=bearer())
    assert requests_counted("unmatched", "4xx") == before + 1

    before = requests_counted("/auth/*", "4xx", method="_OTHER")
    response = await client.request("FOO", "/auth/login-init")
    assert response.status_code == 405
    assert requests_counted("/auth/*", "4xx", method="_OTHER") == before + 1


async def test_metrics_are_not_routed(client, upstream) -> None:  # noqa: F811
    assert (await client.get("/metrics")).status_code == 404
    assert (await client.get("/auth/metrics")).status_code == 401
    assert upstream.requests == []


async def test_refusals_are_counted_by_bucket_and_limit(client, limiter) -> None:  # noqa: F811
    limit = Limit("company", "gateway:rl:company:1", 1)
    limiter.decision = Decision(allowed=False, retry_after=3, refused_by=limit)
    labels = {"bucket": "plan", "limit": "company"}
    before = sample("securestream_rate_limit_refusals_total", labels)
    response = await client.get("/api/media/videos", headers=bearer())
    assert response.status_code == 429
    assert sample("securestream_rate_limit_refusals_total", labels) == before + 1


async def test_failing_open_is_counted(client, limiter) -> None:  # noqa: F811
    limiter.decision = Decision(allowed=True, degraded=True)
    before = sample("securestream_rate_limit_fail_open_total")
    response = await client.post("/auth/login-init", json={"email": "a@b.com"})
    assert response.status_code == 200
    assert sample("securestream_rate_limit_fail_open_total") == before + 1


async def test_unreachable_upstream_is_counted(client, upstream) -> None:  # noqa: F811
    def refuse(request: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused", request=request)

    upstream.reply = refuse
    before = sample("securestream_gateway_upstream_errors_total", {"upstream": "auth", "kind": "unavailable"})
    response = await client.post("/auth/login-init", json={"email": "a@b.com"})
    assert response.status_code == 502
    after = sample("securestream_gateway_upstream_errors_total", {"upstream": "auth", "kind": "unavailable"})
    assert after == before + 1


def test_route_labels_are_the_routing_table() -> None:
    assert route_label("/auth/refresh") == "/auth/*"
    assert route_label("/auth") == "/auth/*"
    assert route_label("/api/media/videos/123") == "/api/media/*"
    assert route_label("/authx") == "unmatched"


@pytest.mark.parametrize(
    ("path", "logged"),
    [
        ("/api/media/playback/eyJhbGciOi.secret.sig/master.m3u8", "/api/media/playback/[token]/master.m3u8"),
        ("/api/media/playback/tok", "/api/media/playback/[token]"),
        ("/api/media/videos/123", "/api/media/videos/123"),
    ],
)
def test_playback_tokens_are_redacted_from_logged_paths(path: str, logged: str) -> None:
    assert redact_path(path) == logged


def test_unhandled_errors_answer_json_with_the_request_id() -> None:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from app.observability import RequestContextMiddleware

    broken = FastAPI()
    broken.add_middleware(RequestContextMiddleware)

    @broken.get("/boom")
    async def boom() -> None:
        raise RuntimeError("kaput")

    test_client = TestClient(broken, raise_server_exceptions=False)
    response = test_client.get("/boom", headers={"X-Request-Id": "rid-500"})
    assert response.status_code == 500
    assert response.json() == {"detail": "Internal server error", "request_id": "rid-500"}
    assert response.headers["x-request-id"] == "rid-500"


def test_uvicorn_access_log_is_off() -> None:
    from app.core.config import settings
    from app.observability import configure_logging

    configure_logging(settings.log_level)
    assert logging.getLogger("uvicorn.access").disabled


def test_log_lines_name_the_service() -> None:
    record = logging.LogRecord("gateway.test", logging.INFO, __file__, 1, "hi", (), None)
    line = json.loads(JsonFormatter().format(record))
    assert line["service"] == "api-gateway"
    assert line["level"] == "info"


def test_metrics_server_serves_prometheus_text() -> None:
    server = start_metrics_server(0)
    try:
        url = f"http://127.0.0.1:{server.server_port}/metrics"
        with urllib.request.urlopen(url, timeout=5) as response:  # noqa: S310
            body = response.read().decode()
    finally:
        server.shutdown()
        server.server_close()
    assert "securestream_rate_limit_refusals_total" in body
    assert "_created" not in body


def test_no_metric_uses_an_identifying_label() -> None:
    for metric in REGISTRY.collect():
        for s in metric.samples:
            assert not FORBIDDEN_LABELS & set(s.labels), f"{s.name} has {set(s.labels)}"
