"""Request size limits (F12), checked before routing, authentication or forwarding.

Every request body the app sends is small JSON (the largest is a 5000-character description), and
video bytes never pass through the gateway (ADR 0005), so tight limits cost nothing and keep an
oversized request from tying up a worker or reaching an upstream parser. A body must declare its
Content-Length: a chunked upload could not be checked before it is forwarded.
"""

import json

from starlette.types import ASGIApp, Receive, Scope, Send

from app.core.config import settings


class RequestLimitsMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        refusal = self.refusal(scope)
        if refusal is None:
            await self.app(scope, receive, send)
            return
        status, detail = refusal
        request_id = scope.get("state", {}).get("request_id", "")
        body = json.dumps({"detail": detail, "request_id": request_id}).encode()
        await send(
            {
                "type": "http.response.start",
                "status": status,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                    # The rest of an unread body would be taken for the next request.
                    (b"connection", b"close"),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})

    @staticmethod
    def refusal(scope: Scope) -> tuple[int, str] | None:
        headers: list[tuple[bytes, bytes]] = scope["headers"]
        if sum(len(name) + len(value) for name, value in headers) > settings.max_header_bytes:
            return 431, "Request headers too large"

        query = scope.get("query_string", b"")
        url_bytes = len(scope.get("raw_path") or scope["path"].encode()) + (len(query) + 1 if query else 0)
        if url_bytes > settings.max_url_bytes:
            return 414, "URL too long"

        content_length: bytes | None = None
        chunked = False
        for name, value in headers:
            if name == b"content-length":
                content_length = value
            elif name == b"transfer-encoding":
                chunked = True
            elif name == b"content-encoding" and value.strip().lower() not in (b"", b"identity"):
                return 415, "Compressed request bodies are not accepted"

        if content_length is not None and chunked:
            # RFC 9112 6.3: Transfer-Encoding would win and the body would go unmeasured.
            return 400, "Content-Length and Transfer-Encoding are both present"
        if content_length is None:
            return (411, "Content-Length required") if chunked else None
        try:
            length = int(content_length)
        except ValueError:
            return 400, "Invalid Content-Length"
        limit = (
            settings.max_webhook_body_bytes
            if scope["path"] in settings.webhook_paths
            else settings.max_body_bytes
        )
        if length > limit:
            return 413, "Request body too large"
        return None
