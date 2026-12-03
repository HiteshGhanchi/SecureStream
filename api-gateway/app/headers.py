"""Security headers on every gateway response (F12).

The gateway owns browser-facing API headers, as it owns CORS: whatever an upstream sent for these is
dropped and one set is applied, to proxied responses, gateway errors, preflights and the
request-context 500 alike. API responses are JSON, never documents, so the policy forbids
everything (OWASP REST Security cheat sheet).
"""

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app.core.config import settings

FIXED_HEADERS: list[tuple[bytes, bytes]] = [
    (b"x-content-type-options", b"nosniff"),
    (
        b"content-security-policy",
        b"default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    ),
    (b"x-frame-options", b"DENY"),
    (b"referrer-policy", b"no-referrer"),
    # The app and the API are same-site (ADR 0009); other sites may not embed API responses.
    (b"cross-origin-resource-policy", b"same-site"),
]

# Replaced by the gateway's own values, or removed (HSTS when off, and legacy headers).
OWNED_HEADERS = {name for name, _ in FIXED_HEADERS} | {
    b"cross-origin-opener-policy",
    b"strict-transport-security",
    b"x-xss-protection",
    b"x-powered-by",
}

NO_STORE = b"no-store"


def hsts_value() -> bytes | None:
    """HSTS only when configured: browsers ignore it over http (RFC 6797 8.1); it belongs at the TLS edge."""
    if settings.hsts_seconds <= 0:
        return None
    value = f"max-age={settings.hsts_seconds}"
    if settings.hsts_include_subdomains:
        value += "; includeSubDomains"
    return value.encode()


class SecurityHeadersMiddleware:
    def __init__(self, app: ASGIApp) -> None:
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        # A response to a request with credentials is private to that user: never cache it.
        credentialed = any(name in (b"authorization", b"cookie") for name, _ in scope["headers"])
        hsts = hsts_value()

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                headers = [(k, v) for k, v in message.get("headers", []) if k.lower() not in OWNED_HEADERS]
                headers += FIXED_HEADERS
                if hsts is not None:
                    headers.append((b"strict-transport-security", hsts))
                has_cache_control = any(k.lower() == b"cache-control" for k, _ in headers)
                if credentialed:
                    headers = [(k, v) for k, v in headers if k.lower() != b"cache-control"]
                    headers.append((b"cache-control", NO_STORE))
                elif not has_cache_control:
                    headers.append((b"cache-control", NO_STORE))
                message = {**message, "headers": headers}
            await send(message)

        await self.app(scope, receive, send_with_headers)
