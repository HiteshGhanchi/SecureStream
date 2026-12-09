"""The payment provider interface. Billing code depends only on this, so Paddle can be replaced,
and the fake provider stands in for it in development and tests (ADR 0006, ADR 0010)."""

from dataclasses import dataclass
from datetime import datetime
from typing import Protocol

from app.models.db_models import BillingSubscription


class BillingProviderError(Exception):
    """The provider refused or failed. `retryable` when trying again later may work; `status` is the
    provider's HTTP status when it answered."""

    def __init__(self, code: str, message: str, retryable: bool = False, status: int | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.retryable = retryable
        self.status = status


@dataclass(frozen=True)
class CheckoutSession:
    transaction_id: str


@dataclass(frozen=True)
class ChangePreview:
    immediate_total: int  # minor units, charged (or credited, if negative) now
    next_total: int  # minor units, at the next renewal
    currency_code: str
    next_billed_at: datetime | None


@dataclass(frozen=True)
class PortalLinks:
    overview: str
    update_payment_method: str | None


class BillingProvider(Protocol):
    name: str

    async def create_checkout(
        self, *, company_id: int, checkout_id: str, price_id: str, customer_id: str | None
    ) -> CheckoutSession: ...

    async def preview_change(self, subscription: BillingSubscription, price_id: str) -> ChangePreview: ...

    async def change_plan(self, subscription: BillingSubscription, price_id: str) -> None: ...

    async def cancel(self, subscription: BillingSubscription, *, immediately: bool = False) -> None:
        """Cancel at the end of the current billing period, or now."""
        ...

    async def resume(self, subscription: BillingSubscription) -> None: ...

    async def remove_scheduled_change(self, subscription: BillingSubscription) -> None: ...

    async def invoice_pdf_url(self, transaction_id: str) -> str | None: ...

    async def portal_links(self, customer_id: str, subscription_ids: list[str]) -> PortalLinks: ...
