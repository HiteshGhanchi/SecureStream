"""The published OpenAPI document matches the code, and the app serves no docs routes (F13)."""

from pathlib import Path

from fastapi.testclient import TestClient

from app import openapi_export
from app.main import app

SPEC = Path(__file__).resolve().parent.parent / "openapi.json"


def test_the_committed_spec_matches_the_code():
    assert SPEC.read_text(encoding="utf-8") == openapi_export.render(), (
        "auth/openapi.json is out of date: run `python -m app.openapi_export openapi.json` in auth/"
    )


def test_each_router_is_in_the_spec():
    # FastAPI builds the spec from the routes themselves; this guards against a router left out.
    paths = set(openapi_export.build()["paths"])
    for path in ("/auth/login-init", "/auth/signup", "/auth/company/users", "/auth/billing/plans", "/ready"):
        assert path in paths


def test_dev_only_routes_are_tagged():
    paths = openapi_export.build()["paths"]
    for path in ("/auth/billing/dev/simulate", "/auth/company/domain/simulated-txt"):
        operations = paths[path].values()
        assert all("dev-only" in op.get("tags", []) for op in operations), path


def test_no_docs_routes_are_served():
    client = TestClient(app)
    for path in ("/openapi.json", "/docs", "/redoc"):
        assert client.get(path).status_code == 404
