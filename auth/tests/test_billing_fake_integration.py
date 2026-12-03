"""Billing end to end with the fake provider (F10): checkout, completion through signed webhooks
delivered to the real endpoint, plan changes, cancellation, invoices, and who may do what."""

from datetime import UTC, datetime

import pytest
from httpx import ASGITransport, AsyncClient

from app.billing.fake import FakeProvider, HttpWebhookSender
from app.billing.registry import set_provider
from app.core.config import settings
from app.core.db import get_db
from app.main import app
from app.models.db_models import Company, Role, User
from app.services.token_service import create_access_token

pytestmark = pytest.mark.integration


@pytest.fixture
async def client(db, monkeypatch):
    monkeypatch.setattr(settings, "billing_provider", "fake")

    async def override_get_db():
        yield db

    app.dependency_overrides[get_db] = override_get_db
    # The fake delivers its webhooks to this same app, as it does through the gateway in compose.
    sender = HttpWebhookSender(
        "http://test/auth/billing/webhooks/paddle",
        settings.paddle_webhook_secret.get_secret_value(),
        transport=ASGITransport(app=app),
    )
    set_provider(FakeProvider(sender))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
    set_provider(None)
    app.dependency_overrides.clear()


async def company(db, domain: str) -> tuple[Company, User, User]:
    row = Company(name=domain, domain=domain, domain_verified_at=datetime.now(UTC))
    db.add(row)
    await db.flush()
    owner = User(company_id=row.id, email=f"owner@{domain}", role=Role.owner)
    creator = User(company_id=row.id, email=f"creator@{domain}", role=Role.creator)
    db.add_all([owner, creator])
    await db.flush()
    return row, owner, creator


def auth(user: User) -> dict[str, str]:
    return {"Authorization": f"Bearer {create_access_token(user, 'free').token}"}


async def subscribe(client, owner: User, plan: str = "pro") -> str:
    response = await client.post("/auth/billing/checkout", json={"plan": plan}, headers=auth(owner))
    assert response.status_code == 201, response.text
    body = response.json()
    assert body["provider"] == "fake"
    assert body["transaction_id"].startswith("txn_")
    done = await client.post(
        f"/auth/billing/dev/checkouts/{body['transaction_id']}/complete", headers=auth(owner)
    )
    assert done.status_code == 202, done.text
    return body["transaction_id"]


async def state(client, owner: User) -> dict:
    response = await client.get("/auth/billing", headers=auth(owner))
    assert response.status_code == 200, response.text
    return response.json()


async def test_plans_list_says_how_to_check_out(client):
    body = (await client.get("/auth/billing/plans")).json()
    assert body["checkout"] == {"provider": "fake", "environment": "sandbox", "client_token": None}


async def test_checkout_then_payment_moves_the_company_to_pro(client, db):
    row, owner, _ = await company(db, "flow-billing.com")
    before = await state(client, owner)
    assert before["plan"]["id"] == "free"
    assert before["subscription"] is None
    assert before["seats"] == {"used": 2, "limit": 3}

    transaction_id = await subscribe(client, owner)
    after = await state(client, owner)
    assert after["plan"]["id"] == "pro"
    assert after["subscription"]["status"] == "active"
    assert after["seats"]["limit"] == 15
    assert after["has_customer"] is True

    invoices = (await client.get("/auth/billing/invoices", headers=auth(owner))).json()["invoices"]
    assert [(i["id"], i["subtotal"], i["currency_code"]) for i in invoices] == [(transaction_id, 4900, "USD")]
    pdf = await client.get(f"/auth/billing/invoices/{transaction_id}/pdf", headers=auth(owner))
    assert pdf.json() == {"url": None}  # no PDFs in simulated mode


async def test_a_second_checkout_is_refused_and_an_open_one_is_reused(client, db):
    _, owner, _ = await company(db, "reuse-billing.com")
    first = (await client.post("/auth/billing/checkout", json={"plan": "pro"}, headers=auth(owner))).json()
    again = (await client.post("/auth/billing/checkout", json={"plan": "pro"}, headers=auth(owner))).json()
    assert again["transaction_id"] == first["transaction_id"]

    await client.post(f"/auth/billing/dev/checkouts/{first['transaction_id']}/complete", headers=auth(owner))
    response = await client.post("/auth/billing/checkout", json={"plan": "business"}, headers=auth(owner))
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "already_subscribed"


async def test_free_is_not_something_to_buy(client, db):
    _, owner, _ = await company(db, "free-billing.com")
    response = await client.post("/auth/billing/checkout", json={"plan": "free"}, headers=auth(owner))
    assert response.status_code == 400


async def test_upgrade_then_cancel_at_period_end_then_keep(client, db):
    _, owner, _ = await company(db, "change-flow-billing.com")
    await subscribe(client, owner)

    preview = await client.post(
        "/auth/billing/subscription/preview", json={"plan": "business"}, headers=auth(owner)
    )
    assert preview.status_code == 200
    assert preview.json()["next_total"] == 19900

    assert (
        await client.post("/auth/billing/subscription/change", json={"plan": "business"}, headers=auth(owner))
    ).status_code == 202
    assert (await state(client, owner))["plan"]["id"] == "business"

    same = await client.post(
        "/auth/billing/subscription/change", json={"plan": "business"}, headers=auth(owner)
    )
    assert same.json()["detail"]["code"] == "same_plan"

    assert (await client.post("/auth/billing/subscription/cancel", headers=auth(owner))).status_code == 202
    cancelling = await state(client, owner)
    assert cancelling["subscription"]["scheduled_change"]["action"] == "cancel"
    assert cancelling["plan"]["id"] == "business"  # until the period ends

    assert (await client.post("/auth/billing/subscription/keep", headers=auth(owner))).status_code == 202
    assert (await state(client, owner))["subscription"]["scheduled_change"] is None


async def test_past_due_keeps_the_plan_and_blocks_changes_until_recovered(client, db):
    _, owner, _ = await company(db, "dunning-billing.com")
    await subscribe(client, owner)
    await client.post("/auth/billing/dev/simulate", json={"scenario": "past_due"}, headers=auth(owner))
    overdue = await state(client, owner)
    assert overdue["past_due"] is True
    assert overdue["plan"]["id"] == "pro"
    blocked = await client.post(
        "/auth/billing/subscription/change", json={"plan": "business"}, headers=auth(owner)
    )
    assert blocked.json()["detail"]["code"] == "past_due"
    portal = await client.post("/auth/billing/portal", headers=auth(owner))
    assert portal.status_code == 200 and portal.json()["update_payment_method"]

    await client.post("/auth/billing/dev/simulate", json={"scenario": "cancel_now"}, headers=auth(owner))
    assert (await state(client, owner))["plan"]["id"] == "free"


async def test_only_owners_and_admins_manage_billing(client, db):
    _, _, creator = await company(db, "roles-billing.com")
    for method, path in [
        ("GET", "/auth/billing"),
        ("POST", "/auth/billing/checkout"),
        ("GET", "/auth/billing/invoices"),
        ("POST", "/auth/billing/portal"),
    ]:
        response = await client.request(method, path, json={"plan": "pro"}, headers=auth(creator))
        assert response.status_code == 403, path


async def test_another_company_cannot_see_or_download_an_invoice(client, db):
    _, owner_a, _ = await company(db, "a-invoices-billing.com")
    _, owner_b, _ = await company(db, "b-invoices-billing.com")
    transaction_id = await subscribe(client, owner_a)
    assert (await client.get("/auth/billing/invoices", headers=auth(owner_b))).json()["invoices"] == []
    response = await client.get(f"/auth/billing/invoices/{transaction_id}/pdf", headers=auth(owner_b))
    assert response.status_code == 404
    # Nor complete A's checkout.
    response = await client.post(
        f"/auth/billing/dev/checkouts/{transaction_id}/complete", headers=auth(owner_b)
    )
    assert response.status_code == 404


async def test_dev_endpoints_do_not_exist_with_a_real_provider(client, db, monkeypatch):
    _, owner, _ = await company(db, "real-billing.com")
    monkeypatch.setattr(settings, "billing_provider", "paddle")
    response = await client.post(
        "/auth/billing/dev/simulate", json={"scenario": "past_due"}, headers=auth(owner)
    )
    assert response.status_code == 404


async def test_a_paused_subscription_can_be_resumed_or_ended_now(client, db):
    _, owner, _ = await company(db, "paused-billing.com")
    await subscribe(client, owner)
    await client.post("/auth/billing/dev/simulate", json={"scenario": "pause"}, headers=auth(owner))
    paused = await state(client, owner)
    assert (paused["plan"]["id"], paused["subscription"]["status"]) == ("free", "paused")
    blocked = await client.post(
        "/auth/billing/subscription/change", json={"plan": "business"}, headers=auth(owner)
    )
    assert blocked.json()["detail"]["code"] == "paused"

    assert (await client.post("/auth/billing/subscription/resume", headers=auth(owner))).status_code == 202
    assert (await state(client, owner))["plan"]["id"] == "pro"

    await client.post("/auth/billing/dev/simulate", json={"scenario": "pause"}, headers=auth(owner))
    # Paddle only cancels a paused subscription immediately; "Move to Free" does that.
    assert (
        await client.post("/auth/billing/subscription/change", json={"plan": "free"}, headers=auth(owner))
    ).status_code == 202
    ended = await state(client, owner)
    assert ended["subscription"] is None and ended["plan"]["id"] == "free"
    # Free to subscribe again.
    assert (
        await client.post("/auth/billing/checkout", json={"plan": "pro"}, headers=auth(owner))
    ).status_code == 201


async def test_cancel_works_while_a_payment_is_past_due(client, db):
    _, owner, _ = await company(db, "pastdue-cancel-billing.com")
    await subscribe(client, owner)
    await client.post("/auth/billing/dev/simulate", json={"scenario": "past_due"}, headers=auth(owner))
    assert (await client.post("/auth/billing/subscription/cancel", headers=auth(owner))).status_code == 202
    assert (await state(client, owner))["subscription"]["scheduled_change"]["action"] == "cancel"


async def test_choosing_another_plan_retires_the_older_open_checkout(client, db):
    _, owner, _ = await company(db, "switch-checkout-billing.com")
    pro = (await client.post("/auth/billing/checkout", json={"plan": "pro"}, headers=auth(owner))).json()
    business = (
        await client.post("/auth/billing/checkout", json={"plan": "business"}, headers=auth(owner))
    ).json()
    assert business["transaction_id"] != pro["transaction_id"]
    stale = await client.post(
        f"/auth/billing/dev/checkouts/{pro['transaction_id']}/complete", headers=auth(owner)
    )
    assert stale.status_code == 404


@pytest.mark.parametrize("transaction_id", ["TXN_ABC", "txn_" + "a" * 61, "pi_123", "txn_a-b"])
async def test_malformed_transaction_ids_are_422(client, db, transaction_id):
    _, owner, _ = await company(db, "txn-ids-billing.com")
    response = await client.get(f"/auth/billing/invoices/{transaction_id}/pdf", headers=auth(owner))
    assert response.status_code == 422
