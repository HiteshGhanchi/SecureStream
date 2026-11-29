import pytest
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy.ext.asyncio import create_async_engine

from app.models.db_models import Base

pytestmark = pytest.mark.integration


@pytest.mark.asyncio
async def test_models_match_migrations(migrated_database):
    """The migrated schema and the SQLAlchemy models must describe the same tables.

    If this fails, a model changed without a migration (or the other way round):
    run `alembic revision --autogenerate` and review the result.
    """
    engine = create_async_engine(migrated_database)
    async with engine.connect() as connection:
        diff = await connection.run_sync(
            lambda sync_conn: compare_metadata(MigrationContext.configure(sync_conn), Base.metadata)
        )
    await engine.dispose()

    assert diff == []
