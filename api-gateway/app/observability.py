"""Request ids and structured JSON logs.

Every request gets an id: the client's X-Request-Id if it looks sane, otherwise a new one. It is
sent to the upstream, returned to the client and included in every log line of the request.

auth has a near-identical module (auth/app/core/observability.py). Each service is built from its own
folder, so the code is copied rather than shared: keep the two in step.
"""

import json
import logging
import re
import sys
import time
import uuid
from contextvars import ContextVar
from datetime import UTC, datetime
from typing import Any

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app import metrics
from app.core.config import settings

SERVICE_NAME = "api-gateway"
REQUEST_ID_HEADER = "x-request-id"
_VALID_REQUEST_ID = re.compile(r"^[A-Za-z0-9._:-]{1,128}$")
# Playback URLs carry a credential in the path (/api/media/playback/<token>/...): never log it.
_PLAYBACK_TOKEN = re.compile(r"^(/api/media/playback/)[^/]+")
# Health checks run every few seconds; counting them is noise.
_QUIET_PATHS = frozenset({"/health", "/ready"})

request_id_var: ContextVar[str] = ContextVar("request_id", default="-")

access_logger = logging.getLogger("gateway.access")
error_logger = logging.getLogger("gateway.error")


class JsonFormatter(logging.Formatter):
    def format(self, record: logging.LogRecord) -> str:
        entry: dict[str, Any] = {
            "ts": datetime.fromtimestamp(record.created, UTC).isoformat(timespec="milliseconds"),
            "level": record.levelname.lower(),
            "service": SERVICE_NAME,
            "logger": record.name,
            "msg": record.getMessage(),
            "request_id": request_id_var.get(),
        }
        fields = getattr(record, "fields", None)
        if isinstance(fields, dict):
            entry.update(fields)
        if record.exc_info:
            entry["exc"] = self.formatException(record.exc_info)
        return json.dumps(entry, default=str)


def configure_logging(level: str) -> None:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(JsonFormatter())
    root = logging.getLogger()
    root.handlers = [handler]
    root.setLevel(level.upper())
    # uvicorn's own loggers go through the same JSON handler.
    for name in ("uvicorn", "uvicorn.error", "uvicorn.access"):
        logger = logging.getLogger(name)
        logger.handlers = []
        logger.propagate = True
    # Our access line replaces uvicorn's, which logs raw paths (playback tokens included). Turned off
    # here because --no-access-log is not applied to the worker process under --reload.
    logging.getLogger("uvicorn.access").disabled = True
    # One access-log line per request already covers upstream calls.
    logging.getLogger("httpx").setLevel(logging.WARNING)


def redact_path(path: str) -> str:
    return _PLAYBACK_TOKEN.sub(r"\1[token]", path)


def route_label(path: str) -> str:
    """The gateway's own routing table: `/auth/*`, `/api/media/*`, or `unmatched`."""
    for prefix, _ in settings.routes():
        if path == prefix or path.startswith(prefix + "/"):
            return f"{prefix}/*"
    return "unmatched"


def resolve_request_id(incoming: str | None) -> str:
    if incoming and _VALID_REQUEST_ID.fullmatch(incoming):
        return incoming
    return uuid.uuid4().hex


class RequestContextMiddleware:
    """Sets the request id, adds it to the response and writes one access-log line per request."""

    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        incoming = None
        for name, value in scope["headers"]:
            if name == REQUEST_ID_HEADER.encode():
                incoming = value.decode("latin-1")
                break
        request_id = resolve_request_id(incoming)
        token = request_id_var.set(request_id)
        scope.setdefault("state", {})["request_id"] = request_id
        start = time.perf_counter()
        status = 500
        started = False

        async def send_with_id(message: Message) -> None:
            nonlocal status, started
            if message["type"] == "http.response.start":
                started = True
                status = message["status"]
                headers = [(k, v) for k, v in message.get("headers", []) if k != REQUEST_ID_HEADER.encode()]
                headers.append((REQUEST_ID_HEADER.encode(), request_id.encode()))
                message = {**message, "headers": headers}
            await send(message)

        try:
            await self.app(scope, receive, send_with_id)
        except Exception:
            # Logged here, while the request id is still set. Starlette's own 500 handler sits
            # outside this middleware and would answer without the id, so answer here instead.
            error_logger.exception("unhandled error")
            if started:
                raise
            body = json.dumps({"detail": "Internal server error", "request_id": request_id}).encode()
            await send_with_id(
                {
                    "type": "http.response.start",
                    "status": 500,
                    "headers": [
                        (b"content-type", b"application/json"),
                        (b"content-length", str(len(body)).encode()),
                    ],
                }
            )
            await send_with_id({"type": "http.response.body", "body": body})
        finally:
            duration = time.perf_counter() - start
            if scope["path"] not in _QUIET_PATHS:
                metrics.observe_request(scope["method"], route_label(scope["path"]), status, duration)
            state = scope.get("state", {})
            identity = state.get("identity")
            access_logger.info(
                "request",
                extra={
                    "fields": {
                        "method": scope["method"],
                        "path": redact_path(scope["path"]),
                        "status": status,
                        "duration_ms": round(duration * 1000, 1),
                        "client_ip": state.get("client_ip"),
                        "upstream": state.get("upstream"),
                        "company_id": getattr(identity, "company_id", None),
                        "user_id": getattr(identity, "user_id", None),
                    }
                },
            )
            request_id_var.reset(token)
