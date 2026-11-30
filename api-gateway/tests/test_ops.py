from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient

from app.main import app


def test_health_is_always_ok() -> None:
    with TestClient(app) as client:
        assert client.get("/health").json() == {"status": "ok"}


def test_ready_ok_when_signing_keys_load(fake_auth) -> None:
    with patch("app.main.redis.ping", new=AsyncMock(return_value=True)), TestClient(app) as client:
        response = client.get("/ready")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "signing_keys": "loaded", "redis": "up"}


def test_ready_stays_ok_when_redis_is_down(fake_auth) -> None:
    """Rate limiting fails open (ADR 0007), so Redis alone never makes the gateway unready."""
    with (
        patch("app.main.redis.ping", new=AsyncMock(side_effect=ConnectionError("down"))),
        TestClient(app) as client,
    ):
        response = client.get("/ready")
    assert response.status_code == 200
    assert response.json()["redis"] == "down"


def test_ready_is_503_without_signing_keys(fake_auth) -> None:
    fake_auth.down = True
    with patch("app.main.redis.ping", new=AsyncMock(return_value=True)), TestClient(app) as client:
        response = client.get("/ready")
    assert response.status_code == 503
    assert response.json()["signing_keys"] == "unavailable"
