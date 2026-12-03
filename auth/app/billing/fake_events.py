"""Paddle-shaped webhook events, built locally. The fake provider, the webhook simulator and the
tests all send these through the real signature check and parser, so the code path is the same
as with Paddle. Field names follow Paddle's API v1 subscription and transaction entities."""

import secrets
import string
from datetime import UTC, datetime, timedelta
from typing import Any

_ALPHABET = string.ascii_lowercase + string.digits


def new_id(prefix: str) -> str:
    """An id in Paddle's format: prefix, underscore, 26 lowercase letters and digits."""
    return f"{prefix}_" + "".join(secrets.choice(_ALPHABET) for _ in range(26))


def product_id(plan: str) -> str:
    return f"pro_fake_{plan}"


def price_id(plan: str) -> str:
    return f"pri_fake_{plan}"


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat().replace("+00:00", "Z")


def envelope(event_type: str, data: dict[str, Any], occurred_at: datetime | None = None) -> dict[str, Any]:
    return {
        "event_id": new_id("evt"),
        "event_type": event_type,
        "occurred_at": _iso(occurred_at or datetime.now(UTC)),
        "notification_id": new_id("ntf"),
        "data": data,
    }


def subscription(
    *,
    subscription_id: str,
    customer_id: str,
    plan: str,
    status: str,
    company_id: int,
    checkout_id: str,
    period_start: datetime,
    amount_cents: int,
    currency: str = "USD",
    scheduled_change: dict[str, Any] | None = None,
    transaction_id: str | None = None,
) -> dict[str, Any]:
    """A subscription entity as Paddle sends it."""
    period_end = period_start + timedelta(days=30)
    live = status in ("active", "trialing", "past_due")
    data: dict[str, Any] = {
        "id": subscription_id,
        "status": status,
        "customer_id": customer_id,
        "address_id": new_id("add"),
        "business_id": None,
        "currency_code": currency,
        "created_at": _iso(period_start),
        "updated_at": _iso(datetime.now(UTC)),
        "started_at": _iso(period_start),
        "first_billed_at": _iso(period_start),
        "next_billed_at": _iso(period_end) if live and not scheduled_change else None,
        "paused_at": _iso(datetime.now(UTC)) if status == "paused" else None,
        "canceled_at": _iso(datetime.now(UTC)) if status == "canceled" else None,
        "collection_mode": "automatic",
        "billing_details": None,
        "current_billing_period": (
            {"starts_at": _iso(period_start), "ends_at": _iso(period_end)} if live else None
        ),
        "billing_cycle": {"frequency": 1, "interval": "month"},
        "scheduled_change": scheduled_change,
        "items": [
            {
                "status": "active",
                "quantity": 1,
                "recurring": True,
                "price": {
                    "id": price_id(plan),
                    "product_id": product_id(plan),
                    "unit_price": {"amount": str(amount_cents), "currency_code": currency},
                },
            }
        ],
        # Paddle copies a checkout's custom data onto the subscription it creates.
        "custom_data": {"ss_company_id": str(company_id), "ss_checkout_id": checkout_id},
        "discount": None,
    }
    if transaction_id is not None:
        data["transaction_id"] = transaction_id
    return data


def transaction(
    *,
    transaction_id: str,
    subscription_id: str | None,
    customer_id: str,
    company_id: int,
    checkout_id: str,
    plan: str,
    amount_cents: int,
    tax_rate: float = 0.2,
    currency: str = "USD",
    status: str = "completed",
) -> dict[str, Any]:
    """A completed transaction (an invoice) as Paddle sends it. Totals are strings in minor units."""
    tax = round(amount_cents * tax_rate)
    now = _iso(datetime.now(UTC))
    return {
        "id": transaction_id,
        "status": status,
        "customer_id": customer_id,
        "subscription_id": subscription_id,
        "currency_code": currency,
        "invoice_number": f"SIM-{secrets.randbelow(900000) + 100000}",
        "billed_at": now,
        "created_at": now,
        "updated_at": now,
        "custom_data": {"ss_company_id": str(company_id), "ss_checkout_id": checkout_id},
        "items": [{"price_id": price_id(plan), "quantity": 1}],
        "details": {
            "totals": {
                "subtotal": str(amount_cents),
                "tax": str(tax),
                "discount": "0",
                "total": str(amount_cents + tax),
                "grand_total": str(amount_cents + tax),
                "currency_code": currency,
            }
        },
    }
