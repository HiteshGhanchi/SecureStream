from datetime import UTC, datetime, timedelta

import pytest

from app.models.db_models import Company
from app.repositories.repository import (
    create_refresh_token_record,
    get_company_by_domain,
    get_company_by_id,
    get_or_create_oidc_user,
    get_or_create_user,
    get_refresh_token_by_jti,
)

pytestmark = pytest.mark.integration


@pytest.mark.asyncio
async def test_get_company_by_domain_returns_existing_company(db):
    """Test that we can insert and retrieve a company by domain."""
    company = Company(
        domain="example.com",
        oidc_issuer_url="https://issuer.example.com",
        oidc_client_id="client-123",
        oidc_client_secret="secret-456",
    )
    db.add(company)
    await db.flush()

    result = await get_company_by_domain(db, "example.com")

    assert result is not None
    assert result.id == company.id
    assert result.domain == "example.com"
    assert result.oidc_issuer_url == "https://issuer.example.com"
    assert result.oidc_client_id == "client-123"
    assert result.oidc_client_secret == "secret-456"


@pytest.mark.asyncio
async def test_get_company_by_domain_returns_none_for_unknown_domain(db):
    """Test that unknown domain returns None."""
    result = await get_company_by_domain(db, "nonexistent.com")
    assert result is None


@pytest.mark.asyncio
async def test_get_company_by_id_returns_existing_company(db):
    """Test that we can insert and retrieve a company by ID."""
    company = Company(
        domain="test.com",
        oidc_issuer_url="https://issuer.test.com",
        oidc_client_id="test-client",
        oidc_client_secret="test-secret",
    )
    db.add(company)
    await db.flush()

    result = await get_company_by_id(db, company.id)

    assert result is not None
    assert result.id == company.id
    assert result.domain == "test.com"


@pytest.mark.asyncio
async def test_get_company_by_id_returns_none_for_unknown_id(db):
    """Test that unknown company ID returns None."""
    result = await get_company_by_id(db, 9999)
    assert result is None


@pytest.mark.asyncio
async def test_get_or_create_user_creates_new_user(db):
    """Test that get_or_create_user creates a user on first call."""
    company = Company(
        domain="create.com",
        oidc_issuer_url="https://issuer.create.com",
        oidc_client_id="create-client",
        oidc_client_secret="create-secret",
    )
    db.add(company)
    await db.flush()

    user = await get_or_create_user(db, company.id, "newuser@create.com")

    assert user is not None
    assert user.id is not None
    assert user.company_id == company.id
    assert user.email == "newuser@create.com"


@pytest.mark.asyncio
async def test_get_or_create_user_returns_existing_user(db):
    """
    Test that get_or_create_user returns the same user when called twice
    with the same (company_id, email) — proves the composite unique constraint
    and find-or-create logic against real Postgres.
    """
    company = Company(
        domain="duplicate.com",
        oidc_issuer_url="https://issuer.duplicate.com",
        oidc_client_id="dup-client",
        oidc_client_secret="dup-secret",
    )
    db.add(company)
    await db.flush()

    # First call creates the user
    user1 = await get_or_create_user(db, company.id, "existing@duplicate.com")
    await db.flush()

    # Second call should return the same user
    user2 = await get_or_create_user(db, company.id, "existing@duplicate.com")
    await db.flush()

    assert user1.id == user2.id
    assert user1.email == user2.email
    assert user1.company_id == user2.company_id


@pytest.mark.asyncio
async def test_create_refresh_token_record_and_get_by_jti(db):
    """Test that we can insert and retrieve a refresh token record by jti."""
    company = Company(
        domain="token.com",
        oidc_issuer_url="https://issuer.token.com",
        oidc_client_id="token-client",
        oidc_client_secret="token-secret",
    )
    db.add(company)
    await db.flush()

    user = await get_or_create_user(db, company.id, "tokenuser@token.com")
    await db.flush()

    jti = "test-jti-12345"
    expires_at = datetime.now(UTC) + timedelta(days=7)

    record = await create_refresh_token_record(db, jti, user.id, expires_at)
    await db.flush()

    result = await get_refresh_token_by_jti(db, jti)

    assert result is not None
    assert result.id == record.id
    assert result.jti == jti
    assert result.user_id == user.id
    assert result.revoked is False
    assert result.expires_at == expires_at


@pytest.mark.asyncio
async def test_get_refresh_token_by_jti_returns_none_for_unknown_jti(db):
    """Test that unknown jti returns None."""
    result = await get_refresh_token_by_jti(db, "unknown-jti-xyz")
    assert result is None


@pytest.mark.asyncio
async def test_revoked_refresh_token_is_readable(db):
    """
    Test that a revoked refresh token record can be read and its revoked
    status is correctly set to True.
    """
    company = Company(
        domain="revoked.com",
        oidc_issuer_url="https://issuer.revoked.com",
        oidc_client_id="revoked-client",
        oidc_client_secret="revoked-secret",
    )
    db.add(company)
    await db.flush()

    user = await get_or_create_user(db, company.id, "revokeduser@revoked.com")
    await db.flush()

    jti = "revoked-jti-999"
    expires_at = datetime.now(UTC) + timedelta(days=7)

    # Create a refresh token record
    record = await create_refresh_token_record(db, jti, user.id, expires_at)
    await db.flush()

    # Manually set revoked to True (simulating revocation)
    record.revoked = True
    await db.flush()

    # Retrieve and verify revoked status
    result = await get_refresh_token_by_jti(db, jti)

    assert result is not None
    assert result.jti == jti
    assert result.revoked is True


async def make_company(db, domain: str) -> Company:
    company = Company(
        domain=domain,
        oidc_issuer_url=f"https://issuer.{domain}",
        oidc_client_id="client",
        oidc_client_secret="secret",
    )
    db.add(company)
    await db.flush()
    return company


@pytest.mark.asyncio
async def test_get_or_create_oidc_user_creates_then_finds_by_subject(db):
    company = await make_company(db, "oidc.com")

    created = await get_or_create_oidc_user(db, company.id, "https://issuer.oidc.com", "sub-1", "a@oidc.com")
    # Same subject with a changed email is still the same user.
    found = await get_or_create_oidc_user(db, company.id, "https://issuer.oidc.com", "sub-1", "new@oidc.com")

    assert created.id == found.id
    assert found.oidc_issuer == "https://issuer.oidc.com"
    assert found.oidc_subject == "sub-1"


@pytest.mark.asyncio
async def test_get_or_create_oidc_user_links_pre_existing_user_by_email(db):
    company = await make_company(db, "legacy.com")
    legacy = await get_or_create_user(db, company.id, "old@legacy.com")
    assert legacy.oidc_subject is None

    linked = await get_or_create_oidc_user(
        db, company.id, "https://issuer.legacy.com", "sub-legacy", "old@legacy.com"
    )

    assert linked.id == legacy.id
    assert linked.oidc_subject == "sub-legacy"


@pytest.mark.asyncio
async def test_get_or_create_oidc_user_refuses_to_take_over_linked_email(db):
    company = await make_company(db, "takeover.com")
    await get_or_create_oidc_user(db, company.id, "https://issuer.takeover.com", "sub-a", "x@takeover.com")

    with pytest.raises(ValueError, match="already linked"):
        await get_or_create_oidc_user(
            db, company.id, "https://issuer.takeover.com", "sub-b", "x@takeover.com"
        )


@pytest.mark.asyncio
async def test_get_or_create_oidc_user_does_not_cross_companies(db):
    company_a = await make_company(db, "tenant-a.com")
    company_b = await make_company(db, "tenant-b.com")
    user_a = await get_or_create_oidc_user(db, company_a.id, "https://shared-idp", "sub-1", "u@tenant-a.com")

    # Two companies sharing one IdP: the same person gets a separate user in each company.
    user_b = await get_or_create_oidc_user(db, company_b.id, "https://shared-idp", "sub-1", "u@tenant-b.com")

    assert user_b.id != user_a.id
    assert user_a.company_id == company_a.id
    assert user_b.company_id == company_b.id
