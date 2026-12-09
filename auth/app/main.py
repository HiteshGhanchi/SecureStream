from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from sqlalchemy import text
from starlette.exceptions import HTTPException

from app.core.config import settings
from app.core.db import engine
from app.core.keys import get_jwks
from app.core.limits import BodyLimitMiddleware
from app.core.metrics import start_metrics_server
from app.core.observability import RequestContextMiddleware, configure_logging, request_id_var
from app.routers.auth_router import router as auth_router
from app.routers.billing_router import router as billing_router
from app.routers.company_router import router as company_router
from app.routers.onboarding_router import router as onboarding_router


@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    # Load the signing key (and any previous public keys) now, so a missing or bad key
    # stops start-up instead of failing the first login.
    get_jwks()
    server = None
    if settings.metrics_port is not None:
        server = start_metrics_server(settings.metrics_port)
    try:
        yield
    finally:
        if server is not None:
            server.shutdown()
            server.server_close()
        await engine.dispose()


configure_logging(settings.log_level)

# No API docs routes at runtime: the spec is generated at build time into openapi.json
# (`python -m app.openapi_export`), and a test keeps it in step with the code (F13).
app = FastAPI(
    title="SecureStream Auth Service",
    version="1.0.0",
    lifespan=lifespan,
    docs_url=None,
    redoc_url=None,
    openapi_url=None,
)
# Inside the request context, so a 413 carries the request id and is logged.
app.add_middleware(BodyLimitMiddleware)
app.add_middleware(RequestContextMiddleware)


# Error bodies carry the request id, so a user's report can be matched to the logs.
@app.exception_handler(HTTPException)
async def http_error(_: Request, exc: HTTPException) -> JSONResponse:
    return JSONResponse(
        status_code=exc.status_code,
        content={"detail": exc.detail, "request_id": request_id_var.get()},
        headers=exc.headers,
    )


@app.exception_handler(RequestValidationError)
async def validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
    return JSONResponse(
        status_code=422,
        content={"detail": jsonable_encoder(exc.errors()), "request_id": request_id_var.get()},
    )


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
