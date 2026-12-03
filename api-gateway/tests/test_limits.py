"""Request limits (F12): oversized or unsized requests are refused before they reach an upstream."""

import pytest

from app.core.config import settings
from tests.test_gateway import bearer, client, limiter, upstream  # noqa: F401  (fixtures)

# The gateway fixtures are imported from test_gateway, so pytest arguments shadow the imports.
# ruff: noqa: F811


async def test_oversized_headers_are_431(client, upstream) -> None:
    response = await client.get("/auth/billing/plans", headers={"X-Junk": "a" * settings.max_header_bytes})
    assert response.status_code == 431
    assert response.json()["request_id"]
    assert upstream.requests == []


async def test_long_urls_are_414(client, upstream) -> None:
    response = await client.get("/auth/billing/plans?q=" + "a" * settings.max_url_bytes)
    assert response.status_code == 414
    assert upstream.requests == []


async def test_large_bodies_are_413(client, upstream) -> None:
    body = b"{" + b" " * settings.max_body_bytes + b"}"
    response = await client.post(
        "/api/media/videos", content=body, headers={**bearer(), "Content-Type": "application/json"}
    )
    assert response.status_code == 413
    assert response.headers["connection"] == "close"
    assert upstream.requests == []


async def test_bodies_at_the_limit_pass(client, upstream) -> None:
    body = b"{" + b" " * (settings.max_body_bytes - 2) + b"}"
    response = await client.post(
        "/api/media/videos", content=body, headers={**bearer(), "Content-Type": "application/json"}
    )
    assert response.status_code == 200


@pytest.mark.parametrize(("size", "status"), [(200_000, 200), (300_000, 413)])
async def test_webhooks_have_their_own_limit(client, upstream, size, status) -> None:
    response = await client.post(
        "/auth/billing/webhooks/paddle", content=b"x" * size, headers={"Content-Type": "application/json"}
    )
    assert response.status_code == status


async def test_chunked_bodies_without_a_length_are_411(client, upstream) -> None:
    async def chunks():
        yield b'{"title": "x"}'

    response = await client.post("/api/media/videos", content=chunks(), headers=bearer())
    assert response.status_code == 411
    assert upstream.requests == []


async def test_compressed_bodies_are_415(client, upstream) -> None:
    response = await client.post(
        "/api/media/videos", content=b"\x1f\x8b", headers={**bearer(), "Content-Encoding": "gzip"}
    )
    assert response.status_code == 415
    assert upstream.requests == []


async def test_refusals_are_readable_by_the_app(client, upstream) -> None:
    response = await client.post(
        "/api/media/videos",
        content=b"x" * (settings.max_body_bytes + 1),
        headers={**bearer(), "Origin": "https://app.test"},
    )
    assert response.status_code == 413
    assert response.headers["access-control-allow-origin"] == "https://app.test"
    assert response.headers["x-content-type-options"] == "nosniff"


async def test_content_length_with_transfer_encoding_is_400(client, upstream) -> None:
    response = await client.post(
        "/auth/billing/webhooks/paddle",
        content=b"x" * 10,
        headers={"Content-Length": "10", "Transfer-Encoding": "chunked"},
    )
    assert response.status_code == 400
    assert upstream.requests == []


async def test_a_body_longer_than_its_content_length_is_400_not_500(client, upstream, monkeypatch) -> None:
    import h11

    from app import main

    async def overflowing(*args, **kwargs):
        raise h11.LocalProtocolError("Too much data for declared Content-Length")

    monkeypatch.setattr(main.app.state.http_client, "send", overflowing)
    response = await client.post("/api/media/videos", content=b"{}", headers=bearer())
    assert response.status_code == 400
