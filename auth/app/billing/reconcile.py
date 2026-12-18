"""Billing reconciliation (F13, ADR 0014): compare local billing state with the provider's and repair
what a lost or failed webhook left wrong.

Repairs go through the webhook path itself: the provider's current snapshot is applied as a
synthetic `subscription.updated` event with a deterministic id (`rcn_<subscription>_<updated_at>`;
`_r<n>` is added when an earlier attempt for the same snapshot did not apply, so it is tried again).
So the staleness check, the company match, the audit row and idempotency are the same as for real
webhooks, and `companies.plan` keeps a single writer (`recompute_company_plan`).

What is repaired (with `apply`): subscription rows that differ from the provider, subscriptions whose
`subscription.created` never arrived (found through auth's own open checkouts), and company plans.
What is only reported: subscriptions the provider does not know, provider state older than ours,
companies with more than one live subscription, and recent webhooks that matched no company.
"""

import logging
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from typing import Any, Protocol

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.billing.events import SUBSCRIPTION_EVENTS, SubscriptionSnapshot, WebhookEnvelope
from app.models.db_models import BillingCheckout, BillingSubscription, BillingWebhookEvent, Company

logger = logging.getLogger(__name__)

# Canceled subscriptions are still compared for a while (a late cancel or a reactivation).
CANCELED_LOOKBACK = timedelta(days=35)
# Checkouts younger than this may still be completing normally; older than the upper bound, the
# provider's transaction has long expired.
CHECKOUT_MIN_AGE = timedelta(minutes=10)
CHECKOUT_MAX_AGE = timedelta(days=7)
UNMATCHED_LOOKBACK = timedelta(days=7)
# Outcomes of an earlier repair attempt that justify trying the same snapshot again.
# A repair that did not apply is tried again after this long (not on every run: each try is a stored row).
RETRY_AFTER = timedelta(hours=20)
PAID_TRANSACTION_STATUSES = ("completed", "paid")
# Statuses that keep a paid plan (billing_service.ENTITLED_STATUSES).
LIVE_STATUSES = ("trialing", "active", "past_due")


def _parse_time(value: Any) -> datetime:
    if isinstance(value, datetime):
        return value
    return datetime.fromisoformat(str(value).replace("Z", "+00:00"))


@dataclass(frozen=True)
class RemoteSubscription:
    """A subscription as the provider reports it now."""

    raw: dict[str, Any]
    snapshot: SubscriptionSnapshot
    updated_at: datetime

    @property
    def id(self) -> str:
        return self.snapshot.id

    @classmethod
    def from_raw(cls, raw: dict[str, Any], updated_at: datetime | None = None) -> "RemoteSubscription":
        snapshot = SubscriptionSnapshot.model_validate(raw)
        moment = updated_at or _parse_time(raw["updated_at"])
        return cls(raw=raw, snapshot=snapshot, updated_at=moment)


@dataclass(frozen=True)
class RemoteTransaction:
    id: str
    status: str
    subscription_id: str | None
    raw: dict[str, Any]

    @classmethod
    def from_raw(cls, raw: dict[str, Any]) -> "RemoteTransaction":
        return cls(id=raw["id"], status=raw["status"], subscription_id=raw.get("subscription_id"), raw=raw)


class BillingReader(Protocol):
    """Read access to the provider, kept apart from BillingProvider (which only acts)."""

    async def get_subscriptions(self, ids: list[str]) -> dict[str, RemoteSubscription]: ...

    async def get_transaction(self, transaction_id: str) -> RemoteTransaction | None: ...


class FakeReader:
    """The simulated provider keeps no state of its own: what it sent is its truth. So in fake mode
    the "remote" state is the latest stored event per subscription. This catches local rows that
    drifted from the last event, not lost webhooks (those are covered by the tests' readers)."""

    def __init__(self, db: AsyncSession) -> None:
        self._db = db

    async def get_subscriptions(self, ids: list[str]) -> dict[str, RemoteSubscription]:
        if not ids:
            return {}
        sub_id = BillingWebhookEvent.payload["data"]["id"].astext
        rows = await self._db.execute(
            select(sub_id, BillingWebhookEvent.payload, BillingWebhookEvent.occurred_at)
            .where(
                BillingWebhookEvent.event_type.in_(SUBSCRIPTION_EVENTS),
                BillingWebhookEvent.outcome.in_(("applied", "stale", "duplicate")),
                sub_id.in_(ids),
            )
            .order_by(sub_id, BillingWebhookEvent.occurred_at.desc(), BillingWebhookEvent.id.desc())
            .distinct(sub_id)
        )
        return {row[0]: RemoteSubscription.from_raw(row[1]["data"], updated_at=row[2]) for row in rows.all()}

    async def get_transaction(self, transaction_id: str) -> RemoteTransaction | None:
        payload = await self._db.scalar(
            select(BillingWebhookEvent.payload)
            .where(
                BillingWebhookEvent.event_type == "transaction.completed",
                BillingWebhookEvent.payload["data"]["id"].astext == transaction_id,
            )
            .order_by(BillingWebhookEvent.occurred_at.desc())
            .limit(1)
        )
        return RemoteTransaction.from_raw(payload["data"]) if payload else None


@dataclass
class ReconcileReport:
    applied: list[dict[str, Any]] = field(default_factory=list)
    # Repairs that did not take effect (unmatched, ignored or already recorded): a person looks at them.
    failed: list[dict[str, Any]] = field(default_factory=list)
    # Repairs the webhook path judged stale: our row is already newer than the snapshot.
    skipped: list[dict[str, Any]] = field(default_factory=list)
    remote_missing: list[str] = field(default_factory=list)
    # Provider subscriptions whose data could not be read; the rest of the run is not affected.
    unparseable: list[str] = field(default_factory=list)
    remote_older: list[str] = field(default_factory=list)
    multiple_live: list[int] = field(default_factory=list)
    plans_changed: list[dict[str, Any]] = field(default_factory=list)
    unmatched_webhooks: int = 0
    checked_subscriptions: int = 0
    checked_checkouts: int = 0

    @property
    def needs_attention(self) -> bool:
        """Findings a person should look at (repairs are not findings)."""
        return bool(
            self.failed
            or self.unparseable
            or self.remote_missing
            or self.remote_older
            or self.multiple_live
            or self.unmatched_webhooks
        )

    def summary(self) -> dict[str, Any]:
        return {
            "checked_subscriptions": self.checked_subscriptions,
            "checked_checkouts": self.checked_checkouts,
            "applied": self.applied,
            "failed": self.failed,
            "skipped": self.skipped,
            "plans_changed": self.plans_changed,
            "remote_missing": self.remote_missing,
            "unparseable": self.unparseable,
            "remote_older": self.remote_older,
            "multiple_live": self.multiple_live,
            "unmatched_webhooks_7d": self.unmatched_webhooks,
        }


def _differs(local: BillingSubscription, remote: SubscriptionSnapshot, plan: str | None) -> list[str]:
    period = remote.current_billing_period
    change = remote.scheduled_change
    pairs: dict[str, tuple[Any, Any]] = {
        "plan": (local.plan_id, plan),
        "status": (local.status, remote.status),
        "period_starts_at": (local.current_period_starts_at, period.starts_at if period else None),
        "period_ends_at": (local.current_period_ends_at, period.ends_at if period else None),
        "next_billed_at": (local.next_billed_at, remote.next_billed_at),
        "scheduled_change_action": (local.scheduled_change_action, change.action if change else None),
        "scheduled_change_at": (local.scheduled_change_at, change.effective_at if change else None),
        "paused_at": (local.paused_at, remote.paused_at),
        "canceled_at": (local.canceled_at, remote.canceled_at),
    }
    return sorted(name for name, (ours, theirs) in pairs.items() if ours != theirs)


def synthetic_envelope(remote: RemoteSubscription, attempt: int = 0) -> WebhookEnvelope:
    """The provider's snapshot as a webhook event. The id is deterministic, so applying the same
    snapshot twice is a duplicate, never a second change. `attempt` is only above 0 when an earlier
    attempt did not apply (see `_envelope_for`)."""
    stamp = int(remote.updated_at.timestamp() * 1_000_000)
    event_id = f"rcn_{remote.id}_{stamp}"[:56]
    if attempt:
        event_id = f"{event_id}_r{attempt}"
    return WebhookEnvelope(
        event_id=event_id,
        event_type="subscription.updated",
        occurred_at=remote.updated_at,
        data=remote.raw,
    )


async def _envelope_for(db: AsyncSession, remote: RemoteSubscription, now: datetime) -> WebhookEnvelope:
    """The snapshot's event, with a new attempt number when every earlier try for it was recorded
    but did not apply (for example unmatched because a price was not configured yet). Without this,
    such a repair would be a "duplicate" for ever."""
    base = synthetic_envelope(remote)
    attempts = (
        await db.execute(
            select(BillingWebhookEvent.outcome, BillingWebhookEvent.received_at).where(
                BillingWebhookEvent.event_id.like(f"{base.event_id}%"),
            )
        )
    ).all()
    # Nothing tried yet, or one try already applied: the base id (a duplicate is the right answer).
    if not attempts or any(outcome == "applied" for outcome, _ in attempts):
        return base
    # Every earlier try failed (unmatched, ignored or stale): try again, but at most once per RETRY_AFTER.
    if max(received for _, received in attempts) > now - RETRY_AFTER:
        return base
    return synthetic_envelope(remote, attempt=len(attempts))


async def reconcile(
    db: AsyncSession,
    reader: BillingReader,
    *,
    apply: bool,
    now: datetime | None = None,
) -> ReconcileReport:
    """Compare and (with `apply`) repair. Without `apply`, the same work runs and is rolled back, so
    a dry run reports exactly what an applied run would change."""
    # Imported here: billing_service imports the settings, which the reader types do not need.
    from app.services import billing_service

    moment = now or datetime.now(UTC)
    report = ReconcileReport()

    plans_before = dict((await db.execute(select(Company.id, Company.plan))).tuples().all())
    # Decide everything first (reads and provider calls), then apply: an applied run commits after
    # each repair, which expires the rows loaded here.
    to_apply: list[tuple[RemoteSubscription, str, list[str]]] = []

    # 1. Subscriptions we know: compare with the provider.
    local_rows = (
        await db.scalars(
            select(BillingSubscription).where(
                (BillingSubscription.status != "canceled")
                | (BillingSubscription.updated_at >= moment - CANCELED_LOOKBACK)
            )
        )
    ).all()
    report.checked_subscriptions = len(local_rows)
    known = {row.provider_subscription_id for row in local_rows}
    remote_by_id = await reader.get_subscriptions(sorted(known))
    report.unparseable.extend(getattr(reader, "unparseable", []))
    for local in local_rows:
        remote = remote_by_id.get(local.provider_subscription_id)
        if remote is None:
            if local.provider_subscription_id in report.unparseable:
                continue  # it exists at the provider; we just cannot read it
            report.remote_missing.append(local.provider_subscription_id)
            continue
        item = remote.snapshot.items[0].price
        fields = _differs(local, remote.snapshot, billing_service.plan_for_item(item.id, item.product_id))
        if not fields:
            continue
        if remote.updated_at < local.last_event_at:
            report.remote_older.append(local.provider_subscription_id)
            continue
        to_apply.append((remote, "differs", fields))

    # 2. Checkouts that were paid but whose subscription never reached us.
    transaction_ids = (
        await db.scalars(
            select(BillingCheckout.provider_transaction_id).where(
                BillingCheckout.status.in_(("open", "expired")),
                BillingCheckout.provider_transaction_id.is_not(None),
                BillingCheckout.created_at <= moment - CHECKOUT_MIN_AGE,
                BillingCheckout.created_at >= moment - CHECKOUT_MAX_AGE,
            )
        )
    ).all()
    report.checked_checkouts = len(transaction_ids)
    for transaction_id in transaction_ids:
        if transaction_id is None:
            continue
        transaction = await reader.get_transaction(transaction_id)
        if transaction is None or transaction.status not in PAID_TRANSACTION_STATUSES:
            continue
        if not transaction.subscription_id or transaction.subscription_id in known:
            continue
        known.add(transaction.subscription_id)
        fetched = await reader.get_subscriptions([transaction.subscription_id])
        report.unparseable.extend(getattr(reader, "unparseable", []))
        remote = fetched.get(transaction.subscription_id)
        if remote is None:
            if transaction.subscription_id not in report.unparseable:
                report.remote_missing.append(transaction.subscription_id)
            continue
        to_apply.append((remote, "missed_created", ["subscription"]))

    for remote, reason, fields in to_apply:
        envelope = await _envelope_for(db, remote, moment)
        payload = {**envelope.model_dump(mode="json"), "source": "reconcile"}
        outcome = await billing_service.apply_webhook(db, envelope, payload)
        entry = {"subscription": remote.id, "reason": reason, "fields": fields, "outcome": outcome}
        if outcome == "applied":
            report.applied.append(entry)
        elif outcome == "stale":
            report.skipped.append(entry)
        else:
            report.failed.append(entry)
        if apply:
            await db.commit()

    # 3. Company plans follow their live subscriptions.
    company_ids = (await db.scalars(select(BillingSubscription.company_id).distinct())).all()
    for company_id in company_ids:
        # Under the same row lock the webhooks take, so a plan a webhook just committed is not
        # overwritten with one computed from older rows.
        await billing_service._lock_company(db, company_id)  # noqa: SLF001
        await billing_service.recompute_company_plan(db, company_id)
        if apply:
            await db.commit()
    await db.flush()
    plans_after = dict((await db.execute(select(Company.id, Company.plan))).tuples().all())
    report.plans_changed = [
        {"company": cid, "from": plans_before.get(cid), "to": plan}
        for cid, plan in sorted(plans_after.items())
        if plans_before.get(cid) not in (None, plan)
    ]

    # 4. Things only a person can sort out.
    report.multiple_live = list(
        (
            await db.scalars(
                select(BillingSubscription.company_id)
                .where(BillingSubscription.status.in_(LIVE_STATUSES))
                .group_by(BillingSubscription.company_id)
                .having(func.count() > 1)
                .order_by(BillingSubscription.company_id)
            )
        ).all()
    )
    report.unmatched_webhooks = (
        await db.scalar(
            select(func.count())
            .select_from(BillingWebhookEvent)
            .where(
                BillingWebhookEvent.outcome == "unmatched",
                # Real provider webhooks only, not reconcile's own repair attempts.
                ~BillingWebhookEvent.event_id.like("rcn\\_%", escape="\\"),
                BillingWebhookEvent.received_at >= moment - UNMATCHED_LOOKBACK,
            )
        )
        or 0
    )

    if apply:
        await db.commit()
    else:
        await db.rollback()
    return report
