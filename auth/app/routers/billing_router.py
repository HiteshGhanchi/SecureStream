"""Plans and billing (F10, ADR 0010)."""

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.db import get_db
from app.repositories.repository import list_plans
from app.services.plans import plan_view

router = APIRouter(prefix="/auth/billing", tags=["billing"])


@router.get("/plans")
async def plans(db: AsyncSession = Depends(get_db)) -> dict:
    """Public: every plan with its limits, cheapest first (the landing page shows them too)."""
    return {"plans": [plan_view(p) for p in await list_plans(db)]}
