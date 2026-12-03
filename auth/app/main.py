from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from sqlalchemy import text

from app.core.db import engine
from app.core.keys import get_jwks
from app.routers.auth_router import router as auth_router
from app.routers.billing_router import router as billing_router
from app.routers.company_router import router as company_router
from app.routers.onboarding_router import router as onboarding_router


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    # Load the signing key (and any previous public keys) now, so a missing or bad key
    # stops start-up instead of failing the first login.
    get_jwks()
    yield
    await engine.dispose()


app = FastAPI(title="SecureStream Auth Service", lifespan=lifespan)

app.include_router(auth_router)
app.include_router(onboarding_router)
app.include_router(company_router)
app.include_router(billing_router)


@app.get("/health", tags=["ops"])
async def health() -> dict[str, str]:
    """Liveness: the process is up and serving requests."""
    return {"status": "ok"}


@app.get("/ready", tags=["ops"])
async def ready() -> JSONResponse:
    """Readiness: dependencies (Postgres) are reachable."""
    try:
        async with engine.connect() as conn:
            await conn.execute(text("SELECT 1"))
    except Exception:
        return JSONResponse(status_code=503, content={"status": "unavailable", "database": "down"})
    return JSONResponse(content={"status": "ok", "database": "up"})
