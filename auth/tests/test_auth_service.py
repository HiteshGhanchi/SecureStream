import base64
import hashlib
import time
from datetime import UTC, datetime, timedelta
from unittest.mock import AsyncMock, MagicMock, patch
from urllib.parse import parse_qs, urlparse

import jwt as pyjwt
import pytest
from joserfc import jwt as joserfc_jwt
from joserfc.jwk import KeySet, OctKey, RSAKey

from app.core.config import settings
from app.models.db_models import RefreshToken
from app.schemas.auth_schemas import OIDCClaims
from app.services import auth_service
from tests.helpers import make_test_refresh_token


def make_company():
    company = MagicMock()
    company.oidc_issuer_url = "https://issuer.example.com"
    company.oidc_client_id = "client-id"
    company.oidc_client_secret = "client-secret"
    return company


def make_response(json_data):
    response = MagicMock()
    response.json.return_value = json_data
    return response


@pytest.mark.asyncio
async def test_handle_refresh_valid_token():
    fake_jti = "test-jti-123"
    fake_token = make_test_refresh_token(user_id=1, company_id=2, jti=fake_jti)

    fake_stored = RefreshToken(
        jti=fake_jti,
        user_id=1,
        revoked=False,
        expires_at=datetime.now(UTC) + timedelta(days=1),
    )

    mock_db = AsyncMock()

    with patch.object(auth_service, "get_refresh_token_by_jti", new=AsyncMock(return_value=fake_stored)):
        new_access_token = await auth_service.handle_refresh(mock_db, fake_token)

    assert new_access_token is not None


@pytest.mark.asyncio
async def test_handle_refresh_expired_token():
    fake_token = make_test_refresh_token(user_id=1, company_id=2, jti="test-jti-expired", expired=True)

    mock_db = AsyncMock()

    with pytest.raises(ValueError, match="expired"):
        await auth_service.handle_refresh(mock_db, fake_token)


@pytest.mark.asyncio
async def test_handle_refresh_revoked_token():
    fake_jti = "test-jti-revoked"
    fake_token = make_test_refresh_token(user_id=1, company_id=2, jti=fake_jti)

    fake_stored = RefreshToken(
        jti=fake_jti,
        user_id=1,
        revoked=True,
        expires_at=datetime.now(UTC) + timedelta(days=1),
    )

    mock_db = AsyncMock()

    with pytest.raises(ValueError, match="revoked"):
        with patch.object(auth_service, "get_refresh_token_by_jti", new=AsyncMock(return_value=fake_stored)):
            await auth_service.handle_refresh(mock_db, fake_token)


@pytest.mark.asyncio
async def test_handle_refresh_unknown_jti():
    fake_token = make_test_refresh_token(user_id=1, company_id=2, jti="test-jti-unknown")

    mock_db = AsyncMock()

    with pytest.raises(ValueError, match="revoked or unknown"):
        with patch.object(auth_service, "get_refresh_token_by_jti", new=AsyncMock(return_value=None)):
            await auth_service.handle_refresh(mock_db, fake_token)


def test_create_access_token_contains_expected_payload():
    token = auth_service.create_access_token(user_id=11, company_id=22)
    payload = pyjwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm])

    assert payload["user_id"] == 11
    assert payload["company_id"] == 22
    assert payload["type"] == "access"
    assert payload["exp"] > datetime.now(UTC).timestamp()


@pytest.mark.asyncio
async def test_create_refresh_token_persists_matching_record():
    mock_db = MagicMock()
    mock_db.flush = AsyncMock()
    token = await auth_service.create_refresh_token(mock_db, user_id=11, company_id=22)
    payload = pyjwt.decode(token, settings.jwt_secret, algorithms=[settings.jwt_algorithm])

    assert payload["type"] == "refresh"
    assert isinstance(payload["jti"], str)
    assert payload["jti"]
    assert 6.9 < (payload["exp"] - datetime.now(UTC).timestamp()) / 86400 < 7.1
    mock_db.add.assert_called_once()
    stored = mock_db.add.call_args.args[0]
    assert isinstance(stored, RefreshToken)
    assert stored.jti == payload["jti"]
    assert stored.user_id == 11
    mock_db.flush.assert_awaited_once_with()


@pytest.mark.asyncio
async def test_build_authorization_url_contains_query_parameters():
    company = make_company()
    client = MagicMock()
    client.get = AsyncMock(
        return_value=make_response(
            {
                "authorization_endpoint": "https://issuer.example.com/authorize",
            }
        )
    )
    login = auth_service.LoginSecrets(state="state-123", nonce="nonce-456", code_verifier="v" * 64)

    with patch("app.services.auth_service.httpx.AsyncClient") as async_client:
        async_client.return_value.__aenter__ = AsyncMock(return_value=client)
        async_client.return_value.__aexit__ = AsyncMock(return_value=None)
        url = await auth_service.build_authorization_url(company, "https://app.example.com/callback", login)

    query = parse_qs(urlparse(url).query)
    expected_challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(login.code_verifier.encode()).digest()).rstrip(b"=").decode()
    )
    assert url.startswith("https://issuer.example.com/authorize")
    assert query["redirect_uri"] == ["https://app.example.com/callback"]
    assert query["state"] == ["state-123"]
    assert query["nonce"] == ["nonce-456"]
    assert query["code_challenge_method"] == ["S256"]
    assert query["code_challenge"] == [expected_challenge]


def test_login_secrets_are_random_and_carry_company_id():
    first = auth_service.LoginSecrets.generate(7)
    second = auth_service.LoginSecrets.generate(7)
    assert first.state.endswith(":7")
    assert first.state != second.state
    assert first.nonce != second.nonce
    assert 43 <= len(first.code_verifier) <= 128


# --- ID token verification, with real keys (no mocking of joserfc) ---

ISSUER = "https://issuer.example.com"
CLIENT_ID = "client-id"
NONCE = "nonce-abc"
SIGNING_KEY = RSAKey.generate_key(2048, parameters={"kid": "key-1"}, private=True)
OTHER_KEY = RSAKey.generate_key(2048, parameters={"kid": "key-1"}, private=True)
JWKS = KeySet([SIGNING_KEY]).as_dict(private=False)


def make_id_token(key=SIGNING_KEY, alg="RS256", **overrides):
    now = int(time.time())
    claims = {
        "iss": ISSUER,
        "aud": CLIENT_ID,
        "sub": "subject-1",
        "email": "user@example.com",
        "email_verified": True,
        "nonce": NONCE,
        "iat": now,
        "exp": now + 300,
    }
    claims.update(overrides)
    claims = {k: v for k, v in claims.items() if v is not None}
    return joserfc_jwt.encode({"alg": alg, "kid": "key-1"}, claims, key)


def verify(token):
    return auth_service.verify_id_token(token, JWKS, ISSUER, CLIENT_ID, NONCE)


def test_verify_id_token_accepts_valid_token():
    claims = verify(make_id_token())
    assert claims == OIDCClaims(iss=ISSUER, sub="subject-1", email="user@example.com", email_verified=True)


def test_verify_id_token_accepts_audience_list_with_matching_azp():
    claims = verify(make_id_token(aud=[CLIENT_ID, "other"], azp=CLIENT_ID))
    assert claims.sub == "subject-1"


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({"iss": "https://evil.example.com"}, id="wrong-issuer"),
        pytest.param({"aud": "another-client"}, id="wrong-audience"),
        pytest.param({"aud": [CLIENT_ID, "other"], "azp": "other"}, id="wrong-azp"),
        pytest.param({"exp": int(time.time()) - 3600}, id="expired"),
        pytest.param({"exp": None}, id="missing-exp"),
        pytest.param({"nonce": "replayed-nonce"}, id="wrong-nonce"),
        pytest.param({"nonce": None}, id="missing-nonce"),
        pytest.param({"email_verified": False}, id="email-not-verified"),
        pytest.param({"email_verified": None}, id="email-verified-missing"),
        pytest.param({"email": None}, id="missing-email"),
    ],
)
def test_verify_id_token_rejects_bad_claims(overrides):
    with pytest.raises(auth_service.IdTokenError):
        verify(make_id_token(**overrides))


def test_verify_id_token_rejects_wrong_signature():
    with pytest.raises(auth_service.IdTokenError):
        verify(make_id_token(key=OTHER_KEY))


def test_verify_id_token_rejects_symmetric_algorithm():
    secret = OctKey.import_key("x" * 32, parameters={"kid": "key-1"})
    with pytest.raises(auth_service.IdTokenError):
        verify(make_id_token(key=secret, alg="HS256"))


def make_http_client(discovery, id_token):
    client = MagicMock()
    client.get = AsyncMock(side_effect=[make_response(discovery), make_response(JWKS)])
    client.post = AsyncMock(return_value=make_response({"id_token": id_token}))
    return client


DISCOVERY = {
    "issuer": ISSUER,
    "token_endpoint": f"{ISSUER}/token",
    "jwks_uri": f"{ISSUER}/jwks",
}


@pytest.mark.asyncio
async def test_exchange_code_for_claims_verifies_real_token_and_sends_pkce_verifier():
    company = make_company()
    client = make_http_client(DISCOVERY, make_id_token())

    with patch("app.services.auth_service.httpx.AsyncClient") as async_client:
        async_client.return_value.__aenter__ = AsyncMock(return_value=client)
        async_client.return_value.__aexit__ = AsyncMock(return_value=None)
        result = await auth_service.exchange_code_for_claims(
            company, "code-123", "https://app.example.com/callback", NONCE, "verifier-xyz"
        )

    assert result.sub == "subject-1"
    assert result.iss == ISSUER
    assert client.post.call_args.kwargs["data"]["code_verifier"] == "verifier-xyz"


@pytest.mark.asyncio
async def test_exchange_code_for_claims_rejects_discovery_issuer_mismatch():
    company = make_company()
    client = make_http_client({**DISCOVERY, "issuer": "https://evil.example.com"}, make_id_token())

    with patch("app.services.auth_service.httpx.AsyncClient") as async_client:
        async_client.return_value.__aenter__ = AsyncMock(return_value=client)
        async_client.return_value.__aexit__ = AsyncMock(return_value=None)
        with pytest.raises(auth_service.IdTokenError):
            await auth_service.exchange_code_for_claims(
                company, "code-123", "https://app.example.com/callback", NONCE, "verifier-xyz"
            )
    client.post.assert_not_called()


@pytest.mark.asyncio
async def test_exchange_code_for_claims_propagates_token_error():
    company = make_company()
    token_response = make_response({})
    token_response.raise_for_status.side_effect = RuntimeError("token request failed")
    client = MagicMock()
    client.get = AsyncMock(return_value=make_response(DISCOVERY))
    client.post = AsyncMock(return_value=token_response)

    with patch("app.services.auth_service.httpx.AsyncClient") as async_client:
        async_client.return_value.__aenter__ = AsyncMock(return_value=client)
        async_client.return_value.__aexit__ = AsyncMock(return_value=None)
        with pytest.raises(RuntimeError, match="token request failed"):
            await auth_service.exchange_code_for_claims(
                company, "code-123", "https://app.example.com/callback", NONCE, "verifier-xyz"
            )


@pytest.mark.asyncio
async def test_handle_login_callback_rejects_email_from_another_domain():
    company = make_company()
    company.id = 1
    company.domain = "companya.com"
    claims = OIDCClaims(iss=ISSUER, sub="s", email="mallory@companyb.com", email_verified=True)

    with (
        patch.object(auth_service, "get_company_by_id", new=AsyncMock(return_value=company)),
        patch.object(auth_service, "exchange_code_for_claims", new=AsyncMock(return_value=claims)),
        patch.object(auth_service, "get_or_create_oidc_user", new=AsyncMock()) as create_user,
    ):
        with pytest.raises(auth_service.IdTokenError, match="domain"):
            await auth_service.handle_login_callback(AsyncMock(), 1, "code", "uri", NONCE, "verifier")
    create_user.assert_not_called()
