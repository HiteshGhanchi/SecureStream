"""Request body cap (F12) for every auth endpoint except the payment webhook, which streams and caps
its own body (billing_router.MAX_WEBHOOK_BYTES).

Auth's request bodies are small JSON forms. The gateway enforces the same limit, but auth must not
rely on it: without this, a body of any size would be read into memory and parsed. The body is read
here, up to the limit, before the app sees it, so a body without Content-Length (chunked) is
measured too.
"""

import json

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.observability import request_id_var

MAX_BODY_BYTES = 64 * 1024
EXEMPT_PATHS = {"/auth/billing/webhooks/paddle"}


class BodyLimitMiddleware:
    def __init__(self, app: ASGIApp, max_bytes: int = MAX_BODY_BYTES) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http" or scope["path"] in EXEMPT_PATHS:
            await self.app(scope, receive, send)
            return

        for name, value in scope["headers"]:
            if name == b"content-length" and value.isdigit() and int(value) > self.max_bytes:
                await self._too_large(send)
                return

        chunks: list[bytes] = []
        size = 0
        while True:
            message = await receive()
            if message["type"] != "http.request":
                # The client went away; let the app see the disconnect.
                await self.app(scope, _replaying([message], receive), send)
                return
            body = message.get("body", b"")
            size += len(body)
            if size > self.max_bytes:
                await self._too_large(send)
                return
            chunks.append(body)
            if not message.get("more_body", False):
                break

        body_message: Message = {"type": "http.request", "body": b"".join(chunks), "more_body": False}
        await self.app(scope, _replaying([body_message], receive), send)

    @staticmethod
    async def _too_large(send: Send) -> None:
        body = json.dumps({"detail": "Request body too large", "request_id": request_id_var.get()}).encode()
        await send(
            {
                "type": "http.response.start",
                "status": 413,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(body)).encode()),
                    (b"connection", b"close"),
                ],
            }
        )
        await send({"type": "http.response.body", "body": body})


def _replaying(messages: list[Message], receive: Receive) -> Receive:
    """A receive channel that gives the buffered messages first, then the real channel (disconnects)."""
    pending = list(messages)

    async def replay() -> Message:
        if pending:
            return pending.pop(0)
        return await receive()

    return replay
