"""Billing reconciliation job (F13, ADR 0014).

    python -m app.jobs.reconcile_billing              # dry run, once: report what would change
    python -m app.jobs.reconcile_billing --apply      # repair, once
    python -m app.jobs.reconcile_billing --apply --interval 21600   # repair now, then every 6 hours

One summary line (JSON) per run, ids only. A run that finds something a person must look at exits 1
(once) or logs a warning (loop). Only one run at a time across replicas: a Postgres advisory lock,
and a run that cannot take it skips. The provider is the configured one: Paddle's API with
BILLING_PROVIDER=paddle, otherwise the simulated provider's stored events (FakeReader).
"""

import argparse
import asyncio
import contextlib
import logging
import signal
import sys
from typing import cast

from sqlalchemy import text

from app.billing.reconcile import BillingReader, FakeReader, ReconcileReport, reconcile
from app.core.config import settings
from app.core.db import async_session_factory, engine
from app.core.observability import configure_logging

logger = logging.getLogger("auth.reconcile")

# Any fixed number; only this job takes it.
LOCK_KEY = 0x5EC5_B111

EXIT_OK, EXIT_FINDINGS, EXIT_ERROR = 0, 1, 2


def _reader(session) -> BillingReader:
    if settings.billing_provider == "paddle":
        from app.billing.registry import get_provider

        return cast(BillingReader, get_provider())
    return FakeReader(session)


async def run_once(*, apply: bool) -> ReconcileReport | None:
    """One reconciliation under the advisory lock. None if another run holds it."""
    async with engine.connect() as lock_conn:
        if not await lock_conn.scalar(text("select pg_try_advisory_lock(:k)"), {"k": LOCK_KEY}):
            logger.info("reconcile skipped: another run holds the lock")
            return None
        try:
            async with async_session_factory() as session:
                report = await reconcile(session, _reader(session), apply=apply)
        finally:
            await lock_conn.execute(text("select pg_advisory_unlock(:k)"), {"k": LOCK_KEY})
    level = logging.WARNING if report.needs_attention else logging.INFO
    logger.log(level, "reconcile finished", extra={"fields": {"apply": apply, **report.summary()}})
    return report


async def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("--apply", action="store_true", help="repair (default: dry run)")
    parser.add_argument("--interval", type=int, default=0, help="seconds between runs; 0 runs once")
    args = parser.parse_args(argv)
    configure_logging(settings.log_level)

    if args.interval <= 0:
        try:
            report = await run_once(apply=args.apply)
        except Exception:
            logger.exception("reconcile failed")
            return EXIT_ERROR
        finally:
            await engine.dispose()
        return EXIT_FINDINGS if report is not None and report.needs_attention else EXIT_OK

    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stop.set)
    while not stop.is_set():
        try:
            await run_once(apply=args.apply)
        except Exception:
            # The next run tries again; a failure is logged, never fatal.
            logger.exception("reconcile failed")
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(stop.wait(), timeout=args.interval)
    await engine.dispose()
    return EXIT_OK


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
