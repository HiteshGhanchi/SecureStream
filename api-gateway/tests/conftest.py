import os

os.environ.setdefault("REDIS_URL", "redis://localhost:6379/0")
os.environ.setdefault("AUTH_SERVICE_URL", "http://auth.test")
os.environ.setdefault("MEDIA_SERVICE_URL", "http://media.test")
os.environ.setdefault("AUTH_JWKS_URL", "http://auth.test/auth/.well-known/jwks.json")
os.environ.setdefault("CORS_ALLOWED_ORIGINS", '["https://app.test"]')

import httpx
import pytest

from app import security
from app.core.config import settings
from app.security import JWKSCache
from tests.tokens import KEY, jwk


class FakeAuth:
    """Serves the JWKS like auth does; can be switched off to simulate an outage."""

    def __init__(self) -> None:
        self.keys = [jwk(KEY, "key-1")]
        self.calls = 0
        self.down = False

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.calls += 1
        if self.down:
            raise httpx.ConnectError("auth is down")
        return httpx.Response(200, json={"keys": self.keys})


@pytest.fixture
def fake_auth(monkeypatch) -> FakeAuth:
    auth = FakeAuth()
    cache = JWKSCache(
        settings.auth_jwks_url,
        ttl_seconds=300,
        timeout_seconds=1,
        min_refresh_seconds=30,
        transport=httpx.MockTransport(auth.handler),
    )
    monkeypatch.setattr(security, "jwks_cache", cache)
    return auth
