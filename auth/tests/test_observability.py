import json
import logging
import urllib.request

from fastapi.testclient import TestClient
from prometheus_client import REGISTRY

from app.core.metrics import start_metrics_server
from app.core.observability import JsonFormatter, request_id_var
from app.main import app

client = TestClient(app)

FORBIDDEN_LABELS = {"company_id", "user_id", "video_id", "request_id", "email", "path", "error", "token"}


def _count(route: str, status_class: str, method: str = "GET") -> float:
    value = REGISTRY.get_sample_value(
        "http_server_request_duration_seconds_count",
        {"method": method, "route": route, "status_class": status_class},
    )
    return value or 0.0


def test_request_id_is_kept_when_valid() -> None:
    response = client.get("/auth/.well-known/jwks.json", headers={"X-Request-Id": "abc-123"})
    assert response.headers["x-request-id"] == "abc-123"


def test_request_id_is_replaced_when_invalid() -> None:
    response = client.get("/auth/.well-known/jwks.json", headers={"X-Request-Id": "bad id with spaces"})
    assert response.headers["x-request-id"] != "bad id with spaces"
    assert len(response.headers["x-request-id"]) == 32


def test_error_bodies_carry_the_request_id() -> None:
    response = client.get("/auth/no-such-page", headers={"X-Request-Id": "rid-404"})
    assert response.status_code == 404
    assert response.json()["request_id"] == "rid-404"

    response = client.post("/auth/signup", json={}, headers={"X-Request-Id": "rid-422"})
    assert response.status_code == 422
    assert response.json()["request_id"] == "rid-422"
    assert isinstance(response.json()["detail"], list)


def test_log_lines_are_json_with_service_and_request_id() -> None:
    record = logging.LogRecord("auth.test", logging.WARNING, __file__, 1, "hello %s", ("there",), None)
    token = request_id_var.set("rid-log")
    try:
        line = json.loads(JsonFormatter().format(record))
    finally:
        request_id_var.reset(token)
    assert line["service"] == "auth"
    assert line["level"] == "warning"
    assert line["msg"] == "hello there"
    assert line["request_id"] == "rid-log"
    assert line["ts"].endswith("+00:00")


def test_requests_are_counted_by_route_template() -> None:
    before = _count("/auth/.well-known/jwks.json", "2xx")
    client.get("/auth/.well-known/jwks.json")
    assert _count("/auth/.well-known/jwks.json", "2xx") == before + 1

    before = _count("unmatched", "4xx")
    client.get("/auth/nothing/here/123")
    assert _count("unmatched", "4xx") == before + 1


def test_unknown_methods_are_folded() -> None:
    before = _count("/auth/.well-known/jwks.json", "4xx", method="_OTHER")
    response = client.request("FOO", "/auth/.well-known/jwks.json")
    assert response.status_code == 405
    assert _count("/auth/.well-known/jwks.json", "4xx", method="_OTHER") == before + 1


def test_unhandled_errors_answer_json_with_the_request_id(monkeypatch) -> None:
    from unittest.mock import Mock

    from fastapi import FastAPI

    from app.core import observability
    from app.core.observability import RequestContextMiddleware

    # A mock, not caplog: Alembic's logging config in the migration tests disables existing loggers.
    error_logger = Mock()
    monkeypatch.setattr(observability, "error_logger", error_logger)
    logged_with: list[str | None] = []
    error_logger.exception.side_effect = lambda *_: logged_with.append(observability.request_id_var.get())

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
    # Logged while the request id was still set, so the traceback line carries it.
    assert logged_with == ["rid-500"]


def test_health_checks_are_not_counted() -> None:
    before = _count("/health", "2xx")
    client.get("/health")
    assert _count("/health", "2xx") == before


def test_metrics_are_not_served_on_the_app_port() -> None:
    assert client.get("/metrics").status_code == 404
    assert client.get("/auth/metrics").status_code == 404


def test_metrics_server_serves_prometheus_text() -> None:
    server = start_metrics_server(0)
    try:
        port = server.server_port
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/metrics", timeout=5) as response:  # noqa: S310
            body = response.read().decode()
    finally:
        server.shutdown()
        server.server_close()
    assert "http_server_request_duration_seconds" in body
    assert "securestream_logins_total" in body
    assert "_created" not in body


def test_no_metric_uses_an_identifying_label() -> None:
    for metric in REGISTRY.collect():
        for sample in metric.samples:
            assert not FORBIDDEN_LABELS & set(sample.labels), f"{sample.name} has {set(sample.labels)}"
