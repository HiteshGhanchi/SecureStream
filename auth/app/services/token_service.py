"""SecureStream's own tokens: RS256 access tokens and opaque rotating refresh tokens (ADR 0002)."""

import hashlib
import secrets
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

import jwt
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.keys import SIGNING_ALGORITHM, get_signing_key
from app.models.db_models import RefreshToken, User
from app.repositories.repository import (
    add_refresh_token,
    get_company_by_id,
    get_refresh_token_by_hash,
    get_user_by_id,
    revoke_refresh_family,
    revoke_user_refresh_tokens,
)

# RFC 9068 media type: lets verifiers tell an access token from any other JWT we might sign.
ACCESS_TOKEN_TYPE = "at+jwt"  # noqa: S105 (a media type, not a secret)


class RefreshTokenError(Exception):
    """The refresh token cannot be used. Any revocation it triggered is flushed, not committed."""


@dataclass(frozen=True)
class AccessToken:
    token: str
    expires_in: int


@dataclass(frozen=True)
class IssuedRefreshToken:
    value: str
    expires_at: datetime


@dataclass(frozen=True)
class Session:
    user: User
    access: AccessToken
    refresh: IssuedRefreshToken


def create_access_token(user: User, plan: str, now: datetime | None = None) -> AccessToken:
    """Role from the user, plan from their company (both re-read at every refresh)."""
    now = now or datetime.now(UTC)
    lifetime = timedelta(minutes=settings.access_token_expire_minutes)
    payload = {
        "iss": settings.jwt_issuer,
        "aud": settings.jwt_audience,
        "sub": str(user.id),
        "cid": user.company_id,
        # Display snapshot for media rows (ADR 0003) and the playback watermark (F7).
        "email": user.email,
        "role": str(user.role),
        "plan": plan,
        "jti": str(uuid.uuid4()),
        "iat": int(now.timestamp()),
        "exp": int((now + lifetime).timestamp()),
    }
    key = get_signing_key()
    token = jwt.encode(
        payload,
        key.private_key,
        algorithm=SIGNING_ALGORITHM,
        headers={"kid": key.kid, "typ": ACCESS_TOKEN_TYPE},
    )
    return AccessToken(token=token, expires_in=int(lifetime.total_seconds()))


def hash_refresh_token(value: str) -> str:
    # The token is 256 random bits, so a plain fast hash is enough: there is nothing to brute force.
    return hashlib.sha256(value.encode()).hexdigest()


async def issue_refresh_token(
    db: AsyncSession,
    user_id: int,
    family_id: str | None = None,
    session_expires_at: datetime | None = None,
    now: datetime | None = None,
) -> IssuedRefreshToken:
    """Store and return a new refresh token. Without a family, it starts a new login session."""
    now = now or datetime.now(UTC)
    if family_id is None or session_expires_at is None:
        family_id = str(uuid.uuid4())
        session_expires_at = now + timedelta(days=settings.refresh_token_absolute_days)
    expires_at = min(now + timedelta(days=settings.refresh_token_idle_days), session_expires_at)

    value = secrets.token_urlsafe(32)
    await add_refresh_token(
        db,
        RefreshToken(
            token_hash=hash_refresh_token(value),
            family_id=family_id,
            user_id=user_id,
            expires_at=expires_at,
            session_expires_at=session_expires_at,
        ),
    )
    return IssuedRefreshToken(value=value, expires_at=expires_at)


async def _plan_of(db: AsyncSession, user: User) -> str:
    company = await get_company_by_id(db, user.company_id)
    return company.plan if company else "free"


async def start_session(db: AsyncSession, user: User) -> Session:
    """Tokens for a user who just signed in."""
    user.last_login_at = datetime.now(UTC)
    refresh = await issue_refresh_token(db, user.id)
    return Session(user=user, access=create_access_token(user, await _plan_of(db, user)), refresh=refresh)


async def rotate_refresh_token(db: AsyncSession, presented: str) -> Session:
    """Exchange a refresh token for a new access token and a new refresh token.

    The presented token is marked used. If it had already been used, someone holds a copy:
    the whole family is revoked, so both the thief and the real user must sign in again.
    """
    now = datetime.now(UTC)
    stored = await get_refresh_token_by_hash(db, hash_refresh_token(presented), for_update=True)
    if stored is None:
        raise RefreshTokenError("Invalid refresh token")
    if stored.revoked_at is not None:
        raise RefreshTokenError("Refresh token revoked")
    if stored.used_at is not None:
        await revoke_refresh_family(db, stored.family_id, now)
        raise RefreshTokenError("Refresh token reused; session revoked")
    if stored.expires_at <= now:
        raise RefreshTokenError("Refresh token expired")

    user = await get_user_by_id(db, stored.user_id)
    if user is None or not user.is_active:
        await revoke_refresh_family(db, stored.family_id, now)
        raise RefreshTokenError("User is not active")

    stored.used_at = now
    refresh = await issue_refresh_token(db, user.id, stored.family_id, stored.session_expires_at, now)
    return Session(
        user=user, access=create_access_token(user, await _plan_of(db, user), now), refresh=refresh
    )


async def logout(db: AsyncSession, presented: str, everywhere: bool = False) -> None:
    """End the session the token belongs to, or with everywhere=True every session of its user.

    Unknown tokens are ignored so logout is idempotent. Logging out everywhere needs a token
    that could still be used; an old or revoked one only ends its own session.
    """
    now = datetime.now(UTC)
    stored = await get_refresh_token_by_hash(db, hash_refresh_token(presented))
    if stored is None:
        return
    usable = stored.revoked_at is None and stored.used_at is None and stored.expires_at > now
    if everywhere and usable:
        await revoke_user_refresh_tokens(db, stored.user_id, now)
    else:
        await revoke_refresh_family(db, stored.family_id, now)
