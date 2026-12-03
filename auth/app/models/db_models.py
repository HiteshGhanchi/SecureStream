import enum
from datetime import datetime

from sqlalchemy import (
    BigInteger,
    DateTime,
    Enum,
    ForeignKey,
    Index,
    Integer,
    SmallInteger,
    String,
    Text,
    UniqueConstraint,
    false,
    func,
    text,
    true,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class Plan(Base):
    """A plan and its limits (F10). A global catalog, not tenant data, so it has no company_id.
    A null limit means unlimited. Prices live in the payment provider; the list price here is a
    display placeholder only."""

    __tablename__ = "plans"

    id: Mapped[str] = mapped_column(String(20), primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    # Order from cheapest to most capable; decides which of two live subscriptions wins.
    rank: Mapped[int] = mapped_column(SmallInteger, unique=True)
    # Sum of uploaded source files; renditions are not counted (ADR 0010).
    storage_bytes: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    transcode_minutes_per_month: Mapped[int | None] = mapped_column(Integer, nullable=True)
    seats: Mapped[int | None] = mapped_column(Integer, nullable=True)
    active_links: Mapped[int | None] = mapped_column(Integer, nullable=True)
    max_upload_bytes: Mapped[int] = mapped_column(BigInteger)
    leak_tracing: Mapped[bool] = mapped_column(default=False, server_default=false())
    list_price_usd_cents: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Role(enum.StrEnum):
    """Per-company roles, carried in the access token. owner and admin manage the company and every
    video; creators upload and share their own videos; viewers watch."""

    owner = "owner"
    admin = "admin"
    creator = "creator"
    viewer = "viewer"


role_enum = Enum(Role, name="user_role", values_callable=lambda roles: [r.value for r in roles])


class Company(Base):
    __tablename__ = "companies"

    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(200), server_default="")
    # Lowercase. Unique only among verified companies (index below): an unverified claim can
    # never block the real owner of a domain.
    domain: Mapped[str] = mapped_column(String(255))
    domain_verification_token: Mapped[str | None] = mapped_column(String(64), nullable=True)
    domain_verified_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # The company's IdP. All three are set together; until then members sign in by magic link.
    oidc_issuer_url: Mapped[str | None] = mapped_column(String(512), nullable=True)
    oidc_client_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    # Envelope-encrypted (app/core/secrets_box.py); never stored in plain text.
    oidc_client_secret_enc: Mapped[str | None] = mapped_column(Text, nullable=True)
    # The effective plan. Written only by billing_service.recompute_company_plan (after webhooks).
    plan: Mapped[str] = mapped_column(String(20), ForeignKey("plans.id"), server_default="free")
    # Role of members who join by themselves (SSO or magic link on the verified domain).
    default_role: Mapped[Role] = mapped_column(role_enum, server_default=Role.creator.value)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        Index(
            "uq_companies_verified_domain",
            "domain",
            unique=True,
            postgresql_where=text("domain_verified_at IS NOT NULL"),
        ),
    )

    @property
    def domain_verified(self) -> bool:
        return self.domain_verified_at is not None

    @property
    def sso_enabled(self) -> bool:
        return bool(self.oidc_issuer_url and self.oidc_client_id and self.oidc_client_secret_enc)


class User(Base):
    __tablename__ = "users"

    id: Mapped[int] = mapped_column(primary_key=True)
    company_id: Mapped[int] = mapped_column(ForeignKey("companies.id"))
    email: Mapped[str] = mapped_column(String(255))
    # Stable identity from the company IdP. Null until the user first signs in with SSO; they are
    # then linked by email (invited users, magic-link users, users from before F2).
    oidc_issuer: Mapped[str | None] = mapped_column(String(512), nullable=True)
    oidc_subject: Mapped[str | None] = mapped_column(String(255), nullable=True)
    role: Mapped[Role] = mapped_column(role_enum, server_default=Role.creator.value)
    # Deactivated users cannot sign in or refresh.
    is_active: Mapped[bool] = mapped_column(default=True, server_default=true())
    invited_by: Mapped[int | None] = mapped_column(ForeignKey("users.id"), nullable=True)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        UniqueConstraint("company_id", "email", name="uq_user_company_email"),
        UniqueConstraint("company_id", "oidc_issuer", "oidc_subject", name="uq_user_oidc_identity"),
    )


class MagicLinkToken(Base):
    """A one-time sign-in link. Only the SHA-256 of the token is stored."""

    __tablename__ = "magic_link_tokens"

    id: Mapped[int] = mapped_column(primary_key=True)
    email: Mapped[str] = mapped_column(String(320))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    # "signup" creates a company and its owner; "login" signs an existing or joining member in.
    purpose: Mapped[str] = mapped_column(String(20))
    company_name: Mapped[str | None] = mapped_column(String(200), nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (Index("ix_magic_link_tokens_email_created_at", "email", "created_at"),)


class RefreshToken(Base):
    """One opaque refresh token. Only its SHA-256 hash is stored.

    Every refresh replaces the token with a new one in the same family (one family per
    login). Presenting a token that was already used means it was copied: the whole
    family is revoked (ADR 0002).
    """

    __tablename__ = "refresh_tokens"

    id: Mapped[int] = mapped_column(primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    family_id: Mapped[str] = mapped_column(String(36), index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("users.id"), index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    # End of the login session; copied to every token of the family.
    session_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
