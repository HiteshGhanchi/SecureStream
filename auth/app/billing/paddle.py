"""Paddle Billing (API v1) over plain httpx. Sandbox only this round.

The official Python SDK uses synchronous `requests`, which would block the event loop; billing
needs a handful of endpoints, so they are called directly (ADR 0010). Sources:
- Authentication and versioning: https://developer.paddle.com/api-reference/about/authentication
- Create a transaction: https://developer.paddle.com/api-reference/transactions/create-transaction
- Update / preview a subscription: https://developer.paddle.com/api-reference/subscriptions/update-subscription
- Cancel a subscription: https://developer.paddle.com/api-reference/subscriptions/cancel-subscription
- Invoice PDF: https://developer.paddle.com/api-reference/transactions/get-transaction-invoice
- Customer portal sessions: https://developer.paddle.com/api-reference/customer-portals/create-customer-portal-session
"""

from datetime import datetime
from typing import Any

import httpx

from app.billing.provider import BillingProviderError, ChangePreview, CheckoutSession, PortalLinks
from app.models.db_models import BillingSubscription

SANDBOX_BASE_URL = "https://sandbox-api.paddle.com"


class PaddleProvider:
    name = "paddle"

    def __init__(
        self, api_key: str, timeout: float, transport: httpx.AsyncBaseTransport | None = None
    ) -> None:
        self._client = httpx.AsyncClient(
            base_url=SANDBOX_BASE_URL,
            timeout=timeout,
            transport=transport,
            headers={"Authorization": f"Bearer {api_key}", "Paddle-Version": "1"},
        )

    async def _call(
        self, method: str, path: str, json: dict[str, Any] | None = None, **kwargs: Any
    ) -> dict[str, Any]:
        try:
            response = await self._client.request(method, path, json=json, **kwargs)
        except httpx.TimeoutException as e:
            raise BillingProviderError(
                "provider_timeout", "Paddle did not answer in time", retryable=True
            ) from e
        except httpx.TransportError as e:
            raise BillingProviderError(
                "provider_unavailable", "Paddle could not be reached", retryable=True
            ) from e
        if response.status_code >= 500:
            raise BillingProviderError(
                "provider_unavailable", f"Paddle error {response.status_code}", retryable=True
            )
        body: dict[str, Any] = response.json() if response.content else {}
        if response.status_code >= 400:
            error = body.get("error") or {}
            raise BillingProviderError(
                str(error.get("code") or "provider_rejected"),
                str(error.get("detail") or f"Paddle refused the request ({response.status_code})"),
            )
        return body

    async def create_checkout(
        self, *, company_id: int, checkout_id: str, price_id: str, customer_id: str | None
    ) -> CheckoutSession:
        payload: dict[str, Any] = {
            "items": [{"price_id": price_id, "quantity": 1}],
            # Copied by Paddle onto the subscription this checkout creates and its transactions.
            "custom_data": {"ss_company_id": str(company_id), "ss_checkout_id": checkout_id},
        }
        if customer_id:
            payload["customer_id"] = customer_id
        body = await self._call("POST", "/transactions", payload)
        return CheckoutSession(transaction_id=body["data"]["id"])

    def _items(self, price_id: str) -> dict[str, Any]:
        # Paddle has no scheduled item change: changes apply now, with a prorated charge or credit.
        return {
            "items": [{"price_id": price_id, "quantity": 1}],
            "proration_billing_mode": "prorated_immediately",
        }

    async def preview_change(self, subscription: BillingSubscription, price_id: str) -> ChangePreview:
        body = await self._call(
            "PATCH", f"/subscriptions/{subscription.provider_subscription_id}/preview", self._items(price_id)
        )
        data = body["data"]
        immediate = (data.get("immediate_transaction") or {}).get("details", {}).get("totals", {})
        upcoming = (data.get("next_transaction") or {}).get("details", {}).get("totals", {})
        next_billed = data.get("next_billed_at")
        return ChangePreview(
            immediate_total=int(immediate.get("grand_total") or 0),
            next_total=int(upcoming.get("grand_total") or 0),
            currency_code=data.get("currency_code") or subscription.currency_code,
            next_billed_at=datetime.fromisoformat(next_billed.replace("Z", "+00:00"))
            if next_billed
            else None,
        )

    async def change_plan(self, subscription: BillingSubscription, price_id: str) -> None:
        await self._call(
            "PATCH", f"/subscriptions/{subscription.provider_subscription_id}", self._items(price_id)
        )

    async def cancel(self, subscription: BillingSubscription, *, immediately: bool = False) -> None:
        # Paused subscriptions can only be canceled immediately.
        await self._call(
            "POST",
            f"/subscriptions/{subscription.provider_subscription_id}/cancel",
            {"effective_from": "immediately" if immediately else "next_billing_period"},
        )

    async def resume(self, subscription: BillingSubscription) -> None:
        # https://developer.paddle.com/api-reference/subscriptions/resume-subscription
        await self._call(
            "POST",
            f"/subscriptions/{subscription.provider_subscription_id}/resume",
            {"effective_from": "immediately"},
        )

    async def remove_scheduled_change(self, subscription: BillingSubscription) -> None:
        await self._call(
            "PATCH", f"/subscriptions/{subscription.provider_subscription_id}", {"scheduled_change": None}
        )

    async def invoice_pdf_url(self, transaction_id: str) -> str | None:
        # The link expires within an hour, so it is fetched on demand and never stored.
        body = await self._call(
            "GET", f"/transactions/{transaction_id}/invoice", params={"disposition": "inline"}
        )
        return body.get("data", {}).get("url")

    async def portal_links(self, customer_id: str, subscription_ids: list[str]) -> PortalLinks:
        body = await self._call(
            "POST", f"/customers/{customer_id}/portal-sessions", {"subscription_ids": subscription_ids}
        )
        urls = body["data"]["urls"]
        subscriptions = urls.get("subscriptions") or []
        return PortalLinks(
            overview=urls["general"]["overview"],
            update_payment_method=subscriptions[0].get("update_subscription_payment_method")
            if subscriptions
            else None,
        )
