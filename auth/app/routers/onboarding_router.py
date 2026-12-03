"""Public onboarding endpoints: signup and magic-link sign-in."""

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import JSONResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import metrics
from app.core.csrf import require_trusted_origin
from app.core.db import get_db
from app.routers.auth_router import token_response
from app.schemas.auth_schemas import MagicLinkConsumeRequest, SignupRequest
from app.services.mailer import get_mailer
from app.services.onboarding_service import MagicLinkError, consume_magic_link, request_signup
from app.services.token_service import start_session

router = APIRouter(prefix="/auth", tags=["onboarding"], dependencies=[Depends(require_trusted_origin)])

CHECK_EMAIL = {"status": "check_email"}


@router.post("/signup", status_code=202)
async def signup(body: SignupRequest, db: AsyncSession = Depends(get_db)) -> dict[str, str]:
    """Always the same answer; the email says what happens next (link, or "already registered")."""
    await request_signup(db, get_mailer(), str(body.email), body.company_name)
    await db.commit()
    return CHECK_EMAIL


@router.post("/magic-link/consume")
async def consume(body: MagicLinkConsumeRequest, db: AsyncSession = Depends(get_db)) -> JSONResponse:
    """Called by the app's /auth/magic page with the token from the link (a POST, so mail scanners
    that open links do not use them up). Signs in like /auth/refresh: access token + refresh cookie."""
    try:
        user = await consume_magic_link(db, body.token)
    except MagicLinkError as e:
        metrics.count_login("magic_link", e.code)
        if e.code == "seat_limit":
            # Not the link's fault: keep it usable once an admin frees a seat.
            await db.rollback()
        else:
            await db.commit()  # the link is used up
        raise HTTPException(status_code=400, detail={"code": e.code, "message": str(e)}) from e
    session = await start_session(db, user)
    await db.commit()
    metrics.count_login("magic_link", "success")
    return token_response(session)
