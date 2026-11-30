import httpx
from starlette.datastructures import Headers

from app.proxy import client_response_headers, upstream_request_headers


def forward(headers: dict[str, str] | list[tuple[str, str]]) -> dict[str, list[str]]:
    raw = headers.items() if isinstance(headers, dict) else headers
    result: dict[str, list[str]] = {}
    built = upstream_request_headers(
        Headers(raw=[(k.lower().encode(), v.encode()) for k, v in raw]), "req-1", "203.0.113.5", "https"
    )
    for key, value in built:
        result.setdefault(key.lower(), []).append(value)
    return result


def test_user_token_is_forwarded() -> None:
    assert forward({"Authorization": "Bearer abc"})["authorization"] == ["Bearer abc"]


def test_spoofed_identity_headers_are_dropped() -> None:
    headers = forward(
        {
            "X-User-Id": "1",
            "X-Company-Id": "2",
            "X-User-Role": "owner",
            "X-Auth-Request-User": "admin",
            "X-Tenant-Id": "3",
            "Accept": "application/json",
        }
    )
    assert not any(key.startswith(("x-user-", "x-company-", "x-auth-", "x-tenant-")) for key in headers)
    assert headers["accept"] == ["application/json"]


def test_client_forwarding_headers_are_replaced_by_the_gateway() -> None:
    headers = forward(
        {
            "Host": "api.example.com",
            "X-Forwarded-For": "6.6.6.6",
            "X-Forwarded-Proto": "http",
            "X-Real-IP": "6.6.6.6",
            "Forwarded": "for=6.6.6.6",
            "X-Request-Id": "client-chosen",
        }
    )
    assert headers["x-forwarded-for"] == ["203.0.113.5"]
    assert headers["x-forwarded-proto"] == ["https"]
    assert headers["x-forwarded-host"] == ["api.example.com"]
    assert headers["x-request-id"] == ["req-1"]
    assert "x-real-ip" not in headers and "forwarded" not in headers and "host" not in headers


def test_hop_by_hop_and_connection_listed_headers_are_dropped() -> None:
    headers = forward(
        {"Connection": "keep-alive, X-Secret-Hop", "X-Secret-Hop": "1", "TE": "trailers", "Cookie": "a=1"}
    )
    assert "connection" not in headers and "x-secret-hop" not in headers and "te" not in headers
    assert headers["cookie"] == ["a=1"]


def test_response_keeps_every_set_cookie_and_encoding() -> None:
    upstream = httpx.Headers(
        [
            ("set-cookie", "a=1; Path=/auth"),
            ("set-cookie", "b=2; Path=/auth"),
            ("content-encoding", "gzip"),
            ("content-length", "20"),
            ("date", "Mon, 01 Jan 2024 00:00:00 GMT"),
            ("server", "uvicorn"),
            ("access-control-allow-origin", "*"),
            ("transfer-encoding", "chunked"),
        ]
    )
    headers = client_response_headers(upstream)
    assert headers.getlist("set-cookie") == ["a=1; Path=/auth", "b=2; Path=/auth"]
    assert headers["content-encoding"] == "gzip"
    assert headers["content-length"] == "20"
    for dropped in ("date", "server", "access-control-allow-origin", "transfer-encoding"):
        assert dropped not in headers
