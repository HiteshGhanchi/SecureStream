"""Self-serve onboarding and magic-link sign-in (F8).

- Signup: someone with an email address registers a company for that address's domain. A magic link
  proves they own the address; consuming it creates the company (domain not yet verified) and makes
  them its owner.
- Login by magic link: for companies without an IdP connected (free plan until SSO). Members of a
  verified domain may join by themselves with the company's default role; on an unverified domain
  only existing members (the owner, invited users) can sign in.

Requests always get the same answer, whatever the address: what happens next is told by email, so
the API never reveals which addresses or domains have accounts.
"""

import hashlib
import secrets
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models.db_models import Company, MagicLinkToken, Role, User
from app.repositories.repository import get_company_by_domain
from app.services.dns_verification import new_verification_token
from app.services.mailer import Mail, Mailer
from app.services.seats import SeatLimitError, ensure_seat_available

SIGNUP = "signup"
LOGIN = "login"


class MagicLinkError(Exception):
    """The link cannot be used. `code` is safe to show: invalid, sso_required, account_disabled."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def domain_of(email: str) -> str:
    return email.rsplit("@", 1)[1].lower()


def app_url(path: str) -> str:
    return f"{settings.public_app_url.rstrip('/')}{path}"


async def _rate_limited(db: AsyncSession, email: str) -> bool:
    since = datetime.now(UTC) - timedelta(hours=1)
    count = await db.scalar(
        select(func.count())
        .select_from(MagicLinkToken)
        .where(MagicLinkToken.email == email, MagicLinkToken.created_at >= since)
    )
    return (count or 0) >= settings.magic_links_per_hour


async def _issue(db: AsyncSession, email: str, purpose: str, company_name: str | None = None) -> str:
    token = secrets.token_urlsafe(32)
    db.add(
        MagicLinkToken(
            email=email,
            token_hash=hash_token(token),
            purpose=purpose,
            company_name=company_name,
            expires_at=datetime.now(UTC) + timedelta(minutes=settings.magic_link_ttl_minutes),
        )
    )
    await db.flush()
    return token


def _link_mail(email: str, token: str, intro: str) -> Mail:
    return Mail(
        to=email,
        subject="Your SecureStream sign-in link",
        text="\n".join(
            [
                intro,
                "",
                app_url(f"/auth/magic?token={token}"),
                "",
                f"The link works once and expires in {settings.magic_link_ttl_minutes} minutes.",
                "If you did not ask for it, ignore this email.",
            ]
        ),
    )


@dataclass(frozen=True)
class Member:
    company: Company
    user: User | None  # None: may join (verified domain, no account yet)


async def find_member(db: AsyncSession, email: str) -> Member | None:
    """Where an address may sign in by magic link, if anywhere."""
    verified = await get_company_by_domain(db, domain_of(email))
    if verified is not None:
        user = await db.scalar(select(User).where(User.company_id == verified.id, User.email == email))
        return Member(company=verified, user=user)
    # Unverified companies: only people who already have an account (the owner who signed up,
    # invited users). Newest first, if the address signed up more than once.
    row = (
        await db.execute(
            select(User, Company)
            .join(Company, Company.id == User.company_id)
            .where(User.email == email, Company.domain_verified_at.is_(None))
            .order_by(User.created_at.desc())
            .limit(1)
        )
    ).first()
    return Member(company=row[1], user=row[0]) if row else None


async def request_signup(db: AsyncSession, mailer: Mailer, email: str, company_name: str) -> None:
    email = email.lower()
    if await _rate_limited(db, email):
        return
    if await get_company_by_domain(db, domain_of(email)) is not None:
        await mailer.send(
            Mail(
                to=email,
                subject="Your company already uses SecureStream",
                text="\n".join(
                    [
                        f"{domain_of(email)} is already registered on SecureStream.",
                        f"Sign in at {app_url('/login')}, or ask your administrator for an invitation.",
                    ]
                ),
            )
        )
        return
    token = await _issue(db, email, SIGNUP, company_name)
    await mailer.send(
        _link_mail(email, token, f'Confirm your email to create "{company_name}" on SecureStream:')
    )


async def request_login(db: AsyncSession, mailer: Mailer, email: str) -> None:
    email = email.lower()
    if await _rate_limited(db, email):
        return
    member = await find_member(db, email)
    if (
        member is None
        or member.company.sso_enabled
        or (member.user is not None and not member.user.is_active)
    ):
        # Told by email, never by the API: no account here, or this company signs in with its IdP.
        await mailer.send(
            Mail(
                to=email,
                subject="Signing in to SecureStream",
                text="\n".join(
                    [
                        "Someone asked to sign in to SecureStream with this address,",
                        "but it cannot sign in by email.",
                        "If your company uses single sign-on, sign in with your work account.",
                        f"To create an account for your company, go to {app_url('/signup')}.",
                    ]
                ),
            )
        )
        return
    token = await _issue(db, email, LOGIN)
    await mailer.send(_link_mail(email, token, "Use this link to sign in to SecureStream:"))


async def consume_magic_link(db: AsyncSession, token: str) -> User:
    """Use a magic link once and return the user it signs in, creating the account if needed."""
    now = datetime.now(UTC)
    row = await db.scalar(select(MagicLinkToken).where(MagicLinkToken.token_hash == hash_token(token)))
    if row is None or row.consumed_at is not None or row.expires_at <= now:
        raise MagicLinkError("invalid", "This link is invalid or has expired")
    # Single use even if two requests race.
    claimed = await db.execute(
        update(MagicLinkToken)
        .where(MagicLinkToken.id == row.id, MagicLinkToken.consumed_at.is_(None))
        .values(consumed_at=now)
    )
    if claimed.rowcount != 1:  # type: ignore[attr-defined]
        raise MagicLinkError("invalid", "This link is invalid or has expired")

    member = await find_member(db, row.email)
    if row.purpose == SIGNUP and (
        member is None or (member.user is None and not member.company.domain_verified)
    ):
        return await _create_company(db, row.email, row.company_name or domain_of(row.email))
    if member is None:
        raise MagicLinkError("invalid", "This link is invalid or has expired")
    if member.company.sso_enabled:
        raise MagicLinkError("sso_required", "Your company signs in with single sign-on")
    if member.user is None:
        try:
            await ensure_seat_available(db, member.company.id)
        except SeatLimitError as e:
            raise MagicLinkError("seat_limit", "Your company has no seat left; ask an administrator") from e
        member_user = User(company_id=member.company.id, email=row.email, role=member.company.default_role)
        db.add(member_user)
        await db.flush()
        return member_user
    if not member.user.is_active:
        raise MagicLinkError("account_disabled", "Your account has been deactivated")
    return member.user


async def _create_company(db: AsyncSession, email: str, name: str) -> User:
    company = Company(
        name=name.strip()[:200],
        domain=domain_of(email),
        domain_verification_token=new_verification_token(),
        default_role=Role.creator,
    )
    db.add(company)
    await db.flush()
    owner = User(company_id=company.id, email=email, role=Role.owner)
    db.add(owner)
    await db.flush()
    return owner
