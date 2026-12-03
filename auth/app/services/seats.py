"""Seat limits (F10, ADR 0010): a seat is an active member, invited people who have not signed in
yet included. Checked wherever an account is created or reactivated."""

from dataclasses import dataclass

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.metrics import PLAN_LIMIT_REFUSALS
from app.models.db_models import Company, Plan, User


class SeatLimitError(Exception):
    """No seat left on the company's plan. Not a ValueError: the SSO callback treats those as
    failed logins, and this one has its own message."""

    def __init__(self, used: int, limit: int, plan: str) -> None:
        super().__init__(f"Your plan allows {limit} people and all seats are taken")
        self.used = used
        self.limit = limit
        self.plan = plan


@dataclass(frozen=True)
class SeatUsage:
    used: int
    limit: int | None  # None: unlimited


async def _active_members(db: AsyncSession, company_id: int) -> int:
    return (
        await db.scalar(
            select(func.count())
            .select_from(User)
            .where(User.company_id == company_id, User.is_active.is_(True))
        )
    ) or 0


async def seat_usage(db: AsyncSession, company: Company) -> SeatUsage:
    plan = await db.get(Plan, company.plan)
    return SeatUsage(used=await _active_members(db, company.id), limit=plan.seats if plan else None)


async def ensure_seat_available(db: AsyncSession, company_id: int) -> None:
    """Raise SeatLimitError unless one more active member fits the plan.

    Locks the company row first, so concurrent invitations or joins are counted one at a time
    and cannot both take the last seat. The lock lasts until the caller's transaction ends.
    """
    company = await db.scalar(select(Company).where(Company.id == company_id).with_for_update())
    if company is None:
        return
    plan = await db.get(Plan, company.plan)
    if plan is None or plan.seats is None:
        return
    used = await _active_members(db, company_id)
    if used >= plan.seats:
        PLAN_LIMIT_REFUSALS.labels("seats").inc()
        raise SeatLimitError(used, plan.seats, plan.id)
