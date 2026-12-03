"""Security headers (F12): one set from the gateway on every response, whoever produced it."""

# The gateway fixtures are imported from test_gateway, so pytest arguments shadow the imports.
# ruff: noqa: F811

import httpx
import pytest

from app import main
from app.core.config import settings
from app.headers import FIXED_HEADERS
from app.rate_limit import Decision, Limit
from tests.test_gateway import bearer, client, limiter, upstream  # noqa: F401  (fixtures)

EXPECTED = {name.decode(): value.decode() for name, value in FIXED_HEADERS}


def assert_security_headers(response: httpx.Response) -> None:
    for name, value in EXPECTED.items():
        assert response.headers.get_list(name) == [value], name
    assert "strict-transport-security" not in response.headers


async def test_proxied_responses_carry_the_headers(client, upstream) -> None:
    assert_security_headers(await client.get("/api/media/videos", headers=bearer()))
    assert_security_headers(await client.get("/auth/billing/plans"))


async def test_gateway_errors_carry_the_headers(client, upstream, limiter) -> None:
    assert_security_headers(await client.get("/nowhere"))  # 404
    assert_security_headers(await client.get("/api/media/a/%2e%2e/b"))  # 400
    assert_security_headers(await client.get("/api/media/videos"))  # 401

    upstream.reply = lambda request: (_ for _ in ()).throw(httpx.ConnectError("refused"))
    response = await client.get("/api/media/videos", headers=bearer())
    assert response.status_code == 502
    assert_security_headers(response)

    limiter.decision = Decision(allowed=False, refused_by=Limit("company", "k", 1), retry_after=5)
    response = await client.get("/api/media/videos", headers=bearer())
    assert response.status_code == 429
    assert_security_headers(response)


async def test_unhandled_errors_carry_the_headers(client, upstream, monkeypatch) -> None:
    async def broken(*args, **kwargs):
        raise RuntimeError("kaput")

    monkeypatch.setattr(main, "forward_request", broken)
    response = await client.get("/api/media/videos", headers=bearer())
    assert response.status_code == 500
    assert_security_headers(response)


async def test_preflights_carry_the_headers(client, upstream) -> None:
    response = await client.options(
        "/api/media/videos",
        headers={"Origin": "https://app.test", "Access-Control-Request-Method": "POST"},
    )
    assert response.status_code == 200
    assert_security_headers(response)


async def test_upstream_copies_are_replaced_not_duplicated(client, upstream) -> None:
    upstream.reply = lambda request: httpx.Response(
        200,
        json={},
        headers={
            "content-security-policy": "default-src 'self'",
            "x-frame-options": "SAMEORIGIN",
            "strict-transport-security": "max-age=15552000; includeSubDomains",
            "cross-origin-opener-policy": "same-origin",
            "x-powered-by": "Express",
            "x-xss-protection": "0",
        },
    )
    response = await client.get("/api/media/videos", headers=bearer())
    assert_security_headers(response)
    for name in ("cross-origin-opener-policy", "x-powered-by", "x-xss-protection"):
        assert name not in response.headers


async def test_credentialed_responses_are_never_cached(client, upstream) -> None:
    upstream.reply = lambda request: httpx.Response(
        200, json={}, headers={"cache-control": "public, max-age=60"}
    )
    response = await client.get("/api/media/videos", headers=bearer())
    assert response.headers.get_list("cache-control") == ["no-store"]

    response = await client.post("/auth/refresh", headers={"Cookie": "refresh_token=x"})
    assert response.headers.get_list("cache-control") == ["no-store"]


async def test_public_cache_control_is_kept_and_a_default_added(client, upstream) -> None:
    upstream.reply = lambda request: httpx.Response(
        200, json={}, headers={"cache-control": "public, max-age=300"}
    )
    response = await client.get("/auth/.well-known/jwks.json")
    assert response.headers.get_list("cache-control") == ["public, max-age=300"]

    upstream.reply = lambda request: httpx.Response(200, json={})
    response = await client.get("/auth/billing/plans")
    assert response.headers.get_list("cache-control") == ["no-store"]


@pytest.mark.parametrize(
    ("include_subdomains", "expected"),
    [(True, "max-age=31536000; includeSubDomains"), (False, "max-age=31536000")],
)
async def test_hsts_is_sent_when_configured(
    client, upstream, monkeypatch, include_subdomains, expected
) -> None:
    monkeypatch.setattr(settings, "hsts_seconds", 31536000)
    monkeypatch.setattr(settings, "hsts_include_subdomains", include_subdomains)
    response = await client.get("/auth/billing/plans")
    assert response.headers.get_list("strict-transport-security") == [expected]
