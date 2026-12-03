"""Company administration (F8): domain verification, connecting the IdP, users and roles."""

import logging
from datetime import UTC, datetime

from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.secrets_box import get_box, oidc_secret_context
from app.models.db_models import Company, Role, User
from app.repositories.repository import revoke_user_refresh_tokens
from app.services import oidc_provider
from app.services.dns_verification import (
    domain_has_token,
    expected_value,
    new_verification_token,
    record_name,
)
from app.services.mailer import Mail, Mailer
from app.services.onboarding_service import app_url, domain_of
from app.services.seats import SeatLimitError, ensure_seat_available

logger = logging.getLogger(__name__)

MANAGERS = {Role.owner, Role.admin}


class CompanyError(Exception):
    """A request that breaks a rule. `status` is the HTTP status to answer with."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code


def company_view(company: Company, role: Role) -> dict:
    view: dict = {
        "id": company.id,
        "name": company.name,
        "domain": company.domain,
        "domain_verified": company.domain_verified,
        "plan": company.plan,
        "default_role": str(company.default_role),
        "sso": {
            "enabled": company.sso_enabled,
            "issuer_url": company.oidc_issuer_url,
            "client_id": company.oidc_client_id,
            # What the company registers at its IdP. The client secret is never returned.
            "redirect_uri": f"{settings.oidc_redirect_base_url}/auth/callback",
        },
    }
    if role in MANAGERS and not company.domain_verified and company.domain_verification_token:
        view["domain_verification"] = {
            "type": "TXT",
            "name": record_name(company.domain),
            "value": expected_value(company.domain_verification_token),
        }
    return view


def user_view(user: User) -> dict:
    return {
        "id": user.id,
        "email": user.email,
        "role": str(user.role),
        "is_active": user.is_active,
        "sso_linked": user.oidc_subject is not None,
        "invited_by": user.invited_by,
        "last_login_at": user.last_login_at.isoformat() if user.last_login_at else None,
        "created_at": user.created_at.isoformat() if user.created_at else None,
    }


async def verify_domain(db: AsyncSession, company: Company) -> None:
    if company.domain_verified:
        return
    if not company.domain_verification_token:
        company.domain_verification_token = new_verification_token()
        await db.flush()
    if not await domain_has_token(company.domain, company.domain_verification_token):
        raise CompanyError(
            409, "record_not_found", f"No matching TXT record at {record_name(company.domain)} yet"
        )
    taken = await db.scalar(
        select(Company.id).where(
            Company.domain == company.domain,
            Company.domain_verified_at.is_not(None),
            Company.id != company.id,
        )
    )
    if taken is not None:
        raise CompanyError(409, "domain_taken", "Another company has already verified this domain")
    company.domain_verified_at = datetime.now(UTC)
    try:
        await db.flush()
    except IntegrityError as e:  # a concurrent verification won the partial unique index
        raise CompanyError(409, "domain_taken", "Another company has already verified this domain") from e


async def connect_sso(
    db: AsyncSession, company: Company, issuer_url: str, client_id: str, client_secret: str
) -> None:
    if not company.domain_verified:
        raise CompanyError(409, "domain_not_verified", "Verify your domain before connecting an IdP")
    issuer_url = issuer_url.rstrip("/")
    # Fails (502/504) unless the IdP serves discovery for exactly this issuer.
    await oidc_provider.get_metadata(issuer_url)
    company.oidc_issuer_url = issuer_url
    company.oidc_client_id = client_id
    company.oidc_client_secret_enc = get_box().encrypt(client_secret, oidc_secret_context(company.id))
    await db.flush()


async def disconnect_sso(db: AsyncSession, company: Company) -> None:
    company.oidc_issuer_url = None
    company.oidc_client_id = None
    company.oidc_client_secret_enc = None
    await db.flush()


async def list_users(db: AsyncSession, company: Company) -> list[User]:
    result = await db.execute(
        select(User).where(User.company_id == company.id).order_by(User.created_at, User.id).limit(1000)
    )
    return list(result.scalars())


def _check_grant(actor: User, role: Role) -> None:
    if actor.role != Role.owner and role in MANAGERS:
        raise CompanyError(403, "forbidden", "Only an owner can grant the owner or admin role")


async def invite_user(
    db: AsyncSession, mailer: Mailer, company: Company, actor: User, email: str, role: Role
) -> User:
    """Create the account now with its role; the person signs in later (SSO or magic link) and is
    linked to it by email."""
    email = email.lower()
    if not company.domain_verified:
        raise CompanyError(409, "domain_not_verified", "Verify your domain before inviting people")
    if domain_of(email) != company.domain:
        raise CompanyError(400, "wrong_domain", f"Invite addresses at {company.domain}")
    _check_grant(actor, role)
    existing = await db.scalar(select(User.id).where(User.company_id == company.id, User.email == email))
    if existing is not None:
        raise CompanyError(409, "already_member", "This person already has an account")
    await _require_seat(db, company.id)
    user = User(company_id=company.id, email=email, role=role, invited_by=actor.id)
    db.add(user)
    await db.flush()
    how = (
        "with your work account (single sign-on)"
        if company.sso_enabled
        else "with a link sent to this address"
    )
    try:
        await mailer.send(
            Mail(
                to=email,
                subject=f"{actor.email} invited you to {company.name or company.domain} on SecureStream",
                text="\n".join(
                    [
                        f"{actor.email} invited you to {company.name or company.domain} "
                        f"on SecureStream as {role}.",
                        "",
                        f"Sign in at {app_url('/login')} {how}.",
                    ]
                ),
            )
        )
    except Exception:  # the account exists either way; the inviter can tell them
        logger.exception("Invitation email to %s failed", email)
    return user


async def _require_seat(db: AsyncSession, company_id: int) -> None:
    try:
        await ensure_seat_available(db, company_id)
    except SeatLimitError as e:
        raise CompanyError(
            409,
            "seat_limit_reached",
            f"Your plan allows {e.limit} people and all seats are taken. "
            "Deactivate someone or choose a bigger plan.",
        ) from e


async def _active_owners(db: AsyncSession, company_id: int) -> int:
    return (
        await db.scalar(
            select(func.count())
            .select_from(User)
            .where(User.company_id == company_id, User.role == Role.owner, User.is_active.is_(True))
        )
    ) or 0


async def update_user(
    db: AsyncSession, company: Company, actor: User, user_id: int, role: Role | None, is_active: bool | None
) -> User:
    target = await db.scalar(select(User).where(User.id == user_id, User.company_id == company.id))
    if target is None:
        raise CompanyError(404, "not_found", "User not found")
    if target.id == actor.id:
        raise CompanyError(400, "self_change", "You cannot change your own role or deactivate yourself")
    if actor.role != Role.owner and target.role in MANAGERS:
        raise CompanyError(403, "forbidden", "Only an owner can change an owner or admin")
    if role is not None:
        _check_grant(actor, role)

    loses_owner = (
        target.role == Role.owner
        and target.is_active
        and ((role is not None and role != Role.owner) or is_active is False)
    )
    if loses_owner and await _active_owners(db, company.id) <= 1:
        raise CompanyError(409, "last_owner", "A company must keep at least one active owner")

    if is_active is True and not target.is_active:
        await _require_seat(db, company.id)

    if role is not None:
        target.role = role
    if is_active is not None and is_active != target.is_active:
        target.is_active = is_active
        if not is_active:
            # Signs them out everywhere now; access tokens already issued expire within minutes.
            await revoke_user_refresh_tokens(db, target.id, datetime.now(UTC))
    await db.flush()
    return target
