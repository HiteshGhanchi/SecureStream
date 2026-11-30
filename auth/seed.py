import asyncio
from datetime import UTC, datetime

from sqlalchemy import select

from app.core.db import async_session_factory, engine
from app.core.secrets_box import get_box, oidc_secret_context
from app.models.db_models import Company, Role, User

# Dev-only tenants, each backed by a realm in keycloak/import/. Verified domains with SSO
# connected, and one owner each (linked to their Keycloak account on first login).
# The client secrets only work against the local Keycloak.
DEV_COMPANIES = [
    {
        "name": "Company A",
        "domain": "companya.com",
        "oidc_issuer_url": "http://localhost:8080/realms/companya",
        "oidc_client_id": "securestream-auth",
        "oidc_client_secret": "dev-only-companya-secret-do-not-use-in-prod",  # noqa: S105
        "owner": "alice@companya.com",
    },
    {
        "name": "Company B",
        "domain": "companyb.com",
        "oidc_issuer_url": "http://localhost:8080/realms/companyb",
        "oidc_client_id": "securestream-auth",
        "oidc_client_secret": "dev-only-fixed-secret-do-not-use-in-prod",  # noqa: S105
        "owner": "testuser@companyb.com",
    },
]


async def seed() -> None:
    async with async_session_factory() as session:
        for data in DEV_COMPANIES:
            company = await session.scalar(
                select(Company).where(
                    Company.domain == data["domain"], Company.domain_verified_at.is_not(None)
                )
            )
            if company is None:
                company = Company(
                    name=data["name"],
                    domain=data["domain"],
                    oidc_issuer_url=data["oidc_issuer_url"],
                    oidc_client_id=data["oidc_client_id"],
                )
                company.domain_verified_at = datetime.now(UTC)
                session.add(company)
                await session.flush()
                company.oidc_client_secret_enc = get_box().encrypt(
                    data["oidc_client_secret"], oidc_secret_context(company.id)
                )
                print(f"Seeded company '{data['domain']}'.")
            else:
                print(f"Company '{data['domain']}' already exists.")

            owner = await session.scalar(
                select(User).where(User.company_id == company.id, User.email == data["owner"])
            )
            if owner is None:
                session.add(User(company_id=company.id, email=data["owner"], role=Role.owner))
                print(f"Seeded owner '{data['owner']}'.")
            elif owner.role != Role.owner:
                owner.role = Role.owner
                print(f"Made '{data['owner']}' an owner.")
        await session.commit()

    await engine.dispose()


if __name__ == "__main__":
    asyncio.run(seed())
