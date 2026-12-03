"""Self-serve onboarding, magic links, domain verification, IdP connection, roles and user admin,
through the HTTP API against the migrated database. Emails go to a recording mailer."""

import re
from datetime import UTC, datetime, timedelta
from urllib.parse import parse_qs, urlparse

import httpx
import jwt as pyjwt
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.core.config import settings
from app.core.db import get_db
from app.core.secrets_box import get_box, oidc_secret_context
from app.main import app
from app.models.db_models import Company, MagicLinkToken, RefreshToken, Role, User
from app.services import dns_verification, oidc_provider
from app.services.mailer import Mail, set_mailer
from app.services.token_service import create_access_token, start_session

pytestmark = pytest.mark.integration


class RecordingMailer:
    def __init__(self) -> None:
        self.sent: list[Mail] = []

    async def send(self, mail: Mail) -> None:
        self.sent.append(mail)

    def to(self, address: str) -> list[Mail]:
        return [m for m in self.sent if m.to == address.lower()]

    def link_token(self, address: str) -> str:
        text = self.to(address)[-1].text
        match = re.search(r"/auth/magic\?token=([\w-]+)", text)
        assert match, text
        return match.group(1)


@pytest.fixture
def mailer():
    recording = RecordingMailer()
    set_mailer(recording)
    yield recording
    set_mailer(None)


@pytest.fixture(autouse=True)
def simulated_dns(monkeypatch):
    monkeypatch.setattr(settings, "dns_verification_mode", "simulated")
    dns_verification.clear_simulated_records()
    yield
    dns_verification.clear_simulated_records()


@pytest.fixture
async def client(db):
    async def override_get_db():
        yield db

    app.dependency_overrides[get_db] = override_get_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


ISSUER = "https://idp.acme.com"


@pytest.fixture
def fake_idp(monkeypatch):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/.well-known/openid-configuration":
            return httpx.Response(
                200,
                json={
                    "issuer": ISSUER,
                    "authorization_endpoint": f"{ISSUER}/authorize",
                    "token_endpoint": f"{ISSUER}/token",
                    "jwks_uri": f"{ISSUER}/jwks",
                },
            )
        return httpx.Response(404)

    monkeypatch.setattr(
        oidc_provider, "_client", lambda: httpx.AsyncClient(transport=httpx.MockTransport(handler))
    )


async def bearer(db, user: User) -> dict[str, str]:
    company = await db.get(Company, user.company_id)
    return {"Authorization": f"Bearer {create_access_token(user, company.plan).token}"}


async def signup(client, mailer, email="owner@acme.com", name="Acme") -> dict:
    assert (await client.post("/auth/signup", json={"email": email, "company_name": name})).status_code == 202
    response = await client.post("/auth/magic-link/consume", json={"token": mailer.link_token(email)})
    assert response.status_code == 200, response.text
    return response.json()


async def make_company(db, domain="acme.com", verified=True, sso=False) -> Company:
    company = Company(name=domain, domain=domain, domain_verified_at=datetime.now(UTC) if verified else None)
    db.add(company)
    await db.flush()
    if sso:
        company.oidc_issuer_url = ISSUER
        company.oidc_client_id = "client"
        company.oidc_client_secret_enc = get_box().encrypt("s3cret", oidc_secret_context(company.id))
        await db.flush()
    return company


async def add_user(db, company: Company, email: str, role: Role = Role.creator) -> User:
    user = User(company_id=company.id, email=email, role=role)
    db.add(user)
    await db.flush()
    return user


# --- signup and magic links ---


async def test_signup_creates_the_company_and_signs_the_owner_in(client, db, mailer):
    body = await signup(client, mailer, "Owner@Acme.com", "Acme Inc")

    claims = pyjwt.decode(body["access_token"], options={"verify_signature": False})
    assert claims["role"] == "owner" and claims["plan"] == "free"
    company = await db.scalar(select(Company).where(Company.domain == "acme.com"))
    assert company.name == "Acme Inc" and not company.domain_verified and not company.sso_enabled
    owner = await db.scalar(select(User).where(User.company_id == company.id))
    assert owner.email == "owner@acme.com" and owner.role == Role.owner and owner.last_login_at is not None


async def test_signup_answers_the_same_for_a_registered_domain_and_says_so_by_email(client, db, mailer):
    await make_company(db, "taken.com")
    response = await client.post("/auth/signup", json={"email": "x@taken.com", "company_name": "Again"})
    assert response.status_code == 202 and response.json() == {"status": "check_email"}
    assert "already registered" in mailer.to("x@taken.com")[0].text
    assert await db.scalar(select(MagicLinkToken).where(MagicLinkToken.email == "x@taken.com")) is None


async def test_magic_links_work_once_and_expire(client, db, mailer):
    await client.post("/auth/signup", json={"email": "o@once.com", "company_name": "Once"})
    token = mailer.link_token("o@once.com")
    assert (await client.post("/auth/magic-link/consume", json={"token": token})).status_code == 200
    second = await client.post("/auth/magic-link/consume", json={"token": token})
    assert second.status_code == 400 and second.json()["detail"]["code"] == "invalid"

    await client.post("/auth/login-init", json={"email": "o@once.com"})
    token = mailer.link_token("o@once.com")
    row = await db.scalar(select(MagicLinkToken).order_by(MagicLinkToken.id.desc()))
    row.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    await db.flush()
    assert (await client.post("/auth/magic-link/consume", json={"token": token})).status_code == 400
    assert (await client.post("/auth/magic-link/consume", json={"token": "x" * 43})).status_code == 400


async def test_magic_links_are_rate_limited_per_address(client, db, mailer):
    for _ in range(settings.magic_links_per_hour + 2):
        await client.post("/auth/signup", json={"email": "spam@flood.com", "company_name": "F"})
    assert len(mailer.to("spam@flood.com")) == settings.magic_links_per_hour


# --- login-init: no enumeration ---


async def test_unknown_domain_gets_the_same_answer_as_a_real_one(client, db, mailer):
    company = await make_company(db, "real.com")
    await add_user(db, company, "member@real.com")
    unknown = await client.post("/auth/login-init", json={"email": "who@nowhere.com"})
    known = await client.post("/auth/login-init", json={"email": "member@real.com"})
    assert unknown.status_code == known.status_code == 200
    assert unknown.json() == known.json() == {"method": "email", "redirect_url": None}
    assert "cannot sign in by email" in mailer.to("who@nowhere.com")[0].text
    assert "/auth/magic?token=" in mailer.to("member@real.com")[0].text


async def test_sso_domains_get_their_idp(client, db, mailer, fake_idp):
    await make_company(db, "sso.com", sso=True)
    response = await client.post("/auth/login-init", json={"email": "a@sso.com"})
    assert response.json()["method"] == "sso"
    assert response.json()["redirect_url"].startswith(f"{ISSUER}/authorize")
    assert mailer.sent == []


async def test_members_of_a_verified_domain_join_with_the_default_role(client, db, mailer):
    company = await make_company(db, "join.com")
    company.default_role = Role.viewer
    await db.flush()
    await client.post("/auth/login-init", json={"email": "new@join.com"})
    body = (
        await client.post("/auth/magic-link/consume", json={"token": mailer.link_token("new@join.com")})
    ).json()
    assert pyjwt.decode(body["access_token"], options={"verify_signature": False})["role"] == "viewer"


async def test_on_an_unverified_domain_only_existing_members_sign_in(client, db, mailer):
    await signup(client, mailer, "boss@pending.com")
    await client.post("/auth/login-init", json={"email": "boss@pending.com"})
    assert "/auth/magic?token=" in mailer.to("boss@pending.com")[-1].text
    await client.post("/auth/login-init", json={"email": "stranger@pending.com"})
    assert "cannot sign in by email" in mailer.to("stranger@pending.com")[0].text


async def test_deactivated_users_get_no_link(client, db, mailer):
    company = await make_company(db, "off.com")
    user = await add_user(db, company, "gone@off.com")
    user.is_active = False
    await db.flush()
    await client.post("/auth/login-init", json={"email": "gone@off.com"})
    assert "cannot sign in by email" in mailer.to("gone@off.com")[0].text


# --- domain verification ---


async def test_domain_verification_with_a_txt_record(client, db, mailer):
    await signup(client, mailer, "boss@verify.com")
    owner = await db.scalar(select(User).where(User.email == "boss@verify.com"))
    headers = await bearer(db, owner)

    company = (await client.get("/auth/company", headers=headers)).json()
    record = company["domain_verification"]
    assert record["type"] == "TXT" and record["name"] == "_securestream-challenge.verify.com"
    assert record["value"].startswith("securestream-verification=")

    early = await client.post("/auth/company/domain/verify", headers=headers)
    assert early.status_code == 409 and early.json()["detail"]["code"] == "record_not_found"

    await client.put("/auth/company/domain/simulated-txt", headers=headers, json={"value": record["value"]})
    verified = await client.post("/auth/company/domain/verify", headers=headers)
    assert verified.status_code == 200 and verified.json()["domain_verified"] is True
    assert "domain_verification" not in verified.json()


async def test_a_domain_can_be_verified_by_one_company_only(client, db, mailer):
    await make_company(db, "owned.com")
    squatter = await make_company(db, "owned.com", verified=False)
    squatter.domain_verification_token = "tok"
    boss = await add_user(db, squatter, "boss@owned.com", Role.owner)
    dns_verification.set_simulated_record("owned.com", "securestream-verification=tok")
    response = await client.post("/auth/company/domain/verify", headers=await bearer(db, boss))
    assert response.status_code == 409 and response.json()["detail"]["code"] == "domain_taken"


async def test_simulated_txt_is_dev_only_and_owner_only(client, db, mailer, monkeypatch):
    company = await make_company(db, "dev.com", verified=False)
    admin = await add_user(db, company, "a@dev.com", Role.admin)
    owner = await add_user(db, company, "o@dev.com", Role.owner)
    body = {"value": "x"}
    assert (
        await client.put("/auth/company/domain/simulated-txt", headers=await bearer(db, admin), json=body)
    ).status_code == 403
    monkeypatch.setattr(settings, "dns_verification_mode", "dns")
    assert (
        await client.put("/auth/company/domain/simulated-txt", headers=await bearer(db, owner), json=body)
    ).status_code == 404


# --- connecting the IdP ---


async def test_connecting_an_idp_stores_the_secret_encrypted_and_switches_login_to_sso(
    client, db, mailer, fake_idp
):
    company = await make_company(db, "acme.com")
    owner = await add_user(db, company, "o@acme.com", Role.owner)
    member = await add_user(db, company, "m@acme.com")
    await client.post("/auth/login-init", json={"email": "m@acme.com"})
    pending_link = mailer.link_token("m@acme.com")

    response = await client.put(
        "/auth/company/sso",
        headers=await bearer(db, owner),
        json={"issuer_url": f"{ISSUER}/", "client_id": "acme-app", "client_secret": "super-secret-value"},
    )
    assert response.status_code == 200
    assert response.json()["sso"] == {
        "enabled": True,
        "issuer_url": ISSUER,
        "client_id": "acme-app",
        "redirect_uri": f"{settings.oidc_redirect_base_url}/auth/callback",
    }
    assert "super-secret-value" not in response.text
    await db.refresh(company)
    assert "super-secret-value" not in company.oidc_client_secret_enc
    assert (
        get_box().decrypt(company.oidc_client_secret_enc, oidc_secret_context(company.id))
        == "super-secret-value"
    )

    # From now on members sign in with SSO: a link sent earlier no longer works.
    blocked = await client.post("/auth/magic-link/consume", json={"token": pending_link})
    assert blocked.json()["detail"]["code"] == "sso_required"
    assert (await client.post("/auth/login-init", json={"email": member.email})).json()["method"] == "sso"


async def test_idp_connection_needs_a_verified_domain_and_a_working_issuer(client, db, mailer, fake_idp):
    unverified = await make_company(db, "early.com", verified=False)
    boss = await add_user(db, unverified, "b@early.com", Role.owner)
    body = {"issuer_url": ISSUER, "client_id": "c", "client_secret": "s"}
    response = await client.put("/auth/company/sso", headers=await bearer(db, boss), json=body)
    assert response.json()["detail"]["code"] == "domain_not_verified"

    company = await make_company(db, "wrong.com")
    admin = await add_user(db, company, "a@wrong.com", Role.admin)
    wrong = await client.put(
        "/auth/company/sso",
        headers=await bearer(db, admin),
        json={**body, "issuer_url": "https://other.com"},
    )
    assert wrong.status_code == 502

    internal = await client.put(
        "/auth/company/sso",
        headers=await bearer(db, admin),
        json={**body, "issuer_url": "https://169.254.169.254/latest/meta-data"},
    )
    assert internal.status_code == 400
    assert internal.json()["detail"]["code"] == "idp_not_allowed"


# --- users and roles ---


async def test_invited_users_get_their_role_when_they_first_sign_in(client, db, mailer):
    company = await make_company(db, "team.com")
    owner = await add_user(db, company, "o@team.com", Role.owner)
    response = await client.post(
        "/auth/company/users",
        headers=await bearer(db, owner),
        json={"email": "New@team.com", "role": "admin"},
    )
    assert response.status_code == 201
    assert response.json()["user"] | {"created_at": None} == {
        "id": response.json()["user"]["id"],
        "email": "new@team.com",
        "role": "admin",
        "is_active": True,
        "sso_linked": False,
        "invited_by": owner.id,
        "last_login_at": None,
        "created_at": None,
    }
    assert "invited you" in mailer.to("new@team.com")[0].text

    await client.post("/auth/login-init", json={"email": "new@team.com"})
    body = (
        await client.post("/auth/magic-link/consume", json={"token": mailer.link_token("new@team.com")})
    ).json()
    assert pyjwt.decode(body["access_token"], options={"verify_signature": False})["role"] == "admin"


async def test_invitation_rules(client, db, mailer):
    company = await make_company(db, "rules.com")
    admin = await add_user(db, company, "a@rules.com", Role.admin)
    headers = await bearer(db, admin)

    async def invite(email: str, role: str = "creator"):
        return await client.post("/auth/company/users", headers=headers, json={"email": email, "role": role})

    assert (await invite("x@elsewhere.com")).json()["detail"]["code"] == "wrong_domain"
    assert (await invite("x@rules.com", "admin")).status_code == 403
    assert (await invite("x@rules.com", "owner")).status_code == 403
    assert (await invite("x@rules.com")).status_code == 201
    assert (await invite("x@rules.com")).json()["detail"]["code"] == "already_member"


async def test_role_changes_follow_the_rules(client, db, mailer):
    company = await make_company(db, "roles.com")
    owner = await add_user(db, company, "o@roles.com", Role.owner)
    admin = await add_user(db, company, "a@roles.com", Role.admin)
    creator = await add_user(db, company, "c@roles.com")
    other_admin = await add_user(db, company, "a2@roles.com", Role.admin)

    async def patch(actor: User, target: User, body: dict):
        return await client.patch(
            f"/auth/company/users/{target.id}", headers=await bearer(db, actor), json=body
        )

    assert (await patch(admin, creator, {"role": "viewer"})).status_code == 200
    assert (await patch(admin, creator, {"role": "admin"})).status_code == 403
    assert (await patch(admin, other_admin, {"role": "viewer"})).status_code == 403
    assert (await patch(admin, owner, {"is_active": False})).status_code == 403
    assert (await patch(admin, admin, {"role": "owner"})).json()["detail"]["code"] == "self_change"
    assert (await patch(owner, owner, {"role": "admin"})).json()["detail"]["code"] == "self_change"
    assert (await patch(owner, admin, {"role": "owner"})).status_code == 200
    assert (await patch(creator, admin, {"role": "viewer"})).status_code == 403  # viewers manage nothing


async def test_a_company_keeps_at_least_one_owner(client, db, mailer):
    company = await make_company(db, "owners.com")
    first = await add_user(db, company, "o1@owners.com", Role.owner)
    second = await add_user(db, company, "o2@owners.com", Role.owner)
    response = await client.patch(
        f"/auth/company/users/{second.id}", headers=await bearer(db, first), json={"role": "admin"}
    )
    assert response.status_code == 200
    # first is now the only owner and cannot demote themselves; second (an admin) cannot either.
    blocked = await client.patch(
        f"/auth/company/users/{first.id}", headers=await bearer(db, second), json={"is_active": False}
    )
    assert blocked.status_code == 403


async def test_deactivation_signs_the_user_out_everywhere(client, db, mailer):
    company = await make_company(db, "bye.com")
    owner = await add_user(db, company, "o@bye.com", Role.owner)
    leaver = await add_user(db, company, "l@bye.com")
    session = await start_session(db, leaver)
    headers = {"Authorization": f"Bearer {session.access.token}"}
    assert (await client.get("/auth/me", headers=headers)).status_code == 200

    response = await client.patch(
        f"/auth/company/users/{leaver.id}", headers=await bearer(db, owner), json={"is_active": False}
    )
    assert response.status_code == 200
    tokens = (await db.execute(select(RefreshToken).where(RefreshToken.user_id == leaver.id))).scalars().all()
    assert all(t.revoked_at is not None for t in tokens)
    assert (await client.get("/auth/me", headers=headers)).status_code == 401
    refreshed = await client.post(
        "/auth/refresh", headers={"Cookie": f"refresh_token={session.refresh.value}"}
    )
    assert refreshed.status_code == 401


async def test_another_company_cannot_touch_my_users(client, db, mailer):
    mine = await make_company(db, "mine.com")
    theirs = await make_company(db, "theirs.com")
    victim = await add_user(db, mine, "v@mine.com")
    attacker = await add_user(db, theirs, "x@theirs.com", Role.owner)
    response = await client.patch(
        f"/auth/company/users/{victim.id}", headers=await bearer(db, attacker), json={"role": "viewer"}
    )
    assert response.status_code == 404
    listed = await client.get("/auth/company/users", headers=await bearer(db, attacker))
    assert [u["email"] for u in listed.json()["users"]] == ["x@theirs.com"]


async def test_a_new_role_reaches_the_token_at_the_next_refresh(client, db, mailer):
    company = await make_company(db, "fresh.com")
    owner = await add_user(db, company, "o@fresh.com", Role.owner)
    user = await add_user(db, company, "u@fresh.com", Role.viewer)
    session = await start_session(db, user)
    await client.patch(
        f"/auth/company/users/{user.id}", headers=await bearer(db, owner), json={"role": "creator"}
    )
    refreshed = await client.post(
        "/auth/refresh", headers={"Cookie": f"refresh_token={session.refresh.value}"}
    )
    assert (
        pyjwt.decode(refreshed.json()["access_token"], options={"verify_signature": False})["role"]
        == "creator"
    )


async def test_admin_endpoints_need_a_valid_token_and_role(client, db, mailer):
    company = await make_company(db, "guard.com")
    viewer = await add_user(db, company, "v@guard.com", Role.viewer)
    assert (await client.get("/auth/me")).status_code == 401
    assert (await client.get("/auth/company/users", headers=await bearer(db, viewer))).status_code == 403
    assert (await client.get("/auth/me", headers=await bearer(db, viewer))).json()["user"]["role"] == "viewer"

    # A valid token for another audience (here only the gateway) is not accepted by auth.
    token = create_access_token(viewer, "free").token
    claims = pyjwt.decode(token, options={"verify_signature": False})
    from app.core.keys import get_signing_key

    key = get_signing_key()
    forged = pyjwt.encode(
        {**claims, "aud": ["api-gateway"]},
        key.private_key,
        algorithm="RS256",
        headers={"kid": key.kid, "typ": "at+jwt"},
    )
    assert (await client.get("/auth/me", headers={"Authorization": f"Bearer {forged}"})).status_code == 401


async def test_cookie_endpoints_refuse_cross_site_browsers(client, db, mailer):
    company = await make_company(db, "csrf.com")
    user = await add_user(db, company, "u@csrf.com")
    session = await start_session(db, user)
    cookie = {"Cookie": f"refresh_token={session.refresh.value}"}
    evil = await client.post("/auth/refresh", headers={**cookie, "Origin": "https://evil.example"})
    assert evil.status_code == 403
    assert (
        await client.post("/auth/logout", headers={**cookie, "Origin": "https://evil.example"})
    ).status_code == 403
    ok = await client.post("/auth/refresh", headers={**cookie, "Origin": "http://localhost:5173"})
    assert ok.status_code == 200


async def test_callback_for_a_company_without_sso_is_rejected(client, db, mailer):
    from app.routers import auth_router
    from app.services.auth_service import LoginSecrets

    company = await make_company(db, "nosso.com")
    login = LoginSecrets.generate(company.id)
    response = await client.get(
        "/auth/callback",
        params={"code": "c", "state": login.state},
        headers={"Cookie": f"oauth_state={auth_router.encode_login_cookie(login)}"},
    )
    assert parse_qs(urlparse(response.headers["location"]).query)["error"] == ["sso_not_configured"]
