import logging
import secrets
from datetime import UTC, datetime
from urllib.parse import urlencode

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import JSONResponse, RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.core import metrics
from app.core.config import settings
from app.core.csrf import require_trusted_origin
from app.core.db import get_db
from app.core.keys import get_jwks
from app.core.observability import request_id_var
from app.schemas.auth_schemas import LoginInitRequest, LoginMethodResponse, TokenResponse
from app.services.auth_service import (
    IdTokenError,
    LoginSecrets,
    SsoNotConfiguredError,
    UserDeactivatedError,
    build_authorization_url,
    get_company_for_domain,
    handle_login_callback,
)
from app.services.mailer import get_mailer
from app.services.oidc_provider import IdPTimeoutError, IdPUnavailableError
from app.services.onboarding_service import request_login
from app.services.seats import SeatLimitError
from app.services.token_service import (
    IssuedRefreshToken,
    RefreshTokenError,
    Session,
    logout,
    rotate_refresh_token,
    start_session,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/auth", tags=["auth"])

LOGIN_COOKIE = "oauth_state"
REFRESH_COOKIE = "refresh_token"
# Both cookies are only ever needed by /auth/* endpoints, so the browser sends them nowhere else.
COOKIE_PATH = "/auth"
LOGIN_COOKIE_MAX_AGE = 600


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


def set_refresh_cookie(response: Response, refresh: IssuedRefreshToken) -> None:
    max_age = max(0, int((refresh.expires_at - datetime.now(UTC)).total_seconds()))
    # Strict: only the app itself (same site) ever calls refresh and logout.
    response.set_cookie(
        key=REFRESH_COOKIE,
        value=refresh.value,
        max_age=max_age,
        path=COOKIE_PATH,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="strict",
    )


def clear_refresh_cookie(response: Response) -> None:
    response.delete_cookie(
        REFRESH_COOKIE, path=COOKIE_PATH, httponly=True, secure=settings.cookie_secure, samesite="strict"
    )


def clear_login_cookie(response: Response) -> None:
    response.delete_cookie(
        LOGIN_COOKIE, path=COOKIE_PATH, httponly=True, secure=settings.cookie_secure, samesite="lax"
    )


def token_response(session: Session) -> JSONResponse:
    body = TokenResponse(access_token=session.access.token, expires_in=session.access.expires_in)
    response = JSONResponse(content=body.model_dump(), headers={"Cache-Control": "no-store"})
    set_refresh_cookie(response, session.refresh)
    return response


def login_error_redirect(code: str) -> RedirectResponse:
    metrics.count_login("sso", code)
    separator = "&" if "?" in settings.login_error_redirect_url else "?"
    url = f"{settings.login_error_redirect_url}{separator}{urlencode({'error': code})}"
    response = RedirectResponse(url, status_code=303)
    clear_login_cookie(response)
    return response


@router.get("/.well-known/jwks.json", include_in_schema=False)
async def jwks() -> JSONResponse:
    """Public keys that verify SecureStream access tokens (ADR 0002)."""
    return JSONResponse(content=get_jwks(), headers={"Cache-Control": "public, max-age=300"})


@router.post(
    "/login-init", response_model=LoginMethodResponse, dependencies=[Depends(require_trusted_origin)]
)
async def login_init(
    request: LoginInitRequest,
    response: Response,
    db: AsyncSession = Depends(get_db),
):
    """SSO domains get their IdP's URL (this reveals that the domain uses SSO, which any SSO login
    page does). Every other address gets the same "check your email" answer: a magic link if it may
    sign in that way, otherwise an email saying it cannot, so unknown domains are not revealed."""
    company = await get_company_for_domain(db, request.email)
    if company is None or not company.sso_enabled:
        await request_login(db, get_mailer(), str(request.email))
        await db.commit()
        return LoginMethodResponse(method="email")

    login = LoginSecrets.generate(company.id)
    redirect_uri = f"{settings.oidc_redirect_base_url}/auth/callback"

    try:
        redirect_url = await build_authorization_url(company, redirect_uri, login)
    except IdPTimeoutError as e:
        raise HTTPException(status_code=504, detail=str(e)) from e
    except IdPUnavailableError as e:
        raise HTTPException(status_code=502, detail=str(e)) from e

    # Lax, not Strict: the browser must send it on the top-level redirect back from the IdP.
    response.set_cookie(
        key=LOGIN_COOKIE,
        value=encode_login_cookie(login),
        max_age=LOGIN_COOKIE_MAX_AGE,
        path=COOKIE_PATH,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
    )

    return LoginMethodResponse(method="sso", redirect_url=redirect_url)


@router.get("/callback")
async def callback(
    request: Request,
    code: str | None = Query(None, max_length=2048),
    state: str | None = Query(None, max_length=512),
    error: str | None = Query(None, max_length=256),
    db: AsyncSession = Depends(get_db),
) -> RedirectResponse:
    """The IdP sends the browser here. Always redirects to the app, never returns tokens in a URL.

    On success the refresh cookie is set and the app gets an access token from /auth/refresh.
    On failure the app's login page receives `?error=<code>`.
    """
    if error is not None:
        # The user cancelled or the IdP refused (OIDC Core 3.1.2.6); its text is not shown to users.
        return login_error_redirect("idp_error")

    login = decode_login_cookie(request.cookies.get(LOGIN_COOKIE))
    if code is None or state is None or login is None or not secrets.compare_digest(login.state, state):
        return login_error_redirect("state_mismatch")

    try:
        _, company_id_str = state.split(":")
        company_id = int(company_id_str)
    except (ValueError, IndexError):
        return login_error_redirect("state_mismatch")

    redirect_uri = f"{settings.oidc_redirect_base_url}/auth/callback"

    try:
        user, _ = await handle_login_callback(
            db, company_id, code, redirect_uri, login.nonce, login.code_verifier
        )
        session = await start_session(db, user)
    except UserDeactivatedError:
        return login_error_redirect("account_disabled")
    except SsoNotConfiguredError:
        return login_error_redirect("sso_not_configured")
    except SeatLimitError:
        return login_error_redirect("seat_limit")
    except IdTokenError as e:
        logger.warning("Login rejected for company %s: %s", company_id, e)
        return login_error_redirect("login_rejected")
    except IdPTimeoutError:
        return login_error_redirect("idp_timeout")
    except IdPUnavailableError:
        return login_error_redirect("idp_unavailable")
    except ValueError as e:
        logger.warning("Login failed for company %s: %s", company_id, e)
        return login_error_redirect("login_failed")

    await db.commit()
    metrics.count_login("sso", "success")

    response = RedirectResponse(settings.login_success_redirect_url, status_code=303)
    clear_login_cookie(response)
    set_refresh_cookie(response, session.refresh)
    return response


@router.post("/refresh", response_model=TokenResponse, dependencies=[Depends(require_trusted_origin)])
async def refresh(request: Request, db: AsyncSession = Depends(get_db)) -> JSONResponse:
    """New access token plus a new refresh cookie; the old refresh token stops working."""
    presented = request.cookies.get(REFRESH_COOKIE)
    if presented is None:
        metrics.TOKEN_REFRESHES.labels("missing").inc()
        raise HTTPException(status_code=401, detail="No refresh token")

    try:
        session = await rotate_refresh_token(db, presented)
    except RefreshTokenError as e:
        # Keep any revocation the failed attempt triggered (reuse detection, inactive user).
        await db.commit()
        metrics.TOKEN_REFRESHES.labels("rejected").inc()
        response = JSONResponse(
            status_code=401, content={"detail": str(e), "request_id": request_id_var.get()}
        )
        clear_refresh_cookie(response)
        return response

    await db.commit()
    metrics.TOKEN_REFRESHES.labels("ok").inc()
    return token_response(session)


async def _logout(request: Request, db: AsyncSession, everywhere: bool) -> Response:
    presented = request.cookies.get(REFRESH_COOKIE)
    if presented is not None:
        await logout(db, presented, everywhere=everywhere)
        await db.commit()
    response = Response(status_code=204)
    clear_refresh_cookie(response)
    return response


@router.post("/logout", status_code=204, dependencies=[Depends(require_trusted_origin)])
async def logout_current(request: Request, db: AsyncSession = Depends(get_db)) -> Response:
    """End this browser's session. Idempotent."""
    return await _logout(request, db, everywhere=False)


@router.post("/logout-all", status_code=204, dependencies=[Depends(require_trusted_origin)])
async def logout_everywhere(request: Request, db: AsyncSession = Depends(get_db)) -> Response:
    """End every session of the signed-in user, on every device. Idempotent."""
    return await _logout(request, db, everywhere=True)
