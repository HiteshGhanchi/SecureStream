"""Plans and billing (F10, ADR 0010)."""

import json
import time

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.billing.events import WebhookEnvelope
from app.billing.signature import InvalidSignatureError, verify_paddle_signature
from app.core.config import settings
from app.core.db import get_db
from app.repositories.repository import list_plans
from app.services.billing_service import apply_webhook
from app.services.plans import plan_view

router = APIRouter(prefix="/auth/billing", tags=["billing"])

# Paddle's events are a few kilobytes; anything far larger is not one of them.
MAX_WEBHOOK_BYTES = 256 * 1024


@router.get("/plans")
async def plans(db: AsyncSession = Depends(get_db)) -> dict:
    """Public: every plan with its limits, cheapest first (the landing page shows them too)."""
    return {"plans": [plan_view(p) for p in await list_plans(db)]}


@router.post("/webhooks/paddle")
async def paddle_webhook(request: Request, db: AsyncSession = Depends(get_db)) -> dict:
    """Public, but signed: Paddle (or the fake provider) reports subscription and payment changes.

    The signature covers the raw body, so it is checked before anything is parsed. Nothing is
    stored for a bad signature. Duplicates and stale events answer 200, so they are not retried.
    """
    raw = await request.body()
    if len(raw) > MAX_WEBHOOK_BYTES:
        raise HTTPException(status_code=413, detail="Payload too large")
    try:
        verify_paddle_signature(
            raw,
            request.headers.get("paddle-signature"),
            settings.paddle_webhook_secret.get_secret_value(),
            now=int(time.time()),
            tolerance=settings.billing_webhook_tolerance_seconds,
        )
    except InvalidSignatureError as e:
        raise HTTPException(status_code=400, detail="Invalid signature") from e
    try:
        payload = json.loads(raw)
        envelope = WebhookEnvelope.model_validate(payload)
    except (ValueError, ValidationError) as e:
        raise HTTPException(status_code=400, detail="Not a webhook event") from e
    outcome = await apply_webhook(db, envelope, payload)
    await db.commit()
    return {"outcome": outcome}
