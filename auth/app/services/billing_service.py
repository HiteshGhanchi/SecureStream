"""Billing state from the payment provider's webhooks (F10, ADR 0010).

Webhooks are the only source of truth: plan changes and cancellations requested through the API
take effect when their webhook arrives. Each event is stored by id in the same transaction as its
effect (a redelivered event changes nothing), and a subscription snapshot older than the last one
applied is ignored (events can arrive out of order). A subscription is tied to a company only
through a checkout auth itself opened, so an event can never move another company's plan.
"""

import logging
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.billing.events import (
    SUBSCRIPTION_EVENTS,
    TRANSACTION_EVENTS,
    SubscriptionSnapshot,
    TransactionSnapshot,
    WebhookEnvelope,
)
from app.core.config import settings
from app.models.db_models import (
    SUBSCRIPTION_STATUSES,
    BillingCheckout,
    BillingCustomer,
    BillingSubscription,
    BillingTransaction,
    BillingWebhookEvent,
    Company,
    Plan,
)

logger = logging.getLogger(__name__)

PROVIDER = "paddle"  # the fake provider speaks Paddle's format, so its events are stored the same way
# Statuses that keep the paid plan. past_due keeps it while the provider retries the payment
# (Paddle's recommendation); paused and canceled fall back to Free.
ENTITLED_STATUSES = ("trialing", "active", "past_due")
# Product ids the fake provider uses: pro_fake_<plan>.
FAKE_PRODUCT_PREFIX = "pro_fake_"


def plan_for_product(product_id: str) -> str | None:
    """Which plan a provider product sells (products are stable; prices change)."""
    if product_id in settings.paddle_product_ids:
        return settings.paddle_product_ids[product_id]
    if settings.billing_provider == "fake" and product_id.startswith(FAKE_PRODUCT_PREFIX):
        plan = product_id.removeprefix(FAKE_PRODUCT_PREFIX)
        return plan if plan in ("pro", "business") else None
    return None


async def _store_event(db: AsyncSession, envelope: WebhookEnvelope, payload: dict[str, Any]) -> int | None:
    """Record the event; None if it was already recorded (a redelivery)."""
    result = await db.execute(
        insert(BillingWebhookEvent)
        .values(
            provider=PROVIDER,
            event_id=envelope.event_id,
            event_type=envelope.event_type,
            occurred_at=envelope.occurred_at,
            outcome="applied",
            payload=payload,
        )
        .on_conflict_do_nothing(constraint="uq_billing_webhook_event")
        .returning(BillingWebhookEvent.id)
    )
    return result.scalar_one_or_none()


async def _company_from_checkout(db: AsyncSession, custom_data: dict[str, Any] | None) -> int | None:
    """The company of the checkout named in custom data, if the claimed company matches it."""
    data = custom_data or {}
    checkout_id = data.get("ss_checkout_id")
    if not isinstance(checkout_id, str):
        return None
    checkout = await db.get(BillingCheckout, checkout_id)
    if checkout is None or str(checkout.company_id) != str(data.get("ss_company_id")):
        return None
    return checkout.company_id


async def recompute_company_plan(db: AsyncSession, company_id: int) -> str:
    """Set the company's effective plan from its live subscriptions (the best plan wins)."""
    best = await db.scalar(
        select(Plan.id)
        .join(BillingSubscription, BillingSubscription.plan_id == Plan.id)
        .where(
            BillingSubscription.company_id == company_id, BillingSubscription.status.in_(ENTITLED_STATUSES)
        )
        .order_by(Plan.rank.desc())
        .limit(1)
    )
    company = await db.get(Company, company_id)
    plan = best or "free"
    if company is not None and company.plan != plan:
        logger.info("Company %s plan %s -> %s", company_id, company.plan, plan)
        company.plan = plan
    return plan


async def _apply_subscription(db: AsyncSession, envelope: WebhookEnvelope) -> tuple[str, int | None]:
    snapshot = SubscriptionSnapshot.model_validate(envelope.data)
    if snapshot.status not in SUBSCRIPTION_STATUSES:
        return "ignored", None
    plan = plan_for_product(snapshot.items[0].price.product_id)
    if plan is None:
        logger.warning("Subscription %s sells an unknown product", snapshot.id)
        return "unmatched", None

    existing = await db.scalar(
        select(BillingSubscription)
        .where(BillingSubscription.provider_subscription_id == snapshot.id)
        .with_for_update()
    )
    if existing is not None:
        company_id = existing.company_id
        if envelope.occurred_at < existing.last_event_at:
            return "stale", company_id
        subscription = existing
    else:
        found = await _company_from_checkout(db, snapshot.custom_data)
        if found is None:
            return "unmatched", None
        company_id = found
        subscription = BillingSubscription(
            company_id=company_id, provider=PROVIDER, provider_subscription_id=snapshot.id
        )
        db.add(subscription)

    period = snapshot.current_billing_period
    change = snapshot.scheduled_change
    subscription.provider_customer_id = snapshot.customer_id
    subscription.plan_id = plan
    subscription.status = snapshot.status
    subscription.currency_code = snapshot.currency_code
    subscription.current_period_starts_at = period.starts_at if period else None
    subscription.current_period_ends_at = period.ends_at if period else None
    subscription.next_billed_at = snapshot.next_billed_at
    subscription.scheduled_change_action = change.action if change else None
    subscription.scheduled_change_at = change.effective_at if change else None
    subscription.canceled_at = snapshot.canceled_at
    subscription.paused_at = snapshot.paused_at
    subscription.last_event_at = envelope.occurred_at
    subscription.updated_at = datetime.now(UTC)

    await db.execute(
        insert(BillingCustomer)
        .values(company_id=company_id, provider=PROVIDER, provider_customer_id=snapshot.customer_id)
        .on_conflict_do_nothing()
    )
    checkout_id = (snapshot.custom_data or {}).get("ss_checkout_id")
    if isinstance(checkout_id, str):
        checkout = await db.get(BillingCheckout, checkout_id)
        if checkout is not None and checkout.company_id == company_id and checkout.status == "open":
            checkout.status = "completed"
            checkout.completed_at = envelope.occurred_at
    await db.flush()
    await recompute_company_plan(db, company_id)
    return "applied", company_id


async def _apply_transaction(db: AsyncSession, envelope: WebhookEnvelope) -> tuple[str, int | None]:
    snapshot = TransactionSnapshot.model_validate(envelope.data)
    company_id: int | None = None
    if snapshot.subscription_id:
        company_id = await db.scalar(
            select(BillingSubscription.company_id).where(
                BillingSubscription.provider_subscription_id == snapshot.subscription_id
            )
        )
    if company_id is None:
        company_id = await _company_from_checkout(db, snapshot.custom_data)
    if company_id is None:
        return "unmatched", None
    totals = snapshot.details.totals
    await db.execute(
        insert(BillingTransaction)
        .values(
            company_id=company_id,
            provider=PROVIDER,
            provider_transaction_id=snapshot.id,
            provider_subscription_id=snapshot.subscription_id,
            status=snapshot.status,
            currency_code=snapshot.currency_code,
            subtotal=int(totals.subtotal),
            tax=int(totals.tax),
            total=int(totals.grand_total),
            invoice_number=snapshot.invoice_number,
            billed_at=snapshot.billed_at,
            occurred_at=envelope.occurred_at,
        )
        .on_conflict_do_nothing(index_elements=["provider_transaction_id"])
    )
    return "applied", company_id


async def apply_webhook(db: AsyncSession, envelope: WebhookEnvelope, payload: dict[str, Any]) -> str:
    """Apply one verified webhook. Returns applied, duplicate, stale, unmatched or ignored.

    The caller commits; on an unexpected error it rolls back and answers 500, so the provider
    retries. Unmatched and unknown events are stored and acknowledged, so they are not retried.
    """
    event_row_id = await _store_event(db, envelope, payload)
    if event_row_id is None:
        return "duplicate"
    try:
        if envelope.event_type in SUBSCRIPTION_EVENTS:
            outcome, company_id = await _apply_subscription(db, envelope)
        elif envelope.event_type in TRANSACTION_EVENTS:
            outcome, company_id = await _apply_transaction(db, envelope)
        else:
            outcome, company_id = "ignored", None
    except ValidationError:
        logger.warning("Webhook %s (%s) has an unexpected shape", envelope.event_id, envelope.event_type)
        outcome, company_id = "unmatched", None
    event = await db.get(BillingWebhookEvent, event_row_id)
    if event is not None:
        event.outcome = outcome
        event.company_id = company_id
    await db.flush()
    logger.info("Webhook %s %s: %s (company %s)", envelope.event_id, envelope.event_type, outcome, company_id)
    return outcome


# --- Actions requested by the company (admins). They ask the provider; the effect arrives as a
# webhook. ---

PAID_PLANS = ("pro", "business")
# A checkout started this recently is reused instead of opening a second one (double clicks,
# a second tab), so one company cannot end up with two subscriptions by accident.
CHECKOUT_REUSE_MINUTES = 30


class BillingError(Exception):
    """A billing request that breaks a rule. `status` is the HTTP status to answer with."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


async def live_subscriptions(db: AsyncSession, company_id: int) -> list[BillingSubscription]:
    """Subscriptions that are not canceled (paused ones included: they can be resumed)."""
    rows = await db.scalars(
        select(BillingSubscription)
        .where(BillingSubscription.company_id == company_id, BillingSubscription.status != "canceled")
        .order_by(BillingSubscription.created_at.desc())
    )
    return list(rows)


async def current_subscription(db: AsyncSession, company_id: int) -> BillingSubscription | None:
    subs = await live_subscriptions(db, company_id)
    if not subs:
        return None
    ranks = {p.id: p.rank for p in await db.scalars(select(Plan))}
    return max(subs, key=lambda s: (s.status in ENTITLED_STATUSES, ranks.get(s.plan_id, 0)))


def _iso(moment: datetime | None) -> str | None:
    return moment.isoformat() if moment else None


def subscription_view(sub: BillingSubscription) -> dict[str, Any]:
    return {
        "plan": sub.plan_id,
        "status": sub.status,
        "currency_code": sub.currency_code,
        "current_period_starts_at": _iso(sub.current_period_starts_at),
        "current_period_ends_at": _iso(sub.current_period_ends_at),
        "next_billed_at": _iso(sub.next_billed_at),
        "scheduled_change": (
            {"action": sub.scheduled_change_action, "effective_at": _iso(sub.scheduled_change_at)}
            if sub.scheduled_change_action
            else None
        ),
    }


def _require_paid_plan(plan: str) -> None:
    if plan not in PAID_PLANS:
        raise BillingError(400, "invalid_plan", "Choose the Pro or Business plan")


async def _customer_id(db: AsyncSession, company_id: int) -> str | None:
    return await db.scalar(
        select(BillingCustomer.provider_customer_id).where(BillingCustomer.company_id == company_id)
    )


async def create_checkout(
    db: AsyncSession, provider: Any, price_id: str, company: Company, user_id: int, plan: str
) -> BillingCheckout:
    _require_paid_plan(plan)
    if await live_subscriptions(db, company.id):
        raise BillingError(
            409, "already_subscribed", "You already have a subscription; change its plan instead"
        )
    since = datetime.now(UTC) - timedelta(minutes=CHECKOUT_REUSE_MINUTES)
    recent = await db.scalar(
        select(BillingCheckout).where(
            BillingCheckout.company_id == company.id,
            BillingCheckout.plan_id == plan,
            BillingCheckout.status == "open",
            BillingCheckout.provider_transaction_id.is_not(None),
            BillingCheckout.created_at >= since,
        )
    )
    if recent is not None:
        return recent
    checkout = BillingCheckout(
        id=str(uuid.uuid4()), company_id=company.id, created_by=user_id, plan_id=plan, provider=provider.name
    )
    db.add(checkout)
    await db.flush()
    session = await provider.create_checkout(
        company_id=company.id,
        checkout_id=checkout.id,
        price_id=price_id,
        customer_id=await _customer_id(db, company.id),
    )
    checkout.provider_transaction_id = session.transaction_id
    await db.flush()
    return checkout


async def _changeable(db: AsyncSession, company_id: int) -> BillingSubscription:
    sub = await current_subscription(db, company_id)
    if sub is None:
        raise BillingError(404, "no_subscription", "There is no subscription to change")
    if sub.status == "past_due":
        raise BillingError(409, "past_due", "Update the payment method before changing the plan")
    return sub


async def change_plan(db: AsyncSession, provider: Any, price_id: str, company_id: int, plan: str) -> None:
    sub = await _changeable(db, company_id)
    if plan == "free":
        await provider.cancel(sub)
        return
    _require_paid_plan(plan)
    if sub.scheduled_change_action:
        raise BillingError(409, "scheduled_change", "Keep your plan first: a cancellation is scheduled")
    if sub.plan_id == plan:
        raise BillingError(409, "same_plan", "You are already on this plan")
    await provider.change_plan(sub, price_id)


async def preview_change(db: AsyncSession, provider: Any, price_id: str, company_id: int, plan: str) -> Any:
    _require_paid_plan(plan)
    return await provider.preview_change(await _changeable(db, company_id), price_id)


async def cancel(db: AsyncSession, provider: Any, company_id: int) -> None:
    sub = await _changeable(db, company_id)
    if sub.scheduled_change_action == "cancel":
        return
    await provider.cancel(sub)


async def keep(db: AsyncSession, provider: Any, company_id: int) -> None:
    sub = await current_subscription(db, company_id)
    if sub is None or not sub.scheduled_change_action:
        raise BillingError(409, "nothing_scheduled", "No change is scheduled")
    await provider.remove_scheduled_change(sub)


async def list_invoices(db: AsyncSession, company_id: int) -> list[BillingTransaction]:
    rows = await db.scalars(
        select(BillingTransaction)
        .where(BillingTransaction.company_id == company_id)
        .order_by(BillingTransaction.billed_at.desc().nulls_last(), BillingTransaction.id.desc())
        .limit(100)
    )
    return list(rows)


async def invoice_pdf(db: AsyncSession, provider: Any, company_id: int, transaction_id: str) -> str | None:
    row = await db.scalar(
        select(BillingTransaction.id).where(
            BillingTransaction.company_id == company_id,
            BillingTransaction.provider_transaction_id == transaction_id,
        )
    )
    if row is None:
        raise BillingError(404, "not_found", "Invoice not found")
    url: str | None = await provider.invoice_pdf_url(transaction_id)
    return url


async def portal(db: AsyncSession, provider: Any, company_id: int) -> Any:
    customer = await _customer_id(db, company_id)
    if customer is None:
        raise BillingError(404, "no_customer", "There is no billing account yet")
    subs = [s.provider_subscription_id for s in await live_subscriptions(db, company_id)]
    return await provider.portal_links(customer, subs)


def invoice_view(row: BillingTransaction) -> dict[str, Any]:
    return {
        "id": row.provider_transaction_id,
        "invoice_number": row.invoice_number,
        "status": row.status,
        "currency_code": row.currency_code,
        "subtotal": row.subtotal,
        "tax": row.tax,
        "total": row.total,
        "billed_at": _iso(row.billed_at),
    }
