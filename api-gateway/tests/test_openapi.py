"""The published OpenAPI document matches the code, and the gateway serves no docs routes (F13)."""

from pathlib import Path

from fastapi.testclient import TestClient

from app import openapi_export
from app.main import app

SPEC = Path(__file__).resolve().parent.parent / "openapi.json"


def test_the_committed_spec_matches_the_code():
    assert SPEC.read_text(encoding="utf-8") == openapi_export.render(), (
        "api-gateway/openapi.json is out of date: "
        "run `python -m app.openapi_export openapi.json` in api-gateway/"
    )


def test_the_gateway_own_endpoints_and_the_proxy_are_in_the_spec():
    paths = openapi_export.build()["paths"]
    assert set(paths) == {"/health", "/ready", "/{path}"}
    assert {"get", "post", "delete"} <= set(paths["/{path}"])


def test_every_service_prefix_is_named_in_the_spec():
    text = openapi_export.render()
    for prefix in ("/auth", "/api/media"):
        assert prefix in text


def test_no_docs_routes_are_served():
    client = TestClient(app)
    for path in ("/openapi.json", "/docs", "/redoc"):
        assert client.get(path).status_code in (401, 404)
