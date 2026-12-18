"""Billing reconciliation against the migrated database (F13, ADR 0014): repairs go through the webhook
path, a dry run changes nothing, a second run is a no-op, and what needs a person is reported."""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, update

from app.billing import fake_events
from app.billing.events import WebhookEnvelope
from app.billing.reconcile import FakeReader, RemoteSubscription, RemoteTransaction, reconcile
from app.models.db_models import (
    BillingCheckout,
    BillingSubscription,
    BillingWebhookEvent,
    Company,
    Role,
    User,
)
from app.services import billing_service

pytestmark = pytest.mark.integration

CUSTOMER = "ctm_reconcile00000000000000001"


class DictReader:
    """The provider's state, as the tests set it."""

    def __init__(self) -> None:
        self.subscriptions: dict[str, RemoteSubscription] = {}
        self.transactions: dict[str, RemoteTransaction] = {}

    def put(self, data: dict, updated_at: datetime) -> None:
        self.subscriptions[data["id"]] = RemoteSubscription.from_raw(data, updated_at=updated_at)

    async def get_subscriptions(self, ids: list[str]) -> dict[str, RemoteSubscription]:
        return {i: self.subscriptions[i] for i in ids if i in self.subscriptions}

    async def get_transaction(self, transaction_id: str) -> RemoteTransaction | None:
        return self.transactions.get(transaction_id)


async def company_with_checkout(db, domain: str, **checkout_fields) -> tuple[Company, BillingCheckout]:
    company = Company(name=domain, domain=domain, domain_verified_at=datetime.now(UTC))
    db.add(company)
    await db.flush()
    owner = User(company_id=company.id, email=f"owner@{domain}", role=Role.owner)
    db.add(owner)
    await db.flush()
    checkout = BillingCheckout(
        id=str(uuid.uuid4()),
        company_id=company.id,
        created_by=owner.id,
        plan_id="pro",
        provider="paddle",
        **checkout_fields,
    )
    db.add(checkout)
    await db.flush()
    return company, checkout


def snapshot(
    company: Company, checkout: BillingCheckout, sub_id: str, status: str = "active", plan: str = "pro"
):
    return fake_events.subscription(
        subscription_id=sub_id,
        customer_id=CUSTOMER,
        plan=plan,
        status=status,
        company_id=company.id,
        checkout_id=checkout.id,
        period_start=datetime(2026, 12, 1, tzinfo=UTC),
        amount_cents=4900,
    )


async def deliver(db, event_type: str, data: dict, occurred_at: datetime) -> str:
    event = fake_events.envelope(event_type, data, occurred_at)
    return await billing_service.apply_webhook(db, WebhookEnvelope.model_validate(event), event)


async def subscribed(db, domain: str, sub_id: str, at: datetime) -> tuple[Company, BillingCheckout]:
    company, checkout = await company_with_checkout(db, domain)
    assert await deliver(db, "subscription.created", snapshot(company, checkout, sub_id), at) == "applied"
    await db.commit()
    return company, checkout


async def local(db, sub_id: str) -> BillingSubscription:
    row = await db.scalar(
        select(BillingSubscription)
        .where(BillingSubscription.provider_subscription_id == sub_id)
        .execution_options(populate_existing=True)
    )
    assert row is not None
    return row


async def plan_of(db, company: Company) -> str:
    await db.refresh(company)
    return company.plan


T0 = datetime.now(UTC) - timedelta(days=2)


async def test_a_lost_cancellation_is_applied_and_the_company_falls_back_to_free(db):
    sub_id = "sub_reconcile0000000000000001"
    company, checkout = await subscribed(db, "lost-cancel.com", sub_id, T0)
    reader = DictReader()
    reader.put(snapshot(company, checkout, sub_id, status="canceled"), T0 + timedelta(hours=1))

    report = await reconcile(db, reader, apply=True)

    assert [(a["subscription"], a["reason"], a["outcome"]) for a in report.applied] == [
        (sub_id, "differs", "applied")
    ]
    assert "status" in report.applied[0]["fields"]
    assert (await local(db, sub_id)).status == "canceled"
    assert await plan_of(db, company) == "free"
    assert {"company": company.id, "from": "pro", "to": "free"} in report.plans_changed
    # The repair is recorded like a webhook, marked as coming from reconciliation.
    event = await db.scalar(
        select(BillingWebhookEvent).where(BillingWebhookEvent.event_id.like(f"rcn_{sub_id}_%"))
    )
    assert event is not None and event.outcome == "applied" and event.payload["source"] == "reconcile"


async def test_a_dry_run_reports_the_same_repair_and_changes_nothing(db):
    sub_id = "sub_reconcile0000000000000002"
    company, checkout = await subscribed(db, "dry-run.com", sub_id, T0)
    reader = DictReader()
    reader.put(snapshot(company, checkout, sub_id, status="canceled"), T0 + timedelta(hours=1))

    report = await reconcile(db, reader, apply=False)

    assert [a["subscription"] for a in report.applied] == [sub_id]
    assert (await local(db, sub_id)).status == "active"
    assert await plan_of(db, company) == "pro"
    assert (
        await db.scalar(select(BillingWebhookEvent).where(BillingWebhookEvent.event_id.like("rcn_%"))) is None
    )


async def test_a_second_run_changes_nothing(db):
    sub_id = "sub_reconcile0000000000000003"
    company, checkout = await subscribed(db, "second-run.com", sub_id, T0)
    reader = DictReader()
    reader.put(snapshot(company, checkout, sub_id, status="past_due"), T0 + timedelta(hours=1))

    first = await reconcile(db, reader, apply=True)
    second = await reconcile(db, reader, apply=True)

    assert len(first.applied) == 1
    assert second.applied == [] and second.plans_changed == []
    assert not second.needs_attention


async def test_provider_state_older_than_ours_is_reported_not_applied(db):
    sub_id = "sub_reconcile0000000000000004"
    company, checkout = await subscribed(db, "older.com", sub_id, T0)
    reader = DictReader()
    reader.put(snapshot(company, checkout, sub_id, status="canceled"), T0 - timedelta(hours=1))

    report = await reconcile(db, reader, apply=True)

    assert report.applied == []
    assert report.remote_older == [sub_id]
    assert report.needs_attention
    assert (await local(db, sub_id)).status == "active"


async def test_a_subscription_the_provider_does_not_know_is_reported_and_kept(db):
    sub_id = "sub_reconcile0000000000000005"
    company, _ = await subscribed(db, "unknown-remote.com", sub_id, T0)

    report = await reconcile(db, DictReader(), apply=True)

    assert report.remote_missing == [sub_id]
    assert report.needs_attention
    assert (await local(db, sub_id)).status == "active"
    assert await plan_of(db, company) == "pro"


async def test_a_paid_checkout_whose_subscription_never_arrived_is_recovered(db):
    sub_id = "sub_reconcile0000000000000006"
    transaction_id = "txn_reconcile0000000000000006"
    company, checkout = await company_with_checkout(
        db,
        "missed-created.com",
        provider_transaction_id=transaction_id,
        created_at=datetime.now(UTC) - timedelta(hours=1),
    )
    await db.commit()
    reader = DictReader()
    reader.put(snapshot(company, checkout, sub_id), datetime.now(UTC) - timedelta(minutes=50))
    reader.transactions[transaction_id] = RemoteTransaction(
        id=transaction_id, status="completed", subscription_id=sub_id, raw={}
    )

    report = await reconcile(db, reader, apply=True)

    assert [(a["subscription"], a["reason"]) for a in report.applied] == [(sub_id, "missed_created")]
    assert (await local(db, sub_id)).company_id == company.id
    assert await plan_of(db, company) == "pro"
    await db.refresh(checkout)
    assert checkout.status == "completed"


async def test_a_checkout_that_is_still_young_or_unpaid_is_left_alone(db):
    company, _ = await company_with_checkout(
        db, "young-checkout.com", provider_transaction_id="txn_reconcile0000000000000007"
    )
    _, old = await company_with_checkout(
        db,
        "unpaid-checkout.com",
        provider_transaction_id="txn_reconcile0000000000000008",
        created_at=datetime.now(UTC) - timedelta(hours=1),
    )
    await db.commit()
    reader = DictReader()
    reader.transactions["txn_reconcile0000000000000008"] = RemoteTransaction(
        id="txn_reconcile0000000000000008", status="ready", subscription_id=None, raw={}
    )

    report = await reconcile(db, reader, apply=True)

    assert report.checked_checkouts == 1
    assert report.applied == []
    assert await plan_of(db, company) == "free"


async def test_the_fake_reader_repairs_a_row_that_drifted_from_the_last_event(db):
    sub_id = "sub_reconcile0000000000000009"
    company, _ = await subscribed(db, "drifted.com", sub_id, T0)
    await db.execute(
        update(BillingSubscription)
        .where(BillingSubscription.provider_subscription_id == sub_id)
        .values(status="paused")
    )
    await db.execute(update(Company).where(Company.id == company.id).values(plan="free"))
    await db.commit()

    report = await reconcile(db, FakeReader(db), apply=True)

    assert [a["subscription"] for a in report.applied] == [sub_id]
    assert (await local(db, sub_id)).status == "active"
    assert await plan_of(db, company) == "pro"


async def test_a_company_with_two_live_subscriptions_is_reported(db):
    company, checkout = await subscribed(db, "two-live.com", "sub_reconcile0000000000000010", T0)
    assert (
        await deliver(
            db,
            "subscription.created",
            snapshot(company, checkout, "sub_reconcile0000000000000011", plan="business"),
            T0,
        )
        == "applied"
    )
    await db.commit()
    reader = DictReader()
    for sub_id, plan in (
        ("sub_reconcile0000000000000010", "pro"),
        ("sub_reconcile0000000000000011", "business"),
    ):
        reader.put(snapshot(company, checkout, sub_id, plan=plan), T0)

    report = await reconcile(db, reader, apply=True)

    assert report.applied == []
    assert report.multiple_live == [company.id]
    assert report.needs_attention


async def test_a_repair_that_did_not_apply_is_reported_and_tried_again_on_the_next_run(db):
    sub_id = "sub_reconcile0000000000000009"
    company, checkout = await subscribed(db, "retry-repair.com", sub_id, T0)
    data = snapshot(company, checkout, sub_id, status="active")
    data["items"][0]["price"]["id"] = "pri_not_configured_yet"  # a price this deployment does not know
    reader = DictReader()
    reader.put(data, T0 + timedelta(hours=1))

    now = datetime.now(UTC)
    first = await reconcile(db, reader, apply=True, now=now)
    too_soon = await reconcile(db, reader, apply=True, now=now + timedelta(hours=1))
    second = await reconcile(db, reader, apply=True, now=now + timedelta(days=1))

    assert [a["outcome"] for a in first.failed] == ["unmatched"]
    assert first.applied == []
    assert first.needs_attention
    # Not tried again within the hour (it would only add rows), and still reported.
    assert [a["outcome"] for a in too_soon.failed] == ["duplicate"]
    # A day later it is tried again, under a new attempt id, not "duplicate" for ever.
    assert [a["outcome"] for a in second.failed] == ["unmatched"]
    ids = (
        await db.scalars(
            select(BillingWebhookEvent.event_id).where(BillingWebhookEvent.event_id.like("rcn_%"))
        )
    ).all()
    assert len(ids) == 2 and any(i.endswith("_r1") for i in ids)
    assert second.unmatched_webhooks == 0  # reconcile's own attempts are not lost provider webhooks


async def test_a_subscription_that_cannot_be_read_is_not_reported_as_missing(db):
    sub_id = "sub_reconcile0000000000000010"
    await subscribed(db, "unreadable.com", sub_id, T0)
    reader = DictReader()
    reader.unparseable = [sub_id]  # the provider has it, but its data could not be read

    report = await reconcile(db, reader, apply=True)

    assert report.unparseable == [sub_id]
    assert report.remote_missing == []
    assert report.needs_attention
