"""Billing state from the payment provider's webhooks (F10, ADR 0010).

Webhooks are the only source of truth: plan changes and cancellations requested through the API
take effect when their webhook arrives. Each event is stored by id in the same transaction as its
effect (a redelivered event changes nothing), and a subscription snapshot older than the last one
applied is ignored (events can arrive out of order). A subscription is tied to a company only
through a checkout auth itself opened, so an event can never move another company's plan.
"""

import logging
from datetime import UTC, datetime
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
