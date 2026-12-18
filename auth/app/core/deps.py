"""Dependencies for auth's own endpoints that need a signed-in user.

Auth verifies its access tokens like every other service (ADR 0002: signature with its public key,
issuer, audience "auth", type, expiry), then loads the user and company fresh from the database:
for authorisation inside auth, the current role and active flag count, not the token's copy.
"""

from dataclasses import dataclass

import jwt
from fastapi import Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.db import get_db
from app.core.keys import SIGNING_ALGORITHM, get_verification_key
from app.models.db_models import Company, Role, User
from app.repositories.repository import get_company_by_id, get_user_by_id
from app.services.token_service import ACCESS_TOKEN_TYPE


@dataclass(frozen=True)
class CurrentUser:
    user: User
    company: Company


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(status_code=401, detail=detail, headers={"WWW-Authenticate": "Bearer"})


async def current_user(request: Request, db: AsyncSession = Depends(get_db)) -> CurrentUser:
    scheme, _, token = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise _unauthorized("Bearer token required")
    try:
        header = jwt.get_unverified_header(token)
        if header.get("typ") != ACCESS_TOKEN_TYPE:
            raise _unauthorized("Wrong token type")
        # The current key or a previous one kept during a rotation, as the other services accept.
        verification_key = get_verification_key(header.get("kid"))
        if verification_key is None:
            raise _unauthorized("Invalid access token")
        claims = jwt.decode(
            token,
            verification_key,
            algorithms=[SIGNING_ALGORITHM],
            issuer=settings.jwt_issuer,
            audience="auth",
            options={"require": ["sub", "cid", "exp", "iat"]},
        )
    except jwt.ExpiredSignatureError as e:
        raise _unauthorized("Access token expired") from e
    except jwt.InvalidTokenError as e:
        raise _unauthorized("Invalid access token") from e

    user = await get_user_by_id(db, int(claims["sub"]))
    if user is None or user.company_id != claims["cid"] or not user.is_active:
        raise _unauthorized("User is not active")
    company = await get_company_by_id(db, user.company_id)
    if company is None:
        raise _unauthorized("Company not found")
    return CurrentUser(user=user, company=company)


def require_roles(*roles: Role):
    async def dependency(current: CurrentUser = Depends(current_user)) -> CurrentUser:
        if current.user.role not in roles:
            raise HTTPException(status_code=403, detail="Your role cannot do this")
        return current

    return dependency


require_admin = require_roles(Role.owner, Role.admin)
require_owner = require_roles(Role.owner)
