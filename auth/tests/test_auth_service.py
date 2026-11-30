import base64
import hashlib
import time
from unittest.mock import AsyncMock, MagicMock, patch
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from joserfc import jwt as joserfc_jwt
from joserfc.jwk import KeySet, OctKey, RSAKey

from app.core.secrets_box import get_box, oidc_secret_context
from app.schemas.auth_schemas import OIDCClaims
from app.services import auth_service, oidc_provider


def make_company():
    company = MagicMock()
    company.id = 1
    company.oidc_issuer_url = "https://issuer.example.com"
    company.oidc_client_id = "client-id"
    company.oidc_client_secret_enc = get_box().encrypt("client-secret", oidc_secret_context(1))
    company.sso_enabled = True
    company.domain_verified = True
    return company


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


@pytest.mark.asyncio
async def test_handle_login_callback_rejects_deactivated_user():
    company = make_company()
    company.id = 1
    company.domain = "companya.com"
    claims = OIDCClaims(iss=ISSUER, sub="s", email="gone@companya.com", email_verified=True)
    user = MagicMock(is_active=False)

    with (
        patch.object(auth_service, "get_company_by_id", new=AsyncMock(return_value=company)),
        patch.object(auth_service, "exchange_code_for_claims", new=AsyncMock(return_value=claims)),
        patch.object(auth_service, "get_or_create_oidc_user", new=AsyncMock(return_value=user)),
    ):
        with pytest.raises(auth_service.UserDeactivatedError):
            await auth_service.handle_login_callback(AsyncMock(), 1, "code", "uri", NONCE, "verifier")


# --- Full login exchange against a fake IdP served through httpx.MockTransport ---

DISCOVERY = {
    "issuer": ISSUER,
    "authorization_endpoint": f"{ISSUER}/authorize",
    "token_endpoint": f"{ISSUER}/token",
    "jwks_uri": f"{ISSUER}/jwks",
}


class FakeIdP:
    def __init__(self, id_token=None, jwks=JWKS):
        self.id_token = id_token
        self.jwks = jwks
        self.calls: list[str] = []
        self.token_form: dict[str, list[str]] = {}

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(request.url.path)
        if request.url.path == "/.well-known/openid-configuration":
            return httpx.Response(200, json=DISCOVERY)
        if request.url.path == "/jwks":
            return httpx.Response(200, json=self.jwks)
        if request.url.path == "/token":
            self.token_form = parse_qs(request.content.decode())
            return httpx.Response(200, json={"id_token": self.id_token})
        return httpx.Response(404)


@pytest.fixture
def fake_idp(monkeypatch):
    idp = FakeIdP(id_token=make_id_token())
    monkeypatch.setattr(
        oidc_provider, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(idp.handler))
    )
    return idp


@pytest.mark.asyncio
async def test_build_authorization_url_contains_query_parameters(fake_idp):
    login = auth_service.LoginSecrets(state="state-123", nonce="nonce-456", code_verifier="v" * 64)

    url = await auth_service.build_authorization_url(
        make_company(), "https://app.example.com/callback", login
    )

    query = parse_qs(urlparse(url).query)
    expected_challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(login.code_verifier.encode()).digest()).rstrip(b"=").decode()
    )
    assert url.startswith(f"{ISSUER}/authorize")
    assert query["redirect_uri"] == ["https://app.example.com/callback"]
    assert query["state"] == ["state-123"]
    assert query["nonce"] == ["nonce-456"]
    assert query["code_challenge_method"] == ["S256"]
    assert query["code_challenge"] == [expected_challenge]


async def exchange(company=None):
    return await auth_service.exchange_code_for_claims(
        company or make_company(), "code-123", "https://app.example.com/callback", NONCE, "verifier-xyz"
    )


@pytest.mark.asyncio
async def test_exchange_code_for_claims_verifies_real_token_and_sends_pkce_verifier(fake_idp):
    result = await exchange()

    assert result.sub == "subject-1"
    assert result.iss == ISSUER
    assert fake_idp.token_form["code_verifier"] == ["verifier-xyz"]


@pytest.mark.asyncio
async def test_discovery_and_jwks_are_cached_between_logins(fake_idp):
    await exchange()
    fake_idp.id_token = make_id_token()
    await exchange()

    assert fake_idp.calls.count("/.well-known/openid-configuration") == 1
    assert fake_idp.calls.count("/jwks") == 1
    assert fake_idp.calls.count("/token") == 2


@pytest.mark.asyncio
async def test_unknown_kid_refetches_jwks_once(fake_idp):
    await exchange()  # caches the old key set

    rotated = RSAKey.generate_key(2048, parameters={"kid": "key-2"}, private=True)
    fake_idp.jwks = KeySet([rotated]).as_dict(private=False)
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
    fake_idp.id_token = joserfc_jwt.encode({"alg": "RS256", "kid": "key-2"}, claims, rotated)

    result = await exchange()

    assert result.sub == "subject-1"
    assert fake_idp.calls.count("/jwks") == 2
