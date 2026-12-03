"""A stand-in for Paddle in development and tests. It keeps no state of its own: actions are
answered by building Paddle-shaped events from the subscription auth already stores and delivering
them, signed with the real webhook secret, to the real webhook endpoint. No money and no network
beyond that endpoint."""

import json
import logging
import time
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

import httpx

from app.billing import fake_events
from app.billing.provider import BillingProviderError, ChangePreview, CheckoutSession, PortalLinks
from app.billing.signature import sign
from app.core.config import settings
from app.core.observability import request_id_var
from app.models.db_models import BillingSubscription

logger = logging.getLogger(__name__)

# The placeholder list prices seeded in the plans table (USD cents).
FAKE_AMOUNTS = {"pro": 4900, "business": 19900}


class WebhookSender(Protocol):
    async def send(self, event: dict[str, Any]) -> None: ...


class HttpWebhookSender:
    """POST a signed event to the webhook endpoint (through the gateway in compose)."""

    def __init__(self, url: str, secret: str, transport: httpx.AsyncBaseTransport | None = None) -> None:
        self.url = url
        self.secret = secret
        self.transport = transport

    async def send(self, event: dict[str, Any]) -> None:
        body = json.dumps(event).encode()
        headers = {
            "Paddle-Signature": sign(body, self.secret, int(time.time())),
            "Content-Type": "application/json",
        }
        # The webhook a simulated checkout causes shares the request id of the call that caused it.
        request_id = request_id_var.get()
        if request_id:
            headers["X-Request-Id"] = request_id
        try:
            async with httpx.AsyncClient(transport=self.transport, timeout=10) as client:
                response = await client.post(self.url, content=body, headers=headers)
        except httpx.HTTPError as e:
            raise BillingProviderError(
                "webhook_failed", f"Simulated webhook could not be delivered: {e}", True
            ) from e
        if response.status_code != 200:
            raise BillingProviderError(
                "webhook_failed", f"Simulated webhook answered {response.status_code}", True
            )


def plan_of_price(price_id: str) -> str:
    return price_id.removeprefix("pri_fake_")


class FakeProvider:
    name = "fake"

    def __init__(self, sender: WebhookSender) -> None:
        self.sender = sender

    def _subscription_event(
        self,
        subscription: BillingSubscription,
        event_type: str,
        *,
        plan: str | None = None,
        status: str | None = None,
        scheduled_change: dict[str, Any] | None = None,
        checkout_id: str = "",
    ) -> dict[str, Any]:
        plan = plan or subscription.plan_id
        data = fake_events.subscription(
            subscription_id=subscription.provider_subscription_id,
            customer_id=subscription.provider_customer_id,
            plan=plan,
            status=status or subscription.status,
            company_id=subscription.company_id,
            checkout_id=checkout_id,
            period_start=subscription.current_period_starts_at or datetime.now(UTC),
            amount_cents=FAKE_AMOUNTS.get(plan, 0),
            currency=subscription.currency_code,
            scheduled_change=scheduled_change,
        )
        return fake_events.envelope(event_type, data)

    async def create_checkout(
        self, *, company_id: int, checkout_id: str, price_id: str, customer_id: str | None
    ) -> CheckoutSession:
        # Nothing to call: the app shows a simulated checkout, then completes it through
        # POST /auth/billing/dev/checkouts/{transaction_id}/complete.
        return CheckoutSession(transaction_id=fake_events.new_id("txn"))

    async def complete_checkout(
        self, *, company_id: int, checkout_id: str, plan: str, transaction_id: str, customer_id: str | None
    ) -> None:
        """What Paddle sends after a successful first payment: subscription.created, then the invoice."""
        subscription_id = fake_events.new_id("sub")
        customer = customer_id or fake_events.new_id("ctm")
        data = fake_events.subscription(
            subscription_id=subscription_id,
            customer_id=customer,
            plan=plan,
            status="active",
            company_id=company_id,
            checkout_id=checkout_id,
            period_start=datetime.now(UTC),
            amount_cents=FAKE_AMOUNTS[plan],
            transaction_id=transaction_id,
        )
        await self.sender.send(fake_events.envelope("subscription.created", data))
        invoice = fake_events.transaction(
            transaction_id=transaction_id,
            subscription_id=subscription_id,
            customer_id=customer,
            company_id=company_id,
            checkout_id=checkout_id,
            plan=plan,
            amount_cents=FAKE_AMOUNTS[plan],
        )
        await self.sender.send(fake_events.envelope("transaction.completed", invoice))

    async def preview_change(self, subscription: BillingSubscription, price_id: str) -> ChangePreview:
        new_amount = FAKE_AMOUNTS.get(plan_of_price(price_id), 0)
        old_amount = FAKE_AMOUNTS.get(subscription.plan_id, 0)
        start, end = subscription.current_period_starts_at, subscription.current_period_ends_at
        remaining = 1.0
        if start and end and end > start:
            remaining = max(0.0, min(1.0, (end - datetime.now(UTC)) / (end - start)))
        return ChangePreview(
            immediate_total=round((new_amount - old_amount) * remaining),
            next_total=new_amount,
            currency_code=subscription.currency_code,
            next_billed_at=subscription.next_billed_at,
        )

    async def change_plan(self, subscription: BillingSubscription, price_id: str) -> None:
        plan = plan_of_price(price_id)
        await self.sender.send(self._subscription_event(subscription, "subscription.updated", plan=plan))

    async def cancel(self, subscription: BillingSubscription, *, immediately: bool = False) -> None:
        if immediately:
            await self.sender.send(
                self._subscription_event(subscription, "subscription.canceled", status="canceled")
            )
            return
        ends = subscription.current_period_ends_at or datetime.now(UTC) + timedelta(days=30)
        change = {
            "action": "cancel",
            "effective_at": ends.isoformat().replace("+00:00", "Z"),
            "resume_at": None,
        }
        await self.sender.send(
            self._subscription_event(subscription, "subscription.updated", scheduled_change=change)
        )

    async def resume(self, subscription: BillingSubscription) -> None:
        await self.sender.send(
            self._subscription_event(subscription, "subscription.resumed", status="active")
        )

    async def remove_scheduled_change(self, subscription: BillingSubscription) -> None:
        await self.sender.send(self._subscription_event(subscription, "subscription.updated"))

    async def invoice_pdf_url(self, transaction_id: str) -> str | None:
        return None  # no PDFs in simulated mode

    async def portal_links(self, customer_id: str, subscription_ids: list[str]) -> PortalLinks:
        page = f"{settings.public_app_url.rstrip('/')}/admin/plan?portal=simulated"
        return PortalLinks(overview=page, update_payment_method=page)

    async def simulate(self, subscription: BillingSubscription, scenario: str) -> None:
        """Dev and test only: what Paddle would send in other situations."""
        events = {
            "past_due": ("subscription.past_due", "past_due"),
            "recover": ("subscription.updated", "active"),
            "pause": ("subscription.paused", "paused"),
            "resume": ("subscription.resumed", "active"),
            "cancel_now": ("subscription.canceled", "canceled"),
        }
        if scenario not in events:
            raise BillingProviderError("unknown_scenario", f"Unknown scenario {scenario}")
        event_type, status = events[scenario]
        await self.sender.send(self._subscription_event(subscription, event_type, status=status))
