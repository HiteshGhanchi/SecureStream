"""Plans as data (F10): the seeded catalog and the public plans endpoint."""

import pytest
from httpx import ASGITransport, AsyncClient

from app.core.db import get_db
from app.main import app
from app.models.db_models import Company, Plan

pytestmark = pytest.mark.integration

GIB = 1024**3


@pytest.fixture
async def client(db):
    async def override_get_db():
        yield db

    app.dependency_overrides[get_db] = override_get_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c
    app.dependency_overrides.clear()


async def test_plans_are_public_and_ordered_cheapest_first(client):
    response = await client.get("/auth/billing/plans")  # no token
    assert response.status_code == 200
    plans = response.json()["plans"]
    assert [p["id"] for p in plans] == ["free", "pro", "business"]
    free = plans[0]
    assert free["limits"] == {
        "storage_bytes": 5 * GIB,
        "transcode_minutes_per_month": 60,
        "seats": 3,
        "active_links": 10,
        "max_upload_bytes": 1 * GIB,
        "leak_tracing": False,
    }
    business = plans[2]
    assert business["limits"]["active_links"] is None  # null means unlimited
    assert business["limits"]["leak_tracing"] is True


async def test_companies_must_name_a_known_plan(db):
    db.add(Company(name="x", domain="x.test", plan="platinum"))
    with pytest.raises(Exception, match="companies_plan_fkey"):
        await db.flush()


async def test_new_companies_start_on_free(db):
    company = Company(name="y", domain="y.test")
    db.add(company)
    await db.flush()
    await db.refresh(company)
    assert company.plan == "free"
    assert (await db.get(Plan, "free")).rank == 0
