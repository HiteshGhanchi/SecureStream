from datetime import datetime

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.db_models import Company, Plan, RefreshToken, Role, User
from app.services.seats import ensure_seat_available


async def get_company_by_domain(db: AsyncSession, domain: str) -> Company | None:
    """The company that has proved it owns this domain (at most one; see the partial unique index)."""
    result = await db.execute(
        select(Company).where(Company.domain == domain.lower(), Company.domain_verified_at.is_not(None))
    )
    return result.scalar_one_or_none()


async def get_company_by_id(db: AsyncSession, company_id: int) -> Company | None:
    result = await db.execute(select(Company).where(Company.id == company_id))
    return result.scalar_one_or_none()


async def get_or_create_user(db: AsyncSession, company_id: int, email: str) -> User:
    result = await db.execute(select(User).where(User.company_id == company_id, User.email == email))
    user = result.scalar_one_or_none()

    if user is not None:
        return user

    user = User(company_id=company_id, email=email)
    db.add(user)
    await db.flush()
    return user


async def get_or_create_oidc_user(
    db: AsyncSession, company_id: int, issuer: str, subject: str, email: str
) -> User:
    """Find a user by IdP identity (issuer, sub); emails can change or be reassigned, sub cannot.

    A user created before identities were stored (same company and email, no subject yet) is
    linked on first login. A row whose email matches but is already linked to another subject
    is never taken over.
    """
    result = await db.execute(
        select(User).where(
            User.company_id == company_id, User.oidc_issuer == issuer, User.oidc_subject == subject
        )
    )
    user = result.scalar_one_or_none()
    if user is not None:
        return user

    result = await db.execute(select(User).where(User.company_id == company_id, User.email == email))
    user = result.scalar_one_or_none()
    if user is not None:
        if user.oidc_subject is not None:
            raise ValueError("Email is already linked to another identity")
        user.oidc_issuer = issuer
        user.oidc_subject = subject
        await db.flush()
        return user

    # A new member takes a seat (raises SeatLimitError when the plan is full).
    await ensure_seat_available(db, company_id)
    company = await get_company_by_id(db, company_id)
    role = company.default_role if company else Role.viewer
    user = User(company_id=company_id, email=email, oidc_issuer=issuer, oidc_subject=subject, role=role)
    db.add(user)
    await db.flush()
    return user


async def get_user_by_id(db: AsyncSession, user_id: int) -> User | None:
    result = await db.execute(select(User).where(User.id == user_id))
    return result.scalar_one_or_none()


async def add_refresh_token(db: AsyncSession, token: RefreshToken) -> RefreshToken:
    db.add(token)
    await db.flush()
    return token


async def get_refresh_token_by_hash(
    db: AsyncSession, token_hash: str, for_update: bool = False
) -> RefreshToken | None:
    """Look a refresh token up by hash. With for_update, concurrent refreshes of the same
    token are serialised, so exactly one of them rotates it and the other sees it as used."""
    query = select(RefreshToken).where(RefreshToken.token_hash == token_hash)
    if for_update:
        query = query.with_for_update()
    result = await db.execute(query)
    return result.scalar_one_or_none()


async def revoke_refresh_family(db: AsyncSession, family_id: str, now: datetime) -> None:
    await db.execute(
        update(RefreshToken)
        .where(RefreshToken.family_id == family_id, RefreshToken.revoked_at.is_(None))
        .values(revoked_at=now)
    )


async def revoke_user_refresh_tokens(db: AsyncSession, user_id: int, now: datetime) -> None:
    await db.execute(
        update(RefreshToken)
        .where(RefreshToken.user_id == user_id, RefreshToken.revoked_at.is_(None))
        .values(revoked_at=now)
    )


async def list_plans(db: AsyncSession) -> list[Plan]:
    result = await db.execute(select(Plan).order_by(Plan.rank))
    return list(result.scalars())


async def get_plan(db: AsyncSession, plan_id: str) -> Plan | None:
    return await db.get(Plan, plan_id)
