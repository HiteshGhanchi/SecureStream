"""Access-token verification with real RS256 keys and a fake auth JWKS endpoint."""

import base64
import hashlib
import hmac
import json
import time
import uuid

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi import HTTPException

from app import security
from app.core.config import settings
from app.security import JWKSCache, verify_access_token

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def jwk(key, kid: str) -> dict:
    data = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    return {**data, "kid": kid, "use": "sig", "alg": "RS256"}


class FakeAuth:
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


def token(key=KEY, kid="key-1", alg="RS256", typ="at+jwt", **overrides) -> str:
    now = int(time.time())
    claims = {
        "iss": settings.jwt_issuer,
        "aud": ["api-gateway", "media-service"],
        "sub": "1",
        "cid": 2,
        "role": "creator",
        "plan": "free",
        "jti": str(uuid.uuid4()),
        "iat": now,
        "exp": now + 600,
    }
    claims.update(overrides)
    claims = {k: v for k, v in claims.items() if v is not None}
    headers = {"kid": kid, "typ": typ}
    return jwt.encode(claims, key, algorithm=alg, headers=headers)


async def rejected(raw: str, match: str = "Invalid access token") -> None:
    with pytest.raises(HTTPException, match=match) as info:
        await verify_access_token(raw)
    assert info.value.status_code == 401


async def test_valid_token_returns_identity(fake_auth) -> None:
    identity = await verify_access_token(token())
    assert identity == security.GatewayIdentity(user_id=1, company_id=2, role="creator", plan="free")


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({"iss": "someone-else"}, id="wrong-issuer"),
        pytest.param({"aud": "media-service"}, id="wrong-audience"),
        pytest.param({"aud": None}, id="missing-audience"),
        pytest.param({"cid": None}, id="missing-company"),
        pytest.param({"jti": None}, id="missing-jti"),
        pytest.param({"sub": None}, id="missing-subject"),
    ],
)
async def test_bad_claims_are_rejected(fake_auth, overrides) -> None:
    await rejected(token(**overrides))


async def test_expired_token_is_rejected(fake_auth) -> None:
    await rejected(token(exp=int(time.time()) - 120), match="expired")


async def test_non_numeric_ids_are_rejected(fake_auth) -> None:
    await rejected(token(sub="abc"), match="Invalid access claims")


async def test_wrong_signature_is_rejected(fake_auth) -> None:
    await rejected(token(key=OTHER_KEY))


async def test_token_without_access_type_is_rejected(fake_auth) -> None:
    await rejected(token(typ="JWT"), match="Wrong token type")


async def test_hs256_signed_with_the_public_key_is_rejected(fake_auth) -> None:
    """Algorithm confusion: an attacker 'signs' HS256 with the public key as the secret.

    PyJWT refuses PEM keys as HMAC secrets, so the token is built by hand.
    """
    public_pem = KEY.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )

    def b64(data: bytes) -> str:
        return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

    header = b64(json.dumps({"alg": "HS256", "kid": "key-1", "typ": "at+jwt"}).encode())
    body = b64(json.dumps({"iss": settings.jwt_issuer, "aud": "api-gateway", "sub": "1", "cid": 2}).encode())
    signature = b64(hmac.new(public_pem, f"{header}.{body}".encode(), hashlib.sha256).digest())
    await rejected(f"{header}.{body}.{signature}")


async def test_alg_none_is_rejected(fake_auth) -> None:
    unsigned = jwt.encode({"sub": "1", "cid": 2}, None, algorithm="none", headers={"kid": "key-1"})
    await rejected(unsigned)


async def test_garbage_is_rejected(fake_auth) -> None:
    await rejected("not-a-jwt")


async def test_unknown_kid_is_rejected(fake_auth) -> None:
    await rejected(token(key=OTHER_KEY, kid="unknown"))


async def test_keys_are_cached(fake_auth) -> None:
    await verify_access_token(token())
    await verify_access_token(token())
    assert fake_auth.calls == 1


async def test_rotated_key_is_fetched_once_on_unknown_kid(fake_auth, monkeypatch) -> None:
    await verify_access_token(token())
    fake_auth.keys = [jwk(OTHER_KEY, "key-2"), jwk(KEY, "key-1")]
    monkeypatch.setattr(security.jwks_cache, "_attempted_at", time.monotonic() - 60)

    identity = await verify_access_token(token(key=OTHER_KEY, kid="key-2"))

    assert identity.user_id == 1
    assert fake_auth.calls == 2


async def test_unknown_kids_do_not_hammer_auth(fake_auth) -> None:
    await verify_access_token(token())
    for _ in range(5):
        await rejected(token(key=OTHER_KEY, kid="junk"))
    assert fake_auth.calls == 1


async def test_auth_down_with_no_cached_keys_is_503(fake_auth) -> None:
    fake_auth.down = True
    with pytest.raises(HTTPException) as info:
        await verify_access_token(token())
    assert info.value.status_code == 503


async def test_auth_down_keeps_using_cached_keys(fake_auth, monkeypatch) -> None:
    await verify_access_token(token())
    fake_auth.down = True
    monkeypatch.setattr(security.jwks_cache, "_fetched_at", time.monotonic() - 3600)
    monkeypatch.setattr(security.jwks_cache, "_attempted_at", time.monotonic() - 3600)

    identity = await verify_access_token(token())

    assert identity.company_id == 2
    assert fake_auth.calls == 2


def legacy_token(**claims) -> str:
    payload = {"user_id": 1, "company_id": 2, "type": "access", "exp": int(time.time()) + 300, **claims}
    return jwt.encode(payload, "legacy-secret-for-tests-0123456789", algorithm="HS256")


async def test_legacy_hs256_rejected_by_default(fake_auth) -> None:
    await rejected(legacy_token())


async def test_legacy_hs256_accepted_behind_flag(fake_auth, monkeypatch) -> None:
    monkeypatch.setattr(settings, "accept_legacy_hs256", True)
    monkeypatch.setattr(settings, "jwt_secret", "legacy-secret-for-tests-0123456789")

    identity = await verify_access_token(legacy_token())

    assert (identity.user_id, identity.company_id) == (1, 2)
    await rejected(legacy_token(type="refresh"), match="Wrong token type")
    assert fake_auth.calls == 0


def test_legacy_flag_requires_secret() -> None:
    with pytest.raises(ValueError, match="JWT_SECRET"):
        settings.__class__(accept_legacy_hs256=True, jwt_secret=None)
