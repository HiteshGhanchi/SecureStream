"""Webhook payloads, parsed into the few fields billing uses. Unknown fields are ignored, so new
fields from the provider never break parsing. Shapes follow Paddle's API v1 entities:
https://developer.paddle.com/webhooks/about/how-webhooks-work
"""

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class _Model(BaseModel):
    model_config = ConfigDict(extra="ignore")


class WebhookEnvelope(_Model):
    event_id: str = Field(min_length=1, max_length=64)
    event_type: str = Field(min_length=1, max_length=64)
    occurred_at: datetime
    notification_id: str | None = None
    data: dict[str, Any]


class Period(_Model):
    starts_at: datetime
    ends_at: datetime


class ScheduledChange(_Model):
    action: str  # cancel, pause or resume
    effective_at: datetime


class PriceRef(_Model):
    id: str
    product_id: str


class SubscriptionItem(_Model):
    price: PriceRef


class SubscriptionSnapshot(_Model):
    id: str
    status: str
    customer_id: str
    currency_code: str = Field(min_length=3, max_length=3)
    items: list[SubscriptionItem] = Field(min_length=1)
    current_billing_period: Period | None = None
    next_billed_at: datetime | None = None
    scheduled_change: ScheduledChange | None = None
    paused_at: datetime | None = None
    canceled_at: datetime | None = None
    custom_data: dict[str, Any] | None = None
    # Only on subscription.created: the checkout transaction that created it.
    transaction_id: str | None = None


class Totals(_Model):
    # Strings in the currency's lowest denomination (cents for USD).
    subtotal: str
    tax: str
    grand_total: str


class TransactionDetails(_Model):
    totals: Totals


class TransactionSnapshot(_Model):
    id: str
    status: str
    customer_id: str | None = None
    subscription_id: str | None = None
    currency_code: str = Field(min_length=3, max_length=3)
    details: TransactionDetails
    invoice_number: str | None = None
    billed_at: datetime | None = None
    custom_data: dict[str, Any] | None = None


SUBSCRIPTION_EVENTS = {
    "subscription.created",
    "subscription.updated",
    "subscription.activated",
    "subscription.trialing",
    "subscription.past_due",
    "subscription.paused",
    "subscription.resumed",
    "subscription.canceled",
}
TRANSACTION_EVENTS = {"transaction.completed"}
