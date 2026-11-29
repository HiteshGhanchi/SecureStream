import secrets

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.db import get_db
from app.schemas.auth_schemas import LoginInitRequest, LoginInitResponse
from app.services.auth_service import (
    IdTokenError,
    LoginSecrets,
    build_authorization_url,
    create_access_token,
    create_refresh_token,
    get_company_for_domain,
    handle_login_callback,
    handle_refresh,
)
from app.services.oidc_provider import IdPTimeoutError, IdPUnavailableError

router = APIRouter(prefix="/auth", tags=["auth"])

LOGIN_COOKIE = "oauth_state"


def encode_login_cookie(login: LoginSecrets) -> str:
    # All three parts are url-safe base64 (plus ":<company id>" in the state), so "." never appears.
    return f"{login.state}.{login.nonce}.{login.code_verifier}"


def decode_login_cookie(value: str | None) -> LoginSecrets | None:
    if value is None:
        return None
    parts = value.split(".")
    if len(parts) != 3 or not all(parts):
        return None
    return LoginSecrets(state=parts[0], nonce=parts[1], code_verifier=parts[2])


@router.post("/login-init", response_model=LoginInitResponse)
async def login_init(
    request: LoginInitRequest,
    response: Response,
    db: AsyncSession = Depends(get_db),
):
    company = await get_company_for_domain(db, request.email)
    if company is None:
        domain = request.email.split("@")[1]
        raise HTTPException(status_code=404, detail=f"No company registered for domain: {domain}")

    login = LoginSecrets.generate(company.id)
    redirect_uri = f"{settings.oidc_redirect_base_url}/auth/callback"

    try:
        redirect_url = await build_authorization_url(company, redirect_uri, login)
    except IdPTimeoutError as e:
        raise HTTPException(status_code=504, detail=str(e)) from e
    except IdPUnavailableError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e

    response.set_cookie(
        key=LOGIN_COOKIE,
        value=encode_login_cookie(login),
        httponly=True,
        max_age=600,
        samesite="lax",
    )

    return LoginInitResponse(redirect_url=redirect_url)


@router.get("/callback")
async def callback(
    code: str,
    state: str,
    request: Request,
    response: Response,
    db: AsyncSession = Depends(get_db),
):
    login = decode_login_cookie(request.cookies.get(LOGIN_COOKIE))
    if login is None or not secrets.compare_digest(login.state, state):
        raise HTTPException(status_code=400, detail="State mismatch or missing")

    try:
        _, company_id_str = state.split(":")
        company_id = int(company_id_str)
    except (ValueError, IndexError) as e:
        raise HTTPException(status_code=400, detail="Malformed state") from e

    redirect_uri = f"{settings.oidc_redirect_base_url}/auth/callback"

    try:
        user, _ = await handle_login_callback(
            db, company_id, code, redirect_uri, login.nonce, login.code_verifier
        )
    except IdTokenError as e:
        raise HTTPException(status_code=401, detail=str(e)) from e
    except IdPTimeoutError as e:
        raise HTTPException(status_code=504, detail=str(e)) from e
    except IdPUnavailableError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e)) from e

    await db.commit()

    access_token = create_access_token(user.id, company_id)
    refresh_token = await create_refresh_token(db, user.id, company_id)
    await db.commit()

    response.set_cookie(
        key="refresh_token",
        value=refresh_token,
        httponly=True,
        max_age=7 * 24 * 60 * 60,
        samesite="lax",
    )

    return {"access_token": access_token, "user_id": user.id, "email": user.email}


@router.post("/refresh")
async def refresh(request: Request, db: AsyncSession = Depends(get_db)):
    refresh_token = request.cookies.get("refresh_token")
    if refresh_token is None:
        raise HTTPException(status_code=401, detail="No refresh token")

    try:
        new_access_token = await handle_refresh(db, refresh_token)
    except ValueError as e:
        raise HTTPException(status_code=401, detail=str(e)) from e

    return {"access_token": new_access_token}
