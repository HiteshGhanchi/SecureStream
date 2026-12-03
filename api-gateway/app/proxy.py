"""Forwarding requests to upstream services.

One shared httpx client (connection pool) for all requests, explicit timeouts, and bodies
streamed in both directions without decoding: the response bytes, Content-Encoding and
Content-Length reach the client exactly as the upstream sent them, and repeated headers such
as Set-Cookie are kept one by one.
"""

import logging
from collections.abc import AsyncIterator
from http.cookiejar import CookieJar, DefaultCookiePolicy

import h11
import httpx
from fastapi import Request
from fastapi.responses import JSONResponse
from starlette.background import BackgroundTask
from starlette.datastructures import Headers
from starlette.responses import Response, StreamingResponse

from app.core.config import settings
from app.metrics import UPSTREAM_ERRORS

logger = logging.getLogger(__name__)

HOP_BY_HOP_HEADERS = {
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "trailers",
    "transfer-encoding",
    "upgrade",
}

# Identity is only ever carried by the verified access token (ADR 0002). Headers that look like
# identity assertions are dropped, so no upstream can be tricked into trusting one.
IDENTITY_HEADER_PREFIXES = ("x-user-", "x-company-", "x-auth-", "x-tenant-")

# Set by the gateway itself; whatever the client sent is discarded.
GATEWAY_SET_REQUEST_HEADERS = {
    "host",
    "forwarded",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
    "x-request-id",
}

# The gateway answers with its own Date, sends no Server header, and owns CORS and the security
# headers (app/headers.py sets them on every response).
DROPPED_RESPONSE_HEADERS = {
    "date",
    "server",
    "content-security-policy",
    "x-frame-options",
    "x-content-type-options",
    "referrer-policy",
    "cross-origin-resource-policy",
    "cross-origin-opener-policy",
    "strict-transport-security",
    "x-xss-protection",
    "x-powered-by",
}


def _connection_listed(headers: Headers) -> set[str]:
    """Headers named in Connection are hop-by-hop too (RFC 9110 7.6.1)."""
    return {
        name.strip().lower() for value in headers.getlist("connection") for name in value.split(",") if name
    }


def upstream_request_headers(
    headers: Headers, request_id: str, client_ip: str, scheme: str
) -> list[tuple[str, str]]:
    dropped = HOP_BY_HOP_HEADERS | GATEWAY_SET_REQUEST_HEADERS | _connection_listed(headers)
    result = [
        (key, value)
        for key, value in headers.items()
        if key.lower() not in dropped and not key.lower().startswith(IDENTITY_HEADER_PREFIXES)
    ]
    result += [
        ("x-request-id", request_id),
        ("x-forwarded-for", client_ip),
        ("x-forwarded-proto", scheme),
    ]
    host = headers.get("host")
    if host:
        result.append(("x-forwarded-host", host))
    return result


def client_response_headers(headers: httpx.Headers) -> Headers:
    connection = {
        name.strip().lower() for value in headers.get_list("connection") for name in value.split(",") if name
    }
    dropped = HOP_BY_HOP_HEADERS | DROPPED_RESPONSE_HEADERS | connection
    raw = [
        (key.lower().encode("latin-1"), value.encode("latin-1"))
        for key, value in headers.multi_items()
        if key.lower() not in dropped and not key.lower().startswith("access-control-")
    ]
    return Headers(raw=raw)


def _no_cookie_jar() -> CookieJar:
    """A cookie jar that never stores anything. httpx clients keep cookies from responses and send
    them with later requests; on a client shared by every visitor that would hand one person's
    refresh cookie to everyone. Only the Cookie header each browser sends is forwarded.
    (A raw CookieJar, not httpx.Cookies: httpx copies a Cookies object into a new jar and drops
    the policy.)"""
    return CookieJar(policy=DefaultCookiePolicy(allowed_domains=[]))


def build_client(transport: httpx.AsyncBaseTransport | None = None) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=transport,
        cookies=_no_cookie_jar(),
        follow_redirects=False,
        timeout=httpx.Timeout(
            connect=settings.upstream_connect_timeout_seconds,
            read=settings.upstream_read_timeout_seconds,
            write=settings.upstream_write_timeout_seconds,
            pool=settings.upstream_pool_timeout_seconds,
        ),
        limits=httpx.Limits(
            max_connections=settings.upstream_max_connections,
            max_keepalive_connections=settings.upstream_max_keepalive_connections,
        ),
    )


def error_response(status_code: int, detail: str, request_id: str) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"detail": detail, "request_id": request_id})


async def _relay(upstream: httpx.Response, upstream_name: str) -> AsyncIterator[bytes]:
    try:
        async for chunk in upstream.aiter_raw():
            yield chunk
    except httpx.HTTPError as e:
        # Headers are already sent; all that can be done is to stop and log it. Never the URL: a
        # playback path carries a token (the access line has the redacted path and request id).
        fields = {"upstream": upstream_name, "error": repr(e)}
        logger.warning("Upstream body interrupted", extra={"fields": fields})
        raise


def _upstream_name(base: str) -> str:
    return "auth" if base == settings.auth_service_url else "media"


async def forward_request(
    client: httpx.AsyncClient,
    request: Request,
    upstream_base: str,
    request_id: str,
    client_ip: str,
) -> Response:
    # The raw path is forwarded as received, so percent-encoding reaches the upstream untouched.
    raw_path: bytes = request.scope.get("raw_path") or request.url.path.encode()
    query: bytes = request.scope.get("query_string", b"")
    url = httpx.URL(upstream_base).copy_with(raw_path=raw_path + (b"?" + query if query else b""))

    has_body = "content-length" in request.headers or "transfer-encoding" in request.headers
    upstream_request = client.build_request(
        request.method,
        url,
        headers=upstream_request_headers(request.headers, request_id, client_ip, request.url.scheme),
        content=request.stream() if has_body else None,
    )

    try:
        upstream = await client.send(upstream_request, stream=True)
    except httpx.PoolTimeout:
        UPSTREAM_ERRORS.labels(_upstream_name(upstream_base), "busy").inc()
        logger.warning("Upstream connection pool exhausted", extra={"fields": {"upstream": upstream_base}})
        return error_response(503, "Gateway is busy, try again", request_id)
    except httpx.TimeoutException:
        UPSTREAM_ERRORS.labels(_upstream_name(upstream_base), "timeout").inc()
        logger.warning("Upstream timed out", extra={"fields": {"upstream": upstream_base}})
        return error_response(504, "Upstream service timed out", request_id)
    except (h11.LocalProtocolError, httpx.LocalProtocolError):
        # The client's body did not match its own framing (more bytes than its Content-Length):
        # the client's fault, not the upstream's. httpcore raises h11's error unwrapped.
        logger.info("Request body does not match its framing", extra={"fields": {"upstream": upstream_base}})
        return error_response(400, "Request body does not match its Content-Length", request_id)
    except httpx.TransportError as e:
        UPSTREAM_ERRORS.labels(_upstream_name(upstream_base), "unavailable").inc()
        logger.warning(
            "Upstream unreachable", extra={"fields": {"upstream": upstream_base, "error": type(e).__name__}}
        )
        return error_response(502, "Upstream service unavailable", request_id)

    return StreamingResponse(
        _relay(upstream, _upstream_name(upstream_base)),
        status_code=upstream.status_code,
        headers=client_response_headers(upstream.headers),
        background=BackgroundTask(upstream.aclose),
    )
