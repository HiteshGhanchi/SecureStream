"""Refresh-token rotation, reuse detection and logout against the migrated database, plus the
HTTP endpoints that use them (cookies, redirects)."""

from datetime import UTC, datetime, timedelta
from http.cookies import SimpleCookie
from unittest.mock import AsyncMock, patch
from urllib.parse import parse_qs, urlparse

import jwt
import pytest
from httpx import ASGITransport, AsyncClient
from prometheus_client import REGISTRY
from sqlalchemy import select

from app.core.config import settings
from app.core.db import get_db
from app.main import app
from app.models.db_models import Company, RefreshToken, User
from app.routers import auth_router
from app.services import auth_service, token_service
from app.services.token_service import RefreshTokenError

pytestmark = pytest.mark.integration


async def make_user(db, domain="sessions.com", email=None, is_active=True) -> User:
    result = await db.execute(select(Company).where(Company.domain == domain))
    company = result.scalar_one_or_none()
    if company is None:
        company = Company(
            domain=domain,
            oidc_issuer_url=f"https://issuer.{domain}",
            oidc_client_id="client",
            domain_verified_at=datetime.now(UTC),
        )
        db.add(company)
        await db.flush()
    user = User(company_id=company.id, email=email or f"user@{domain}", is_active=is_active)
    db.add(user)
    await db.flush()
    return user


async def stored(db, value: str) -> RefreshToken:
    result = await db.execute(
        select(RefreshToken)
        .where(RefreshToken.token_hash == token_service.hash_refresh_token(value))
        .execution_options(populate_existing=True)
    )
    return result.scalar_one()


async def assert_unusable(db, value: str, match: str) -> None:
    with pytest.raises(RefreshTokenError, match=match):
        await token_service.rotate_refresh_token(db, value)


# --- token service ---


async def test_new_session_stores_only_the_hash(db):
    user = await make_user(db)
    session = await token_service.start_session(db, user)

    row = await stored(db, session.refresh.value)
    assert row.token_hash != session.refresh.value
    assert row.user_id == user.id
    assert row.used_at is None and row.revoked_at is None
    idle = timedelta(days=settings.refresh_token_idle_days)
    absolute = timedelta(days=settings.refresh_token_absolute_days)
    assert abs(row.expires_at - (datetime.now(UTC) + idle)) < timedelta(minutes=1)
    assert abs(row.session_expires_at - (datetime.now(UTC) + absolute)) < timedelta(minutes=1)


async def test_rotation_replaces_the_token_in_the_same_family(db):
    user = await make_user(db)
    first = (await token_service.start_session(db, user)).refresh

    rotated = await token_service.rotate_refresh_token(db, first.value)

    assert rotated.user.id == user.id
    assert rotated.refresh.value != first.value
    old, new = await stored(db, first.value), await stored(db, rotated.refresh.value)
    assert old.used_at is not None
    assert new.family_id == old.family_id
    assert new.session_expires_at == old.session_expires_at
    # The new token works, once.
    await token_service.rotate_refresh_token(db, rotated.refresh.value)


async def test_reusing_a_rotated_token_revokes_the_whole_family(db):
    user = await make_user(db)
    stolen = (await token_service.start_session(db, user)).refresh.value
    legit = (await token_service.rotate_refresh_token(db, stolen)).refresh.value

    await assert_unusable(db, stolen, "reused")

    assert (await stored(db, legit)).revoked_at is not None
    await assert_unusable(db, legit, "revoked")


async def test_reuse_only_revokes_that_family(db):
    user = await make_user(db)
    laptop = (await token_service.start_session(db, user)).refresh.value
    phone = (await token_service.start_session(db, user)).refresh.value
    await token_service.rotate_refresh_token(db, laptop)

    await assert_unusable(db, laptop, "reused")

    await token_service.rotate_refresh_token(db, phone)


async def test_unknown_token_is_rejected(db):
    await assert_unusable(db, "not-a-real-token", "Invalid")


async def test_expired_token_is_rejected(db):
    user = await make_user(db)
    value = (await token_service.start_session(db, user)).refresh.value
    (await stored(db, value)).expires_at = datetime.now(UTC) - timedelta(seconds=1)
    await db.flush()

    await assert_unusable(db, value, "expired")


async def test_rotation_never_extends_past_the_session_limit(db):
    user = await make_user(db)
    value = (await token_service.start_session(db, user)).refresh.value
    session_end = datetime.now(UTC) + timedelta(hours=1)
    (await stored(db, value)).session_expires_at = session_end
    await db.flush()

    rotated = await token_service.rotate_refresh_token(db, value)

    assert rotated.refresh.expires_at == session_end
    assert (await stored(db, rotated.refresh.value)).expires_at == session_end


async def test_deactivated_user_cannot_refresh_and_session_is_revoked(db):
    user = await make_user(db)
    value = (await token_service.start_session(db, user)).refresh.value
    user.is_active = False
    await db.flush()

    await assert_unusable(db, value, "not active")
    assert (await stored(db, value)).revoked_at is not None


async def test_sessions_carry_the_plan_limits_and_follow_plan_changes(db):
    """`ent` comes from the company's plan, re-read at every refresh (ADR 0010)."""
    user = await make_user(db, domain="planned.com")
    session = await token_service.start_session(db, user)
    claims = jwt.decode(session.access.token, options={"verify_signature": False})
    assert claims["plan"] == "free"
    assert claims["ent"]["transcode_minutes"] == 60
    assert claims["ent"]["v"] == 1

    company = await db.get(Company, user.company_id)
    company.plan = "business"
    await db.flush()
    rotated = await token_service.rotate_refresh_token(db, session.refresh.value)
    claims = jwt.decode(rotated.access.token, options={"verify_signature": False})
    assert claims["plan"] == "business"
    assert claims["ent"]["active_links"] is None
    assert claims["ent"]["leak_tracing"] is True


async def test_a_missing_plan_row_still_issues_free_limits(db, monkeypatch):
    """Media refuses a token without `ent`, so auth never issues one (F12)."""
    user = await make_user(db, domain="noplan.com")
    company = await db.get(Company, user.company_id)
    company.plan = "business"
    await db.flush()
    real_get_plan = token_service.get_plan

    async def get_plan(session, plan_id):
        return None if plan_id == "business" else await real_get_plan(session, plan_id)

    monkeypatch.setattr(token_service, "get_plan", get_plan)
    session = await token_service.start_session(db, user)
    claims = jwt.decode(session.access.token, options={"verify_signature": False})
    assert claims["plan"] == "free"
    assert claims["ent"]["transcode_minutes"] == 60


async def test_new_users_are_active_by_default(db):
    user = await make_user(db, email="default@sessions.com")
    await db.refresh(user)
    assert user.is_active is True


async def test_logout_ends_only_that_session(db):
    user = await make_user(db)
    laptop = (await token_service.start_session(db, user)).refresh.value
    phone = (await token_service.start_session(db, user)).refresh.value

    await token_service.logout(db, laptop)

    await assert_unusable(db, laptop, "revoked")
    await token_service.rotate_refresh_token(db, phone)


async def test_logout_everywhere_ends_every_session_of_the_user_only(db):
    user = await make_user(db)
    other = await make_user(db, email="other@sessions.com")
    laptop = (await token_service.start_session(db, user)).refresh.value
    phone = (await token_service.start_session(db, user)).refresh.value
    colleague = (await token_service.start_session(db, other)).refresh.value

    await token_service.logout(db, laptop, everywhere=True)

    await assert_unusable(db, laptop, "revoked")
    await assert_unusable(db, phone, "revoked")
    await token_service.rotate_refresh_token(db, colleague)


async def test_logout_everywhere_with_a_used_token_only_ends_its_own_session(db):
    user = await make_user(db)
    old = (await token_service.start_session(db, user)).refresh.value
    current = (await token_service.rotate_refresh_token(db, old)).refresh.value
    phone = (await token_service.start_session(db, user)).refresh.value

    await token_service.logout(db, old, everywhere=True)

    await assert_unusable(db, current, "revoked")
    await token_service.rotate_refresh_token(db, phone)


async def test_logout_with_unknown_token_does_nothing(db):
    await token_service.logout(db, "unknown", everywhere=True)


# --- HTTP endpoints ---


@pytest.fixture
async def client(db):
    async def override_get_db():
        yield db

    app.dependency_overrides[get_db] = override_get_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


def set_cookies(response) -> dict[str, SimpleCookie]:
    cookies = {}
    for header in response.headers.get_list("set-cookie"):
        parsed: SimpleCookie = SimpleCookie()
        parsed.load(header)
        cookies.update({name: parsed for name in parsed})
    return cookies


def cookie_header(**values: str) -> dict[str, str]:
    return {"Cookie": "; ".join(f"{k}={v}" for k, v in values.items())}


def assert_refresh_cookie(cookies: dict[str, SimpleCookie]) -> str:
    morsel = cookies["refresh_token"]["refresh_token"]
    assert morsel["path"] == "/auth"
    assert morsel["httponly"]
    assert morsel["samesite"] == "strict"
    assert morsel["secure"] == settings.cookie_secure
    assert int(morsel["max-age"]) > 0
    return morsel.value


def assert_cleared(cookies: dict[str, SimpleCookie], name: str) -> None:
    morsel = cookies[name][name]
    assert morsel["path"] == "/auth"
    assert int(morsel["max-age"]) == 0


async def test_refresh_endpoint_returns_access_token_and_rotates_cookie(client, db):
    user = await make_user(db)
    value = (await token_service.start_session(db, user)).refresh.value

    response = await client.post("/auth/refresh", headers=cookie_header(refresh_token=value))

    assert response.status_code == 200
    body = response.json()
    assert body["token_type"] == "Bearer"
    assert body["expires_in"] == settings.access_token_expire_minutes * 60
    assert body["access_token"].count(".") == 2
    assert response.headers["cache-control"] == "no-store"
    new_value = assert_refresh_cookie(set_cookies(response))
    assert new_value != value


async def test_refresh_endpoint_without_cookie_is_401(client):
    response = await client.post("/auth/refresh")
    assert response.status_code == 401


async def test_refresh_endpoint_reuse_is_401_clears_cookie_and_revocation_is_saved(client, db):
    user = await make_user(db)
    stolen = (await token_service.start_session(db, user)).refresh.value
    first = await client.post("/auth/refresh", headers=cookie_header(refresh_token=stolen))
    legit = assert_refresh_cookie(set_cookies(first))

    response = await client.post("/auth/refresh", headers=cookie_header(refresh_token=stolen))

    assert response.status_code == 401
    assert_cleared(set_cookies(response), "refresh_token")
    assert (await stored(db, legit)).revoked_at is not None


async def test_logout_endpoint_revokes_and_clears_cookie(client, db):
    user = await make_user(db)
    value = (await token_service.start_session(db, user)).refresh.value

    response = await client.post("/auth/logout", headers=cookie_header(refresh_token=value))

    assert response.status_code == 204
    assert_cleared(set_cookies(response), "refresh_token")
    assert (await stored(db, value)).revoked_at is not None


async def test_logout_all_endpoint_revokes_every_session(client, db):
    user = await make_user(db)
    laptop = (await token_service.start_session(db, user)).refresh.value
    phone = (await token_service.start_session(db, user)).refresh.value

    response = await client.post("/auth/logout-all", headers=cookie_header(refresh_token=laptop))

    assert response.status_code == 204
    assert (await stored(db, phone)).revoked_at is not None


async def test_logout_without_cookie_is_still_204(client):
    response = await client.post("/auth/logout")
    assert response.status_code == 204


def login_cookie(company_id: int) -> tuple[str, str]:
    login = auth_service.LoginSecrets.generate(company_id)
    return login.state, auth_router.encode_login_cookie(login)


def error_code(response) -> str:
    location = response.headers["location"]
    assert location.startswith(settings.login_error_redirect_url)
    return parse_qs(urlparse(location).query)["error"][0]


async def test_callback_success_redirects_to_app_with_refresh_cookie(client, db):
    user = await make_user(db)
    state, cookie = login_cookie(user.company_id)

    before = logins_counted("success")
    with patch.object(auth_router, "handle_login_callback", new=AsyncMock(return_value=(user, None))):
        response = await client.get(
            "/auth/callback", params={"code": "c", "state": state}, headers=cookie_header(oauth_state=cookie)
        )

    assert response.status_code == 303
    assert logins_counted("success") == before + 1
    assert response.headers["location"] == settings.login_success_redirect_url
    assert "access_token" not in response.headers["location"]
    cookies = set_cookies(response)
    assert_cleared(cookies, "oauth_state")
    value = assert_refresh_cookie(cookies)
    assert (await stored(db, value)).user_id == user.id


async def test_callback_state_mismatch_redirects_with_error(client):
    _, cookie = login_cookie(1)
    response = await client.get(
        "/auth/callback", params={"code": "c", "state": "other:1"}, headers=cookie_header(oauth_state=cookie)
    )

    assert response.status_code == 303
    assert error_code(response) == "state_mismatch"
    assert_cleared(set_cookies(response), "oauth_state")


async def test_callback_without_login_cookie_redirects_with_error(client):
    response = await client.get("/auth/callback", params={"code": "c", "state": "s:1"})
    assert error_code(response) == "state_mismatch"


def logins_counted(outcome: str) -> float:
    labels = {"method": "sso", "outcome": outcome}
    return REGISTRY.get_sample_value("securestream_logins_total", labels) or 0.0


async def test_callback_idp_error_redirects_with_error(client):
    before = logins_counted("idp_error")
    response = await client.get("/auth/callback", params={"error": "access_denied", "state": "s:1"})
    assert error_code(response) == "idp_error"
    assert logins_counted("idp_error") == before + 1


@pytest.mark.parametrize(
    ("exc", "code"),
    [
        (auth_service.UserDeactivatedError("x"), "account_disabled"),
        (auth_service.IdTokenError("x"), "login_rejected"),
        (ValueError("x"), "login_failed"),
    ],
)
async def test_callback_failures_redirect_with_error_codes(client, exc, code):
    state, cookie = login_cookie(1)
    with patch.object(auth_router, "handle_login_callback", new=AsyncMock(side_effect=exc)):
        response = await client.get(
            "/auth/callback", params={"code": "c", "state": state}, headers=cookie_header(oauth_state=cookie)
        )

    assert error_code(response) == code
    assert "refresh_token" not in set_cookies(response)
