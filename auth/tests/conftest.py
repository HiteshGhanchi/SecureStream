import os
import tempfile
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa


def _write_test_signing_key() -> str:
    """A throwaway RS256 key, so tests never need a key file or secret from the environment."""
    path = Path(tempfile.mkdtemp(prefix="auth-test-keys-")) / "signing-key.pem"
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    return str(path)


# Must run before anything imports app.core.config, which reads the environment once.
os.environ.setdefault("JWT_PRIVATE_KEY_PATH", _write_test_signing_key())
os.environ.setdefault("OIDC_REDIRECT_BASE_URL", "http://localhost:8000")
os.environ.setdefault("SECRETS_KEKS", '{"test-1": "test-secret-kek-material-0123456789abcdef"}')
os.environ.setdefault("SECRETS_ACTIVE_KEK", "test-1")
os.environ.setdefault("BILLING_PROVIDER", "fake")
os.environ.setdefault("PADDLE_WEBHOOK_SECRET", "test-secret-not-real-paddle-webhooks-0123")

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


@pytest.fixture(autouse=True)
def public_dns(monkeypatch):
    """IdP host names resolve to a public address, without touching the network.

    Tests that check the SSRF guard replace this with their own answers.
    """

    async def resolve(host: str) -> list[str]:
        return ["8.8.8.8"]

    monkeypatch.setattr(oidc_provider, "_resolve", resolve)
