"""Seat limits (F10): invitations, joins by magic link and SSO, and reactivation, against the
migrated database. The Free plan has 3 seats."""

import asyncio
import re
from datetime import UTC, datetime

import pytest
from httpx import ASGITransport, AsyncClient
from prometheus_client import REGISTRY
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.core.db import get_db
from app.main import app
from app.models.db_models import Company, Role, User
from app.repositories.repository import get_or_create_oidc_user
from app.services.mailer import Mail, set_mailer
from app.services.seats import SeatLimitError, ensure_seat_available, seat_usage
from app.services.token_service import create_access_token

pytestmark = pytest.mark.integration


class RecordingMailer:
    def __init__(self) -> None:
        self.sent: list[Mail] = []

    async def send(self, mail: Mail) -> None:
        self.sent.append(mail)

    def link_token(self, address: str) -> str:
        text = [m for m in self.sent if m.to == address][-1].text
        match = re.search(r"/auth/magic\?token=([\w-]+)", text)
        assert match, text
        return match.group(1)


@pytest.fixture
def mailer():
    recording = RecordingMailer()
    set_mailer(recording)
    yield recording
    set_mailer(None)


@pytest.fixture
async def client(db):
    async def override_get_db():
        yield db

    app.dependency_overrides[get_db] = override_get_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


async def company_with(db, domain: str, members: int, plan: str = "free") -> tuple[Company, User]:
    """A verified company without SSO, its owner plus members - 1 creators."""
    company = Company(name=domain, domain=domain, domain_verified_at=datetime.now(UTC), plan=plan)
    db.add(company)
    await db.flush()
    owner = User(company_id=company.id, email=f"owner@{domain}", role=Role.owner)
    db.add(owner)
    for i in range(members - 1):
        db.add(User(company_id=company.id, email=f"m{i}@{domain}", role=Role.creator))
    await db.flush()
    return company, owner


def bearer(user: User, plan: str = "free") -> dict[str, str]:
    return {"Authorization": f"Bearer {create_access_token(user, plan).token}"}


async def test_invitation_is_refused_when_every_seat_is_taken(client, db, mailer):
    _, owner = await company_with(db, "full-seats.com", members=3)
    labels = {"limit": "seats"}
    refused = REGISTRY.get_sample_value("securestream_plan_limit_refusals_total", labels) or 0.0
    response = await client.post(
        "/auth/company/users", json={"email": "new@full-seats.com", "role": "viewer"}, headers=bearer(owner)
    )
    assert response.status_code == 409
    assert REGISTRY.get_sample_value("securestream_plan_limit_refusals_total", labels) == refused + 1
    assert response.json()["detail"]["code"] == "seat_limit_reached"
    assert mailer.sent == []


async def test_deactivated_members_free_their_seat(client, db, mailer):
    company, owner = await company_with(db, "free-seat-seats.com", members=3)
    member = await db.scalar(
        select(User).where(User.company_id == company.id, User.email == "m0@free-seat-seats.com")
    )
    response = await client.patch(
        f"/auth/company/users/{member.id}", json={"is_active": False}, headers=bearer(owner)
    )
    assert response.status_code == 200
    response = await client.post(
        "/auth/company/users",
        json={"email": "new@free-seat-seats.com", "role": "viewer"},
        headers=bearer(owner),
    )
    assert response.status_code == 201
    assert (await seat_usage(db, company)).used == 3

    # Bringing the deactivated member back would make 4 of 3.
    response = await client.patch(
        f"/auth/company/users/{member.id}", json={"is_active": True}, headers=bearer(owner)
    )
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "seat_limit_reached"


async def test_a_bigger_plan_has_more_seats(client, db, mailer):
    _, owner = await company_with(db, "pro-seats-seats.com", members=3, plan="pro")
    response = await client.post(
        "/auth/company/users",
        json={"email": "fourth@pro-seats-seats.com", "role": "viewer"},
        headers=bearer(owner),
    )
    assert response.status_code == 201


async def test_joining_by_magic_link_is_refused_when_full(client, db, mailer):
    await company_with(db, "join-seats.com", members=3)
    assert (
        await client.post("/auth/login-init", json={"email": "newcomer@join-seats.com"})
    ).status_code == 200
    response = await client.post(
        "/auth/magic-link/consume", json={"token": mailer.link_token("newcomer@join-seats.com")}
    )
    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "seat_limit"


async def test_existing_members_still_sign_in_when_full(client, db, mailer):
    await company_with(db, "member-seats.com", members=3)
    await client.post("/auth/login-init", json={"email": "m0@member-seats.com"})
    response = await client.post(
        "/auth/magic-link/consume", json={"token": mailer.link_token("m0@member-seats.com")}
    )
    assert response.status_code == 200


async def test_first_sso_sign_in_is_refused_when_full(db):
    company, _ = await company_with(db, "sso-full-seats.com", members=3)
    with pytest.raises(SeatLimitError):
        await get_or_create_oidc_user(
            db, company.id, "https://idp-seats.com", "sub-new", "new@sso-full-seats.com"
        )


async def test_other_companies_members_do_not_count(db):
    await company_with(db, "big-seats.com", members=3)
    small, _ = await company_with(db, "small-seats.com", members=1)
    await ensure_seat_available(db, small.id)  # does not raise
    assert (await seat_usage(db, small)).used == 1


async def test_concurrent_invitations_cannot_both_take_the_last_seat(migrated_database):
    """Two transactions at once, each checking and taking a seat: the row lock makes the second
    wait for the first, then count it."""
    engine = create_async_engine(migrated_database)
    domain = f"race-{datetime.now(UTC).timestamp():.0f}-seats.com"
    try:
        async with AsyncSession(engine, expire_on_commit=False) as setup:
            company = Company(name=domain, domain=domain, domain_verified_at=datetime.now(UTC))
            setup.add(company)
            await setup.flush()
            setup.add_all([User(company_id=company.id, email=f"u{i}@{domain}") for i in range(2)])
            await setup.commit()

        async def take_seat(n: int) -> str:
            async with AsyncSession(engine) as session, session.begin():
                try:
                    await ensure_seat_available(session, company.id)
                except SeatLimitError:
                    return "refused"
                await asyncio.sleep(0.2)  # hold the lock while the other one tries
                session.add(User(company_id=company.id, email=f"new{n}@{domain}"))
                return "joined"

        results = await asyncio.gather(take_seat(1), take_seat(2))
        assert sorted(results) == ["joined", "refused"]
    finally:
        async with AsyncSession(engine) as cleanup, cleanup.begin():
            ids = (await cleanup.execute(Company.__table__.select().where(Company.domain == domain))).all()
            for row in ids:
                await cleanup.execute(delete(User).where(User.company_id == row.id))
                await cleanup.execute(delete(Company).where(Company.id == row.id))
        await engine.dispose()


async def test_a_magic_link_refused_for_lack_of_seats_still_works_once_one_is_free(client, db, mailer):
    company, owner = await company_with(db, "retry-seats.com", members=3)
    company_id = company.id  # the refusal rolls back, which expires loaded objects
    await client.post("/auth/login-init", json={"email": "late@retry-seats.com"})
    token = mailer.link_token("late@retry-seats.com")
    refused = await client.post("/auth/magic-link/consume", json={"token": token})
    assert refused.json()["detail"]["code"] == "seat_limit"

    member = await db.scalar(
        select(User).where(User.company_id == company_id, User.email == "m0@retry-seats.com")
    )
    member.is_active = False
    await db.flush()
    assert (await client.post("/auth/magic-link/consume", json={"token": token})).status_code == 200


@pytest.mark.parametrize("user_id", ["0", "2147483648", "99999999999999999999"])
async def test_out_of_range_user_ids_are_422_not_500(client, db, user_id):
    _, owner = await company_with(db, f"ids-{user_id[:4]}-seats.com", members=1)
    response = await client.patch(
        f"/auth/company/users/{user_id}", json={"is_active": False}, headers=bearer(owner)
    )
    assert response.status_code == 422
