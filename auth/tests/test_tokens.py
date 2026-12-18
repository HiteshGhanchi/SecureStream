"""Access-token signing and the JWKS, with real keys and a real verifier (PyJWT)."""

import uuid
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import jwt as pyjwt
import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from httpx import ASGITransport, AsyncClient
from joserfc.jwk import RSAKey

from app.core import keys
from app.core.config import settings
from app.main import app
from app.models.db_models import Role
from app.services import token_service


@pytest.fixture(autouse=True)
def fresh_key_caches():
    keys.clear_key_caches()
    yield
    keys.clear_key_caches()


def write_private(path: Path, key) -> Path:
    path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    return path


def write_public(path: Path, key) -> Path:
    path.write_bytes(
        key.public_key().public_bytes(
            serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
        )
    )
    return path


def make_user(user_id=11, company_id=22):
    return SimpleNamespace(id=user_id, company_id=company_id, email="user@example.com", role=Role.creator)


def verify_with_jwks(token: str) -> dict:
    """Verify the way a service will: key from the JWKS by kid, algorithm, iss and aud pinned."""
    kid = pyjwt.get_unverified_header(token)["kid"]
    jwk = next(k for k in keys.get_jwks()["keys"] if k["kid"] == kid)
    return pyjwt.decode(
        token,
        pyjwt.PyJWK(jwk).key,
        algorithms=["RS256"],
        issuer=settings.jwt_issuer,
        audience="media-service",
        options={"require": ["iss", "aud", "sub", "exp", "iat", "jti"]},
    )


def test_kid_is_the_rfc7638_thumbprint():
    signing = keys.get_signing_key()
    pem = signing.private_key.public_key().public_bytes(
        serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
    )
    assert signing.kid == RSAKey.import_key(pem).thumbprint()


def test_jwks_publishes_only_public_parts_of_the_signing_key():
    jwks = keys.get_jwks()
    assert len(jwks["keys"]) == 1
    jwk = jwks["keys"][0]
    assert jwk["kid"] == keys.get_signing_key().kid
    assert jwk["alg"] == "RS256"
    assert jwk["use"] == "sig"
    assert set(jwk) == {"kty", "n", "e", "kid", "alg", "use"}


def test_jwks_keeps_previous_public_keys_during_rotation(tmp_path, monkeypatch):
    previous = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    path = write_public(tmp_path / "previous.pem", previous)
    current_pub = write_public(tmp_path / "current.pem", keys.get_signing_key().private_key)
    monkeypatch.setattr(settings, "jwt_previous_public_key_paths", [path, current_pub])
    keys.clear_key_caches()

    kids = [k["kid"] for k in keys.get_jwks()["keys"]]

    assert kids == [keys.get_signing_key().kid, keys.key_id(previous.public_key())]


def test_token_signed_by_previous_key_still_verifies_after_rotation(tmp_path, monkeypatch):
    old_token = token_service.create_access_token(make_user(), "free").token
    old_public = write_public(tmp_path / "old.pem", keys.get_signing_key().private_key)

    new_private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    new_key = write_private(tmp_path / "new.pem", new_private)
    monkeypatch.setattr(settings, "jwt_private_key_path", new_key)
    monkeypatch.setattr(settings, "jwt_previous_public_key_paths", [old_public])
    keys.clear_key_caches()

    assert verify_with_jwks(old_token)["sub"] == "11"
    new_token = token_service.create_access_token(make_user(), "free").token
    assert pyjwt.get_unverified_header(new_token)["kid"] != pyjwt.get_unverified_header(old_token)["kid"]
    assert verify_with_jwks(new_token)["sub"] == "11"


@pytest.mark.parametrize(
    "key",
    [
        pytest.param(rsa.generate_private_key(public_exponent=65537, key_size=1024), id="rsa-1024"),  # noqa: S505
        pytest.param(ec.generate_private_key(ec.SECP256R1()), id="ec"),
    ],
)
def test_unusable_signing_keys_are_refused(tmp_path, monkeypatch, key):
    monkeypatch.setattr(settings, "jwt_private_key_path", write_private(tmp_path / "bad.pem", key))
    with pytest.raises(keys.KeyConfigError):
        keys.get_signing_key()


def test_missing_signing_key_is_a_clear_error(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "jwt_private_key_path", tmp_path / "missing.pem")
    with pytest.raises(keys.KeyConfigError, match="Cannot read"):
        keys.get_signing_key()


def test_access_token_header_and_claims():
    now = datetime.now(UTC)
    access = token_service.create_access_token(make_user(user_id=11, company_id=22), "free", now=now)

    header = pyjwt.get_unverified_header(access.token)
    claims = verify_with_jwks(access.token)

    assert header == {"alg": "RS256", "kid": keys.get_signing_key().kid, "typ": "at+jwt"}
    assert claims["iss"] == settings.jwt_issuer
    assert claims["aud"] == settings.jwt_audience
    assert claims["sub"] == "11"
    assert claims["cid"] == 22
    assert claims["email"] == "user@example.com"
    assert claims["role"] == "creator"
    assert claims["plan"] == "free"
    uuid.UUID(claims["jti"])
    assert claims["iat"] == int(now.timestamp())
    assert claims["exp"] - claims["iat"] == settings.access_token_expire_minutes * 60 == access.expires_in


def test_access_token_carries_entitlements_when_given():
    ent = {
        "v": 1,
        "storage_bytes": None,
        "transcode_minutes": 60,
        "active_links": 10,
        "max_upload_bytes": 1024,
        "leak_tracing": False,
    }
    claims = verify_with_jwks(token_service.create_access_token(make_user(), "free", ent=ent).token)
    assert claims["ent"] == ent
    assert "ent" not in verify_with_jwks(token_service.create_access_token(make_user(), "free").token)


def test_access_tokens_have_unique_ids():
    first = verify_with_jwks(token_service.create_access_token(make_user(), "free").token)
    second = verify_with_jwks(token_service.create_access_token(make_user(), "free").token)
    assert first["jti"] != second["jti"]


def test_access_token_cannot_be_verified_with_hs256_and_the_public_key():
    """Algorithm confusion: an HS256 token 'signed' with the public key must never verify."""
    token = token_service.create_access_token(make_user(), "free").token
    jwk = keys.get_jwks()["keys"][0]
    with pytest.raises(pyjwt.InvalidTokenError):
        pyjwt.decode(token, pyjwt.PyJWK(jwk).key, algorithms=["HS256"], audience="media-service")


def test_refresh_token_hash_is_sha256_hex():
    hashed = token_service.hash_refresh_token("value")
    assert len(hashed) == 64
    assert hashed == token_service.hash_refresh_token("value")
    assert hashed != token_service.hash_refresh_token("other")


@pytest.mark.asyncio
async def test_jwks_endpoint():
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        response = await client.get("/auth/.well-known/jwks.json")

    assert response.status_code == 200
    assert response.json() == keys.get_jwks()
    assert "max-age" in response.headers["cache-control"]


def test_auth_itself_accepts_the_previous_key_during_rotation_and_refuses_unknown_keys(tmp_path, monkeypatch):
    old_token = token_service.create_access_token(make_user(), "free").token
    old_public = write_public(tmp_path / "old.pem", keys.get_signing_key().private_key)
    new_key = write_private(
        tmp_path / "new.pem", rsa.generate_private_key(public_exponent=65537, key_size=2048)
    )
    monkeypatch.setattr(settings, "jwt_private_key_path", new_key)
    monkeypatch.setattr(settings, "jwt_previous_public_key_paths", [old_public])
    keys.clear_key_caches()

    old_kid = pyjwt.get_unverified_header(old_token)["kid"]
    assert keys.get_verification_key(old_kid) is not None
    assert keys.get_verification_key(keys.get_signing_key().kid) is not None
    assert keys.get_verification_key("no-such-key") is None
    # The key the token names is the one that verifies it.
    pyjwt.decode(
        old_token,
        keys.get_verification_key(old_kid),
        algorithms=["RS256"],
        issuer=settings.jwt_issuer,
        audience="auth",
    )
