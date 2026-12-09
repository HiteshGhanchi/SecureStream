"""Writes the auth service's OpenAPI document (F13). The app serves no docs routes; this file is
the published spec, and tests/test_openapi.py fails when it is out of date.

    python -m app.openapi_export openapi.json
"""

import json
import sys
from typing import Any

from app.main import app

SERVERS = [{"url": "http://localhost:8001", "description": "Through the gateway (local stack)"}]


def build() -> dict[str, Any]:
    app.openapi_schema = None  # rebuild, never a cached copy
    spec = app.openapi()
    spec["servers"] = SERVERS
    spec["info"]["description"] = (
        "Sign-in (OIDC and emailed links), sessions, companies, people and billing. Reached only "
        "through the API gateway. Operations tagged dev-only answer only in development settings."
    )
    return spec


def render() -> str:
    return json.dumps(build(), indent=2, sort_keys=False) + "\n"


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else "openapi.json"
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(render())
    print(f"wrote {path}")
