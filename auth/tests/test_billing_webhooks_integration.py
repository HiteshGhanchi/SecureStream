"""The Paddle webhook endpoint against the migrated database (F10): signed, idempotent, ordered,
and only able to change the company whose checkout started the subscription."""

import asyncio
import json
import time
import uuid
from datetime import UTC, datetime, timedelta

import jwt
import pytest
from httpx import ASGITransport, AsyncClient
from prometheus_client import REGISTRY
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.billing import fake_events
from app.billing.signature import sign
from app.core.config import settings
from app.core.db import get_db
from app.main import app
from app.models.db_models import (
    BillingCheckout,
    BillingCustomer,
    BillingSubscription,
    BillingTransaction,
    BillingWebhookEvent,
    Company,
    Role,
    User,
)
from app.services import token_service

pytestmark = pytest.mark.integration

URL = "/auth/billing/webhooks/paddle"


@pytest.fixture
async def client(db):
    async def override_get_db():
        yield db

    app.dependency_overrides[get_db] = override_get_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


def signed(event: dict) -> tuple[bytes, dict[str, str]]:
    body = json.dumps(event).encode()
    header = sign(body, settings.paddle_webhook_secret.get_secret_value(), int(time.time()))
    return body, {"Paddle-Signature": header, "Content-Type": "application/json"}


async def post(client, event: dict) -> str:
    body, headers = signed(event)
    response = await client.post(URL, content=body, headers=headers)
    assert response.status_code == 200, response.text
    return response.json()["outcome"]


async def company_with_checkout(db, domain: str, plan: str = "pro") -> tuple[Company, User, BillingCheckout]:
    company = Company(name=domain, domain=domain, domain_verified_at=datetime.now(UTC))
    db.add(company)
    await db.flush()
    owner = User(company_id=company.id, email=f"owner@{domain}", role=Role.owner)
    db.add(owner)
    await db.flush()
    checkout = BillingCheckout(
        id=str(uuid.uuid4()), company_id=company.id, created_by=owner.id, plan_id=plan, provider="paddle"
    )
    db.add(checkout)
    await db.flush()
    return company, owner, checkout


def sub_event(
    company: Company,
    checkout: BillingCheckout,
    *,
    sub_id: str = "sub_test0000000000000000000001",
    plan: str = "pro",
    status: str = "active",
    event_type: str = "subscription.created",
    occurred_at: datetime | None = None,
    scheduled_change: dict | None = None,
    company_id: int | None = None,
) -> dict:
    data = fake_events.subscription(
        subscription_id=sub_id,
        customer_id="ctm_test0000000000000000000001",
        plan=plan,
        status=status,
        company_id=company.id if company_id is None else company_id,
        checkout_id=checkout.id,
        period_start=datetime.now(UTC),
        amount_cents=4900,
        scheduled_change=scheduled_change,
    )
    return fake_events.envelope(event_type, data, occurred_at)


async def plan_of(db, company: Company) -> str:
    await db.refresh(company)
    return company.plan


async def test_a_new_subscription_moves_the_company_to_the_paid_plan(client, db):
    company, owner, checkout = await company_with_checkout(db, "subscribe-billing.com")
    assert await post(client, sub_event(company, checkout)) == "applied"

    assert await plan_of(db, company) == "pro"
    subscription = await db.scalar(
        select(BillingSubscription).where(BillingSubscription.company_id == company.id)
    )
    assert (subscription.status, subscription.plan_id, subscription.currency_code) == ("active", "pro", "USD")
    customer = await db.scalar(select(BillingCustomer).where(BillingCustomer.company_id == company.id))
    assert customer.provider_customer_id == "ctm_test0000000000000000000001"
    await db.refresh(checkout)
    assert checkout.status == "completed"

    # The next session carries Pro's limits.
    session = await token_service.start_session(db, owner)
    claims = jwt.decode(session.access.token, options={"verify_signature": False})
    assert claims["plan"] == "pro"
    assert claims["ent"]["transcode_minutes"] == 1000


def webhooks_counted(outcome: str) -> float:
    return REGISTRY.get_sample_value("securestream_billing_webhooks_total", {"outcome": outcome}) or 0.0


async def test_a_redelivered_event_is_applied_once(client, db):
    company, _, checkout = await company_with_checkout(db, "dup-billing.com")
    event = sub_event(company, checkout)
    applied, duplicate = webhooks_counted("applied"), webhooks_counted("duplicate")
    assert await post(client, event) == "applied"
    assert await post(client, event) == "duplicate"
    assert webhooks_counted("applied") == applied + 1
    assert webhooks_counted("duplicate") == duplicate + 1
    count = await db.scalar(
        select(func.count())
        .select_from(BillingWebhookEvent)
        .where(BillingWebhookEvent.event_id == event["event_id"])
    )
    assert count == 1


async def test_an_older_snapshot_arriving_late_is_ignored(client, db):
    company, _, checkout = await company_with_checkout(db, "stale-billing.com")
    now = datetime.now(UTC)
    assert await post(client, sub_event(company, checkout, occurred_at=now)) == "applied"
    late = sub_event(
        company,
        checkout,
        status="canceled",
        event_type="subscription.canceled",
        occurred_at=now - timedelta(minutes=5),
    )
    assert await post(client, late) == "stale"
    assert await plan_of(db, company) == "pro"


@pytest.mark.parametrize(
    ("status", "event_type", "plan"),
    [
        ("past_due", "subscription.past_due", "pro"),  # kept while Paddle retries the payment
        ("paused", "subscription.paused", "free"),
        ("canceled", "subscription.canceled", "free"),
        ("trialing", "subscription.trialing", "pro"),
    ],
)
async def test_status_decides_the_effective_plan(client, db, status, event_type, plan):
    company, _, checkout = await company_with_checkout(db, f"{status}-billing.com")
    now = datetime.now(UTC)
    await post(client, sub_event(company, checkout, occurred_at=now - timedelta(seconds=1)))
    assert (
        await post(
            client, sub_event(company, checkout, status=status, event_type=event_type, occurred_at=now)
        )
        == "applied"
    )
    assert await plan_of(db, company) == plan


async def test_a_plan_change_and_a_scheduled_cancellation(client, db):
    company, _, checkout = await company_with_checkout(db, "change-billing.com")
    now = datetime.now(UTC)
    await post(client, sub_event(company, checkout, occurred_at=now - timedelta(seconds=2)))
    upgraded = sub_event(
        company,
        checkout,
        plan="business",
        event_type="subscription.updated",
        occurred_at=now - timedelta(seconds=1),
    )
    assert await post(client, upgraded) == "applied"
    assert await plan_of(db, company) == "business"

    ends = (now + timedelta(days=20)).isoformat().replace("+00:00", "Z")
    cancelling = sub_event(
        company,
        checkout,
        plan="business",
        event_type="subscription.updated",
        occurred_at=now,
        scheduled_change={"action": "cancel", "effective_at": ends, "resume_at": None},
    )
    assert await post(client, cancelling) == "applied"
    assert await plan_of(db, company) == "business"  # until the period ends
    subscription = await db.scalar(
        select(BillingSubscription).where(BillingSubscription.company_id == company.id)
    )
    assert subscription.scheduled_change_action == "cancel"


async def test_a_completed_transaction_is_stored_as_an_invoice(client, db):
    company, _, checkout = await company_with_checkout(db, "invoice-billing.com")
    await post(client, sub_event(company, checkout))
    data = fake_events.transaction(
        transaction_id="txn_test0000000000000000000001",
        subscription_id="sub_test0000000000000000000001",
        customer_id="ctm_test0000000000000000000001",
        company_id=company.id,
        checkout_id=checkout.id,
        plan="pro",
        amount_cents=4900,
    )
    event = fake_events.envelope("transaction.completed", data)
    assert await post(client, event) == "applied"
    assert await post(client, {**event, "event_id": fake_events.new_id("evt")}) == "applied"  # same txn again
    rows = (
        await db.scalars(select(BillingTransaction).where(BillingTransaction.company_id == company.id))
    ).all()
    assert [(r.subtotal, r.tax, r.total, r.currency_code) for r in rows] == [(4900, 980, 5880, "USD")]


async def test_a_bad_signature_is_refused_and_nothing_is_stored(client, db):
    company, _, checkout = await company_with_checkout(db, "forged-billing.com")
    event = sub_event(company, checkout)
    body, headers = signed(event)
    tampered = body.replace(b'"active"', b'"canceled"', 1)
    invalid = webhooks_counted("invalid_signature")
    response = await client.post(URL, content=tampered, headers=headers)
    assert response.status_code == 400
    assert webhooks_counted("invalid_signature") == invalid + 1
    response = await client.post(URL, content=body)  # no signature at all
    assert response.status_code == 400
    count = await db.scalar(
        select(func.count())
        .select_from(BillingWebhookEvent)
        .where(BillingWebhookEvent.event_id == event["event_id"])
    )
    assert count == 0
    assert await plan_of(db, company) == "free"


async def test_an_event_cannot_name_another_companys_checkout(client, db):
    victim, _, _ = await company_with_checkout(db, "victim-billing.com")
    attacker, _, attacker_checkout = await company_with_checkout(db, "attacker-billing.com")
    # The attacker's own checkout, but claiming to be for the victim company.
    forged = sub_event(
        attacker, attacker_checkout, company_id=victim.id, sub_id="sub_test0000000000000000000099"
    )
    assert await post(client, forged) == "unmatched"
    assert await plan_of(db, victim) == "free"
    assert await plan_of(db, attacker) == "free"


async def test_unknown_checkout_and_unknown_event_types_are_acknowledged(client, db):
    company, _, checkout = await company_with_checkout(db, "unknown-billing.com")
    stray = sub_event(company, checkout)
    stray["data"]["custom_data"] = {"ss_company_id": str(company.id), "ss_checkout_id": str(uuid.uuid4())}
    assert await post(client, stray) == "unmatched"
    assert await post(client, fake_events.envelope("customer.updated", {"id": "ctm_x"})) == "ignored"


async def test_two_identical_deliveries_at_once_apply_once(migrated_database):
    """Paddle can deliver the same event twice concurrently; the unique event id lets one win."""
    engine = create_async_engine(migrated_database)
    domain = f"race-{int(time.time() * 1000)}-billing.com"

    async def fresh_session():
        return AsyncSession(engine, expire_on_commit=False)

    try:
        async with await fresh_session() as setup:
            company, _, checkout = await company_with_checkout(setup, domain)
            await setup.commit()
        event = sub_event(company, checkout, sub_id=fake_events.new_id("sub"))
        body, headers = signed(event)

        async def deliver() -> str:
            async def override_get_db():
                async with await fresh_session() as session:
                    yield session

            app.dependency_overrides[get_db] = override_get_db
            async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
                response = await c.post(URL, content=body, headers=headers)
            return response.json()["outcome"]

        outcomes = await asyncio.gather(deliver(), deliver())
        assert sorted(outcomes) == ["applied", "duplicate"]
    finally:
        app.dependency_overrides.clear()
        async with await fresh_session() as cleanup, cleanup.begin():
            row = await cleanup.scalar(select(Company).where(Company.domain == domain))
            if row is not None:
                for table in (BillingWebhookEvent, BillingSubscription, BillingCustomer, BillingCheckout):
                    await cleanup.execute(delete(table).where(table.company_id == row.id))
                await cleanup.execute(
                    delete(BillingWebhookEvent).where(BillingWebhookEvent.event_id == event["event_id"])
                )
                await cleanup.execute(delete(User).where(User.company_id == row.id))
                await cleanup.execute(delete(Company).where(Company.id == row.id))
        await engine.dispose()


async def test_a_price_we_do_not_sell_grants_nothing(client, db):
    company, _, checkout = await company_with_checkout(db, "cheap-price-billing.com")
    event = sub_event(company, checkout)
    event["data"]["items"][0]["price"]["id"] = "pri_fake_discounted"  # right product, other price
    assert await post(client, event) == "unmatched"
    assert await plan_of(db, company) == "free"


async def test_an_invoice_may_arrive_before_its_subscription(client, db):
    company, _, checkout = await company_with_checkout(db, "early-invoice-billing.com")
    data = fake_events.transaction(
        transaction_id="txn_test0000000000000000000077",
        subscription_id="sub_test0000000000000000000077",
        customer_id="ctm_test0000000000000000000077",
        company_id=company.id,
        checkout_id=checkout.id,
        plan="pro",
        amount_cents=4900,
    )
    assert await post(client, fake_events.envelope("transaction.completed", data)) == "applied"
    assert (
        await post(client, sub_event(company, checkout, sub_id="sub_test0000000000000000000077")) == "applied"
    )
    assert await plan_of(db, company) == "pro"


async def test_oversized_webhooks_are_refused_before_reading(client):
    response = await client.post(
        URL, content=b"x" * (256 * 1024 + 1), headers={"Paddle-Signature": "ts=1;h1=a"}
    )
    assert response.status_code == 413
