"""The reconciliation job (F13): one run at a time, exit codes, one JSON summary line."""

import json
import logging

import pytest
from sqlalchemy import text

from app.core.db import engine
from app.jobs import reconcile_billing

pytestmark = pytest.mark.integration


@pytest.fixture(autouse=True)
async def fresh_engine(migrated_database):
    # Alembic's fileConfig (run by the migration fixture) disables loggers that already exist.
    logging.getLogger("auth.reconcile").disabled = False
    # The job uses the app's engine; each test runs in its own event loop.
    yield
    await engine.dispose()


async def test_a_run_skips_while_another_holds_the_lock(caplog):
    caplog.set_level(logging.INFO, logger="auth.reconcile")
    async with engine.connect() as other:
        await other.scalar(text("select pg_advisory_lock(:k)"), {"k": reconcile_billing.LOCK_KEY})
        try:
            assert await reconcile_billing.run_once(apply=False) is None
        finally:
            await other.execute(text("select pg_advisory_unlock(:k)"), {"k": reconcile_billing.LOCK_KEY})
    assert "another run holds the lock" in caplog.text


async def test_a_dry_run_writes_one_summary_line_and_releases_the_lock(capsys):
    code = await reconcile_billing.main([])
    lines = [json.loads(line) for line in capsys.readouterr().out.splitlines() if line.startswith("{")]
    summary = [line for line in lines if line["msg"] == "reconcile finished"]
    assert len(summary) == 1
    assert summary[0]["apply"] is False
    assert "checked_subscriptions" in summary[0]
    assert code in (reconcile_billing.EXIT_OK, reconcile_billing.EXIT_FINDINGS)
    async with engine.connect() as conn:
        assert await conn.scalar(text("select pg_try_advisory_lock(:k)"), {"k": reconcile_billing.LOCK_KEY})
        await conn.execute(text("select pg_advisory_unlock(:k)"), {"k": reconcile_billing.LOCK_KEY})
