"""Plans and billing (F10, ADR 0010)."""

import json
import time
from typing import Annotated, Any, Literal, NoReturn

from fastapi import APIRouter, Depends, HTTPException, Path, Request
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.billing.events import WebhookEnvelope
from app.billing.fake import FakeProvider
from app.billing.provider import BillingProviderError
from app.billing.registry import get_provider, price_id_for
from app.billing.signature import InvalidSignatureError, verify_paddle_signature
from app.core import metrics
from app.core.config import settings
from app.core.db import get_db
from app.core.deps import CurrentUser, require_admin
from app.models.db_models import BillingCheckout, BillingCustomer
from app.repositories.repository import get_plan, list_plans
from app.services import billing_service
from app.services.billing_service import BillingError, apply_webhook
from app.services.plans import plan_view
from app.services.seats import seat_usage

router = APIRouter(prefix="/auth/billing", tags=["billing"])

# Paddle's events are a few kilobytes; anything far larger is not one of them.
MAX_WEBHOOK_BYTES = 256 * 1024
# Paddle transaction ids (and the fake provider's) are txn_ followed by lowercase letters and digits.
TransactionId = Annotated[str, Path(max_length=64, pattern=r"^txn_[0-9a-z]+$")]


@router.get("/plans")
async def plans(db: AsyncSession = Depends(get_db)) -> dict:
    """Public: every plan with its limits, cheapest first (the landing page shows them too)."""
    return {"plans": [plan_view(p) for p in await list_plans(db)], "checkout": _checkout_config()}


@router.post("/webhooks/paddle")
async def paddle_webhook(request: Request, db: AsyncSession = Depends(get_db)) -> dict:
    """Public, but signed: Paddle (or the fake provider) reports subscription and payment changes.

    The signature covers the raw body, so it is checked before anything is parsed. Nothing is
    stored for a bad signature. Duplicates and stale events answer 200, so they are not retried.
    """
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > MAX_WEBHOOK_BYTES:
        metrics.BILLING_WEBHOOKS.labels("too_large").inc()
        raise HTTPException(status_code=413, detail="Payload too large")
    chunks: list[bytes] = []
    size = 0
    async for chunk in request.stream():  # stop reading at the cap, whatever the headers say
        size += len(chunk)
        if size > MAX_WEBHOOK_BYTES:
            metrics.BILLING_WEBHOOKS.labels("too_large").inc()
            raise HTTPException(status_code=413, detail="Payload too large")
        chunks.append(chunk)
    raw = b"".join(chunks)
    try:
        verify_paddle_signature(
            raw,
            request.headers.get("paddle-signature"),
            settings.paddle_webhook_secret.get_secret_value(),
            now=int(time.time()),
            tolerance=settings.billing_webhook_tolerance_seconds,
        )
    except InvalidSignatureError as e:
        metrics.BILLING_WEBHOOKS.labels("invalid_signature").inc()
        raise HTTPException(status_code=400, detail="Invalid signature") from e
    try:
        payload = json.loads(raw)
        envelope = WebhookEnvelope.model_validate(payload)
    except (ValueError, ValidationError) as e:
        metrics.BILLING_WEBHOOKS.labels("malformed").inc()
        raise HTTPException(status_code=400, detail="Not a webhook event") from e
    outcome = await apply_webhook(db, envelope, payload)
    await db.commit()
    metrics.BILLING_WEBHOOKS.labels(outcome).inc()
    return {"outcome": outcome}


# --- Company billing (owners and admins). Changes take effect when the provider's webhook arrives;
# the app polls GET /auth/billing until the plan changes, then refreshes its token.


class PlanChoice(BaseModel):
    plan: str = Field(min_length=1, max_length=20)


class Scenario(BaseModel):
    scenario: Literal["past_due", "recover", "pause", "resume", "cancel_now"]


def _raise(e: BillingError | BillingProviderError) -> NoReturn:
    if isinstance(e, BillingError):
        raise HTTPException(status_code=e.status, detail={"code": e.code, "message": str(e)}) from e
    status = 503 if e.retryable else 502
    raise HTTPException(status_code=status, detail={"code": e.code, "message": str(e)}) from e


def _checkout_config() -> dict[str, Any]:
    return {
        "provider": settings.billing_provider,
        "environment": settings.paddle_environment,
        # Publishable (Paddle.js needs it in the browser).
        "client_token": settings.paddle_client_token if settings.billing_provider == "paddle" else None,
    }


@router.get("")
async def billing(current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)) -> dict:
    company = current.company
    plan = await get_plan(db, company.plan)
    subs = await billing_service.live_subscriptions(db, company.id)
    sub = await billing_service.current_subscription(db, company.id)
    seats = await seat_usage(db, company)
    return {
        "plan": plan_view(plan) if plan else None,
        "subscription": billing_service.subscription_view(sub) if sub else None,
        "seats": {"used": seats.used, "limit": seats.limit},
        "past_due": bool(sub and sub.status == "past_due"),
        "multiple_live": len(subs) > 1,
        "has_customer": await db.scalar(
            select(BillingCustomer.id).where(BillingCustomer.company_id == company.id)
        )
        is not None,
        "checkout": _checkout_config(),
    }


@router.post("/checkout", status_code=201)
async def checkout(
    body: PlanChoice, current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)
) -> dict:
    try:
        row = await billing_service.create_checkout(
            db,
            get_provider(),
            price_id_for(body.plan) if body.plan in billing_service.PAID_PLANS else "",
            current.company,
            current.user.id,
            body.plan,
        )
    except (BillingError, BillingProviderError) as e:
        await db.rollback()
        _raise(e)
    await db.commit()
    return {"transaction_id": row.provider_transaction_id, "plan": row.plan_id, **_checkout_config()}


@router.post("/subscription/preview")
async def preview(
    body: PlanChoice, current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)
) -> dict:
    try:
        result = await billing_service.preview_change(
            db,
            get_provider(),
            price_id_for(body.plan) if body.plan in billing_service.PAID_PLANS else "",
            current.company.id,
            body.plan,
        )
    except (BillingError, BillingProviderError) as e:
        _raise(e)
    return {
        "immediate_total": result.immediate_total,
        "next_total": result.next_total,
        "currency_code": result.currency_code,
        "next_billed_at": result.next_billed_at.isoformat() if result.next_billed_at else None,
    }


@router.post("/subscription/change", status_code=202)
async def change(
    body: PlanChoice, current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)
) -> dict:
    """plan "free" cancels at the end of the period."""
    try:
        await billing_service.change_plan(
            db,
            get_provider(),
            price_id_for(body.plan) if body.plan in billing_service.PAID_PLANS else "",
            current.company.id,
            body.plan,
        )
    except (BillingError, BillingProviderError) as e:
        _raise(e)
    return {"status": "pending"}


@router.post("/subscription/cancel", status_code=202)
async def cancel(current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)) -> dict:
    try:
        await billing_service.cancel(db, get_provider(), current.company.id)
    except (BillingError, BillingProviderError) as e:
        _raise(e)
    return {"status": "pending"}


@router.post("/subscription/keep", status_code=202)
async def keep(current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)) -> dict:
    try:
        await billing_service.keep(db, get_provider(), current.company.id)
    except (BillingError, BillingProviderError) as e:
        _raise(e)
    return {"status": "pending"}


@router.post("/subscription/resume", status_code=202)
async def resume(current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)) -> dict:
    try:
        await billing_service.resume(db, get_provider(), current.company.id)
    except (BillingError, BillingProviderError) as e:
        _raise(e)
    return {"status": "pending"}


@router.get("/invoices")
async def invoices(current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)) -> dict:
    rows = await billing_service.list_invoices(db, current.company.id)
    return {"invoices": [billing_service.invoice_view(r) for r in rows]}


@router.get("/invoices/{transaction_id}/pdf")
async def invoice_pdf(
    transaction_id: TransactionId,
    current: CurrentUser = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict:
    try:
        url = await billing_service.invoice_pdf(db, get_provider(), current.company.id, transaction_id)
    except (BillingError, BillingProviderError) as e:
        _raise(e)
    return {"url": url}


@router.post("/portal")
async def portal(current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)) -> dict:
    """Links to the provider's customer portal (update the card when a payment failed)."""
    try:
        links = await billing_service.portal(db, get_provider(), current.company.id)
    except (BillingError, BillingProviderError) as e:
        _raise(e)
    return {"overview": links.overview, "update_payment_method": links.update_payment_method}


# --- Dev and tests only (BILLING_PROVIDER=fake): what the provider would do after a payment or in
# other situations. 404 with a real provider.


def _fake() -> FakeProvider:
    provider = get_provider()
    if settings.billing_provider != "fake" or not isinstance(provider, FakeProvider):
        raise HTTPException(status_code=404, detail="Not found")
    return provider


@router.post("/dev/checkouts/{transaction_id}/complete", status_code=202, tags=["dev-only"])
async def dev_complete_checkout(
    transaction_id: TransactionId,
    current: CurrentUser = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict:
    provider = _fake()
    row = await db.scalar(
        select(BillingCheckout).where(
            BillingCheckout.provider_transaction_id == transaction_id,
            BillingCheckout.company_id == current.company.id,
        )
    )
    if row is None or row.status != "open":
        raise HTTPException(status_code=404, detail="Checkout not found")
    customer = await db.scalar(
        select(BillingCustomer.provider_customer_id).where(BillingCustomer.company_id == current.company.id)
    )
    try:
        await provider.complete_checkout(
            company_id=current.company.id,
            checkout_id=row.id,
            plan=row.plan_id,
            transaction_id=transaction_id,
            customer_id=customer,
        )
    except BillingProviderError as e:
        _raise(e)
    return {"status": "pending"}


@router.post("/dev/simulate", status_code=202, tags=["dev-only"])
async def dev_simulate(
    body: Scenario, current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)
) -> dict:
    provider = _fake()
    sub = await billing_service.current_subscription(db, current.company.id)
    if sub is None:
        raise HTTPException(status_code=404, detail="No subscription")
    try:
        await provider.simulate(sub, body.scenario)
    except BillingProviderError as e:
        _raise(e)
    return {"status": "pending"}
