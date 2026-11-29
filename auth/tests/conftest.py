import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.core.config import settings
from app.services import oidc_provider


@pytest.fixture(autouse=True)
def clear_oidc_caches():
    """Discovery and JWKS caches are module-level; start every test with them empty."""
    oidc_provider.clear_caches()
    yield
    oidc_provider.clear_caches()


@pytest.fixture(scope="session")
def migrated_database() -> str:
    """Bring the test database to the latest migration, the same way deployments do.

    Integration tests run against the schema the migrations produce, never one built from
    the models, so a model change without a migration fails here (see test_migrations.py).
    Only point DATABASE_URL at a throwaway database.
    """
    command.upgrade(Config("alembic.ini"), "head")
    return settings.database_url


@pytest.fixture
async def db(migrated_database):
    """An AsyncSession inside an outer transaction that is rolled back after the test.

    Commits and flushes in the code under test become savepoints, so every test starts
    from the same empty, migrated schema.
    """
    engine = create_async_engine(migrated_database)
    async with engine.connect() as connection:
        transaction = await connection.begin()
        session = AsyncSession(
            bind=connection, expire_on_commit=False, join_transaction_mode="create_savepoint"
        )
        try:
            yield session
        finally:
            await session.close()
            await transaction.rollback()
    await engine.dispose()
