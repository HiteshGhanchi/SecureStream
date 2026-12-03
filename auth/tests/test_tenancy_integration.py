"""Cross-tenant matrix for auth (F12).

Company B's owner (the top role, so a 403 cannot hide a leak) calls every route that names a user,
invoice or checkout of company A, and must get the same 404 as for an id that does not exist, with
nothing changed. Routes without such an id act on the caller's own company, which comes from the
token; their reads must show only B. The coverage test fails when a signed-in route is added
without being listed here.
"""

import pytest
from fastapi.routing import APIRoute
from sqlalchemy import func, select

from app.core.deps import current_user
from app.main import app
from app.models.db_models import BillingCheckout, BillingSubscription, Company, User
from app.routers import auth_router, billing_router, company_router, onboarding_router
from tests.test_billing_fake_integration import auth, client, company, subscribe  # noqa: F401  (fixture)

# The client fixture is imported, so pytest arguments shadow the import.
# ruff: noqa: F811

pytestmark = pytest.mark.integration

# (method, route template, request body): each with a path parameter naming one of A's records.
ID_ROUTES = [
    ("PATCH", "/auth/company/users/{user_id}", {"is_active": False}),
    ("GET", "/auth/billing/invoices/{transaction_id}/pdf", None),
    ("POST", "/auth/billing/dev/checkouts/{transaction_id}/complete", None),
]
# Routes that act only on the caller's company (from the token). The reads are checked below.
TOKEN_READS = ["/auth/me", "/auth/company", "/auth/company/users", "/auth/billing", "/auth/billing/invoices"]
# Writes with a plausible body; each is called by B and must leave A exactly as it was.
TOKEN_WRITES = [
    ("PATCH", "/auth/company", {"name": "pwned"}),
    ("POST", "/auth/company/domain/verify", None),
    ("PUT", "/auth/company/domain/simulated-txt", {"value": "x"}),
    (
        "PUT",
        "/auth/company/sso",
        {"issuer_url": "http://idp.example.com", "client_id": "c", "client_secret": "s"},
    ),
    ("DELETE", "/auth/company/sso", None),
    ("POST", "/auth/company/users", {"email": "new@b-tenancy.com", "role": "creator"}),
    ("POST", "/auth/billing/checkout", {"plan": "business"}),
    ("POST", "/auth/billing/subscription/preview", {"plan": "business"}),
    ("POST", "/auth/billing/subscription/change", {"plan": "business"}),
    ("POST", "/auth/billing/subscription/cancel", None),
    ("POST", "/auth/billing/subscription/keep", None),
    ("POST", "/auth/billing/subscription/resume", None),
    ("POST", "/auth/billing/portal", None),
    ("POST", "/auth/billing/dev/simulate", {"scenario": "past_due"}),
]

A_DOMAIN = "a-tenancy.com"


@pytest.fixture
async def tenants(client, db):
    _, owner_a, creator_a = await company(db, A_DOMAIN)
    _, owner_b, _ = await company(db, "b-tenancy.com")
    transaction_id = await subscribe(client, owner_a)
    return {
        "user_id": creator_a.id,
        "transaction_id": transaction_id,
        "owner_b": owner_b,
        "creator_a": creator_a,
        "company_a": creator_a.company_id,
    }


async def company_state(db, company_id: int) -> dict:
    """Everything about a company that another company's request could change (plain columns,
    read fresh from the database)."""
    await db.flush()

    async def rows(*columns, where):
        return sorted(tuple(r) for r in (await db.execute(select(*columns).where(where))).all())

    return {
        "company": await rows(
            Company.name,
            Company.plan,
            Company.domain_verified_at,
            Company.oidc_issuer_url,
            Company.oidc_client_id,
            where=Company.id == company_id,
        ),
        "users": await rows(User.email, User.role, User.is_active, where=User.company_id == company_id),
        "checkouts": await rows(
            BillingCheckout.id, BillingCheckout.status, where=BillingCheckout.company_id == company_id
        ),
        "subscriptions": await rows(
            BillingSubscription.id,
            BillingSubscription.status,
            BillingSubscription.plan_id,
            where=BillingSubscription.company_id == company_id,
        ),
    }


def fill(template: str, values: dict) -> str:
    return template.format(
        **{k: values[k] for k in ("user_id", "transaction_id") if "{" + k + "}" in template}
    )


@pytest.mark.parametrize(("method", "template", "body"), ID_ROUTES)
async def test_another_companys_ids_answer_404_like_missing_ones(client, db, tenants, method, template, body):
    missing = {"user_id": 2_000_000_000, "transaction_id": "txn_doesnotexist0000000000000"}
    active_before = await db.scalar(select(func.count()).select_from(User).where(User.is_active))
    a_before = await company_state(db, tenants["company_a"])

    attack = await client.request(
        method, fill(template, tenants), json=body, headers=auth(tenants["owner_b"])
    )
    control = await client.request(
        method, fill(template, missing), json=body, headers=auth(tenants["owner_b"])
    )

    assert attack.status_code == 404, attack.text
    assert {**attack.json(), "request_id": None} == {**control.json(), "request_id": None}
    await db.refresh(tenants["creator_a"])
    assert tenants["creator_a"].is_active
    assert await db.scalar(select(func.count()).select_from(User).where(User.is_active)) == active_before
    assert await company_state(db, tenants["company_a"]) == a_before


@pytest.mark.parametrize(("method", "path", "body"), TOKEN_WRITES)
async def test_token_scoped_writes_never_touch_another_company(client, db, tenants, method, path, body):
    a_before = await company_state(db, tenants["company_a"])
    response = await client.request(method, path, json=body, headers=auth(tenants["owner_b"]))
    assert response.status_code < 500, response.text
    assert await company_state(db, tenants["company_a"]) == a_before


@pytest.mark.parametrize("path", TOKEN_READS)
async def test_token_scoped_reads_show_only_the_callers_company(client, tenants, path):
    response = await client.get(path, headers=auth(tenants["owner_b"]))
    assert response.status_code == 200, response.text
    assert A_DOMAIN not in response.text
    assert tenants["transaction_id"] not in response.text


def _uses_current_user(dependant) -> bool:
    return dependant.call is current_user or any(_uses_current_user(d) for d in dependant.dependencies)


def test_every_signed_in_route_is_in_the_matrix():
    # The routers are walked directly (FastAPI 0.141 no longer flattens included routers into
    # app.routes); the router count below makes sure none is missing from this list.
    listed = (
        {(m, t) for m, t, _ in ID_ROUTES}
        | {("GET", p) for p in TOKEN_READS}
        | {(m, p) for m, p, _ in TOKEN_WRITES}
    )
    declared = set()
    for module in (auth_router, onboarding_router, company_router, billing_router):
        for route in module.router.routes:
            if isinstance(route, APIRoute) and _uses_current_user(route.dependant):
                declared |= {(method, route.path) for method in route.methods}
    assert declared, "no signed-in routes found"
    included = sum(1 for route in app.routes if type(route).__name__ == "_IncludedRouter")
    assert included == 4, "a router was added to app.main: add it to the list above"
    assert sorted(declared - listed) == []
    # A route that takes an id must be in the 404 table, not waved through as token-scoped.
    assert (
        sorted((m, p) for m, p in declared if "{" in p and (m, p) not in {(m, t) for m, t, _ in ID_ROUTES})
        == []
    )
