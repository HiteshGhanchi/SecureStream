"""Writes the API gateway's OpenAPI document (F13). The gateway serves no docs routes. Its own
endpoints are /health and /ready; everything else is forwarded by path prefix, so the operations
of the services behind it are in their own documents (auth/openapi.json, media-service/openapi.json).
This document describes the contract the gateway adds in front of them. tests/test_openapi.py fails
when it is out of date.

    python -m app.openapi_export openapi.json
"""

import json
import sys
from typing import Any

from app.core.config import Settings
from app.main import app

METHODS = ["get", "post", "put", "patch", "delete"]
# The defaults of the settings class, not the running configuration: the document must not change with
# the environment or a local .env file it is generated in.
DEFAULTS = {name: field.default for name, field in Settings.model_fields.items()}
ROUTE_PREFIXES = ["/api/media", "/auth"]  # Settings.routes(), longest first
ERROR_BODY = {"$ref": "#/components/schemas/GatewayError"}


def _error(description: str, headers: dict[str, Any] | None = None) -> dict[str, Any]:
    response: dict[str, Any] = {
        "description": description,
        "content": {"application/json": {"schema": ERROR_BODY}},
    }
    if headers:
        response["headers"] = headers
    return response


def _proxy_operation() -> dict[str, Any]:
    routes = ", ".join(f"`{prefix}`" for prefix in ROUTE_PREFIXES)
    public = ", ".join(f"`{p}`" for p in DEFAULTS["public_paths"])
    prefixes = ", ".join(f"`{p}`" for p in DEFAULTS["public_path_prefixes"])
    webhooks = ", ".join(f"`{p}`" for p in DEFAULTS["webhook_paths"])
    return {
        "tags": ["proxy"],
        "summary": "Any other path is forwarded to the service that owns its prefix",
        "x-note": "One `/{path}` entry stands for every path below the prefixes.",
        "description": (
            f"Paths starting with {routes} are forwarded to auth and media-service (see their documents "
            "for the operations). Any other path answers 404.\n\n"
            "Every other request needs a valid access token (`Authorization: Bearer`, RS256, checked "
            f"against auth's JWKS). Without one the answer is 401. Open paths: {public}; and everything "
            f"below {prefixes}, which carry their own tokens. The webhook path ({webhooks}) "
            "takes the provider's signature instead.\n\n"
            "Identity headers a client sends (`X-User-*`, `X-Company-*`, `X-Auth-*`, `X-Tenant-*`) "
            "are dropped; "
            "the services verify the forwarded access token themselves. "
            "Every response carries `X-Request-Id`; send one to choose it. Rate limits are per user and per "
            "company (sized by the token's plan), per address for open paths, and per address for playback "
            "and webhooks. Over a limit the answer is 429 with `Retry-After`. Oversized headers, URLs and "
            "bodies are refused with 431, 414 and 413 before they are forwarded."
        ),
        "security": [{"bearerAuth": []}, {}],
        "parameters": [
            {
                "name": "path",
                "in": "path",
                "required": True,
                "schema": {"type": "string"},
                "description": "The rest of the path, including the service prefix.",
            },
            {"name": "X-Request-Id", "in": "header", "required": False, "schema": {"type": "string"}},
        ],
        "responses": {
            "default": {
                "description": "The upstream service's response, relayed as it is (status, headers and body)."
            },
            "400": _error(
                "Invalid path (dot segments), an invalid or conflicting Content-Length and "
                "Transfer-Encoding, or a body that does not match its Content-Length."
            ),
            "401": _error(
                "Missing, invalid or expired access token.",
                {"WWW-Authenticate": {"schema": {"type": "string"}}},
            ),
            "404": _error("No service owns this prefix."),
            "411": _error("A chunked request body without a Content-Length."),
            "413": _error("The body is larger than the gateway accepts."),
            "414": _error("The URL is too long."),
            "415": _error("Compressed request bodies are not accepted."),
            "431": _error("The request headers are too large."),
            "429": _error(
                "Rate limited.",
                {"Retry-After": {"schema": {"type": "integer"}, "description": "Seconds to wait."}},
            ),
            "502": _error("The upstream service could not be reached."),
            "503": _error("The gateway is busy, or token verification is unavailable."),
            "504": _error("The upstream service timed out."),
        },
    }


def build() -> dict[str, Any]:
    app.openapi_schema = None  # rebuild, never a cached copy
    spec = app.openapi()
    spec["servers"] = [{"url": "http://localhost:8001", "description": "The local stack"}]
    spec["info"]["description"] = (
        "The single public entry point: verifies access tokens, rate limits, adds request ids and "
        "routes by path prefix to auth and media-service."
    )
    spec["paths"]["/{path}"] = {method: _proxy_operation() for method in METHODS}
    components = spec.setdefault("components", {})
    components.setdefault("schemas", {})["GatewayError"] = {
        "type": "object",
        "properties": {"detail": {"type": "string"}, "request_id": {"type": "string"}},
        "required": ["detail", "request_id"],
    }
    components["securitySchemes"] = {
        "bearerAuth": {"type": "http", "scheme": "bearer", "bearerFormat": "JWT"}
    }
    return spec


def render() -> str:
    return json.dumps(build(), indent=2, sort_keys=False) + "\n"


if __name__ == "__main__":
    path = sys.argv[1] if len(sys.argv) > 1 else "openapi.json"
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(render())
    print(f"wrote {path}")
