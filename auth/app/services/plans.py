"""Plans as data (F10): the API view of a plan, and the entitlements carried in access tokens."""

from typing import Any

from app.models.db_models import Plan

# Version of the `ent` claim's shape; bump it when fields change meaning.
ENTITLEMENTS_VERSION = 1


def entitlements(plan: Plan) -> dict[str, Any]:
    """The `ent` access-token claim: the limits media-service enforces (ADR 0010).

    null means unlimited. Seats are not here: auth enforces them itself.
    """
    return {
        "v": ENTITLEMENTS_VERSION,
        "storage_bytes": plan.storage_bytes,
        "transcode_minutes": plan.transcode_minutes_per_month,
        "active_links": plan.active_links,
        "max_upload_bytes": plan.max_upload_bytes,
        "leak_tracing": plan.leak_tracing,
    }


def plan_view(plan: Plan) -> dict[str, Any]:
    return {
        "id": plan.id,
        "name": plan.name,
        "rank": plan.rank,
        "limits": {
            "storage_bytes": plan.storage_bytes,
            "transcode_minutes_per_month": plan.transcode_minutes_per_month,
            "seats": plan.seats,
            "active_links": plan.active_links,
            "max_upload_bytes": plan.max_upload_bytes,
            "leak_tracing": plan.leak_tracing,
        },
        # A placeholder for display; the payment provider holds the real, localised price.
        "list_price_usd_cents": plan.list_price_usd_cents,
    }
