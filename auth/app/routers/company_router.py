"""Endpoints for signed-in users: their profile, and company administration."""

from fastapi import APIRouter, Depends, HTTPException, Path
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.db import get_db
from app.core.deps import CurrentUser, current_user, require_admin, require_owner
from app.schemas.auth_schemas import (
    CompanyUpdateRequest,
    InviteRequest,
    SimulatedTxtRequest,
    SsoConnectRequest,
    UserUpdateRequest,
)
from app.services import company_service
from app.services.company_service import CompanyError, company_view, user_view
from app.services.dns_verification import DnsLookupError, set_simulated_record
from app.services.mailer import get_mailer
from app.services.oidc_provider import IdPNotAllowedError, IdPTimeoutError, IdPUnavailableError

router = APIRouter(prefix="/auth", tags=["company"])


def _raise(e: CompanyError) -> None:
    raise HTTPException(status_code=e.status, detail={"code": e.code, "message": str(e)}) from e


@router.get("/me")
async def me(current: CurrentUser = Depends(current_user)) -> dict:
    return {"user": user_view(current.user), "company": company_view(current.company, current.user.role)}


@router.get("/company")
async def get_company(current: CurrentUser = Depends(current_user)) -> dict:
    return company_view(current.company, current.user.role)


@router.patch("/company")
async def update_company(
    body: CompanyUpdateRequest,
    current: CurrentUser = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict:
    if body.name is not None:
        current.company.name = body.name.strip()
    if body.default_role is not None:
        if body.default_role in company_service.MANAGERS:
            raise HTTPException(status_code=400, detail="New members cannot join as owner or admin")
        current.company.default_role = body.default_role
    await db.commit()
    return company_view(current.company, current.user.role)


@router.post("/company/domain/verify")
async def verify_domain(
    current: CurrentUser = Depends(require_owner), db: AsyncSession = Depends(get_db)
) -> dict:
    try:
        await company_service.verify_domain(db, current.company)
    except CompanyError as e:
        await db.commit()  # keep a newly generated verification token
        _raise(e)
    except DnsLookupError as e:
        raise HTTPException(status_code=503, detail="DNS lookup failed, try again") from e
    await db.commit()
    return company_view(current.company, current.user.role)


@router.put("/company/domain/simulated-txt", status_code=204, tags=["dev-only"])
async def simulated_txt(body: SimulatedTxtRequest, current: CurrentUser = Depends(require_owner)) -> None:
    """Dev only (DNS_VERIFICATION_MODE=simulated): publish a TXT record for your own domain."""
    if settings.dns_verification_mode != "simulated":
        raise HTTPException(status_code=404, detail="Not found")
    set_simulated_record(current.company.domain, body.value)


@router.put("/company/sso")
async def connect_sso(
    body: SsoConnectRequest, current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)
) -> dict:
    try:
        await company_service.connect_sso(
            db, current.company, str(body.issuer_url), body.client_id, body.client_secret
        )
    except CompanyError as e:
        _raise(e)
    except IdPNotAllowedError as e:
        raise HTTPException(status_code=400, detail={"code": "idp_not_allowed", "message": str(e)}) from e
    except IdPTimeoutError as e:
        raise HTTPException(status_code=504, detail=f"The IdP did not answer: {e}") from e
    except IdPUnavailableError as e:
        raise HTTPException(status_code=502, detail=f"The IdP discovery document is not usable: {e}") from e
    await db.commit()
    return company_view(current.company, current.user.role)


@router.delete("/company/sso")
async def disconnect_sso(
    current: CurrentUser = Depends(require_owner), db: AsyncSession = Depends(get_db)
) -> dict:
    await company_service.disconnect_sso(db, current.company)
    await db.commit()
    return company_view(current.company, current.user.role)


@router.get("/company/users")
async def list_users(
    current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)
) -> dict:
    return {"users": [user_view(u) for u in await company_service.list_users(db, current.company)]}


@router.post("/company/users", status_code=201)
async def invite_user(
    body: InviteRequest, current: CurrentUser = Depends(require_admin), db: AsyncSession = Depends(get_db)
) -> dict:
    try:
        user = await company_service.invite_user(
            db, get_mailer(), current.company, current.user, str(body.email), body.role
        )
    except CompanyError as e:
        _raise(e)
    await db.commit()
    return {"user": user_view(user)}


@router.patch("/company/users/{user_id}")
async def update_user(
    body: UserUpdateRequest,
    # The users.id column is a 32-bit integer: a larger id would be a database error (500).
    user_id: int = Path(ge=1, le=2_147_483_647),
    current: CurrentUser = Depends(require_admin),
    db: AsyncSession = Depends(get_db),
) -> dict:
    try:
        user = await company_service.update_user(
            db, current.company, current.user, user_id, body.role, body.is_active
        )
    except CompanyError as e:
        _raise(e)
    await db.commit()
    return {"user": user_view(user)}
