from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from redis.asyncio import Redis
from starlette.responses import Response

from app import metrics, security
from app.core.config import settings
from app.headers import SecurityHeadersMiddleware
from app.limits import RequestLimitsMiddleware
from app.observability import RequestContextMiddleware, configure_logging
from app.proxy import build_client, error_response, forward_request
from app.rate_limit import Limit, RateLimiter, anonymous_limits, identity_limits
from app.security import get_client_ip, get_identity, is_public_path

configure_logging(settings.log_level)

redis = Redis.from_url(
    settings.redis_url,
    decode_responses=True,
    socket_timeout=settings.redis_timeout_seconds,
    socket_connect_timeout=settings.redis_timeout_seconds,
)
rate_limiter = RateLimiter(
    redis,
    window_seconds=settings.rate_limit_window_seconds,
    redis_retry_seconds=settings.rate_limit_redis_retry_seconds,
)

METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "HEAD"]
# Methods browsers may use cross-origin: the ones the frontend sends (Starlette answers OPTIONS).
CORS_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"]


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    app.state.http_client = build_client()
    server = metrics.start_metrics_server(settings.metrics_port) if settings.metrics_port else None
    try:
        yield
    finally:
        if server is not None:
            server.shutdown()
            server.server_close()
        await app.state.http_client.aclose()
        await redis.aclose()


# No docs: the gateway has no API of its own; every other path is routed upstream.
app = FastAPI(
    title="SecureStream API Gateway", lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None
)

# Size limits, inside CORS so the browser can read a 413 (and tell the user why).
app.add_middleware(RequestLimitsMiddleware)
# CORS answers preflight OPTIONS before routing and authentication (a preflight carries no token).
# Origins are validated in config; this guards against a wildcard reaching a credentialed policy.
if "*" in settings.cors_allowed_origins:
    raise RuntimeError("CORS_ALLOWED_ORIGINS must list exact origins, not '*'")
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_allowed_origins,
    allow_credentials=True,
    allow_methods=CORS_METHODS,
    allow_headers=["Authorization", "Content-Type", "X-Request-Id"],
    expose_headers=["X-Request-Id", "Retry-After"],
    max_age=600,
)
# Every response (including CORS and errors) carries the request id and is logged.
app.add_middleware(RequestContextMiddleware)
# Outermost, so the request-context 500 gets the security headers too.
app.add_middleware(SecurityHeadersMiddleware)


@app.get("/health", tags=["ops"], summary="Liveness")
async def health() -> dict[str, str]:
    """Liveness: the process is up and serving requests."""
    return {"status": "ok"}


@app.get(
    "/ready",
    tags=["ops"],
    summary="Readiness",
    responses={503: {"description": "Auth's signing keys are not loaded, so tokens cannot be verified."}},
)
async def ready() -> JSONResponse:
    """Readiness: auth's signing keys are loaded, so tokens can be verified.

    Redis is reported but does not make the gateway unready: rate limiting fails open (ADR 0007).
    """
    keys_loaded = await security.jwks_cache.has_keys()
    try:
        await redis.ping()
        redis_status = "up"
    except Exception:
        redis_status = "down"
    body = {
        "status": "ok" if keys_loaded else "unavailable",
        "signing_keys": "loaded" if keys_loaded else "unavailable",
        "redis": redis_status,
    }
    return JSONResponse(status_code=200 if keys_loaded else 503, content=body)


def resolve_upstream(path: str) -> str | None:
    for prefix, base in settings.routes():
        if path == prefix or path.startswith(prefix + "/"):
            return base
    return None


def has_dot_segments(path: str) -> bool:
    return any(segment in (".", "..") for segment in path.split("/"))


def plan_limits(plan: str | None) -> tuple[int, int]:
    limit = (
        settings.rate_limit_plans.get(plan or "")
        or settings.rate_limit_plans[settings.rate_limit_default_plan]
    )
    return limit.user, limit.company


@app.api_route("/{path:path}", methods=METHODS, include_in_schema=False)
async def gateway(request: Request, path: str) -> Response:
    request_id: str = request.state.request_id
    decoded_path = request.url.path
    client_ip = get_client_ip(request)
    request.state.client_ip = client_ip

    # Decoded, so "%2e%2e" is caught too. Upstreams never see a path that could escape its prefix.
    if has_dot_segments(decoded_path):
        return error_response(400, "Invalid path", request_id)
    upstream = resolve_upstream(decoded_path)
    if upstream is None:
        return error_response(404, "Not found", request_id)
    request.state.upstream = upstream

    if decoded_path.startswith(settings.playback_path_prefix) and is_public_path(decoded_path):
        bucket = "playback"
        limits = [Limit("ip", f"gateway:rl:playback:{client_ip}", settings.rate_limit_playback)]
    elif decoded_path in settings.webhook_paths:
        bucket = "webhook"
        limits = [Limit("ip", f"gateway:rl:webhook:{client_ip}", settings.rate_limit_webhook)]
    elif is_public_path(decoded_path):
        bucket = "anonymous"
        limits = anonymous_limits(client_ip, settings.rate_limit_anonymous)
    else:
        bucket = "plan"
        identity = await get_identity(request)
        request.state.identity = identity
        user_requests, company_requests = plan_limits(identity.plan)
        limits = identity_limits(identity.user_id, identity.company_id, user_requests, company_requests)

    decision = await rate_limiter.check(limits, request_id)
    if decision.degraded:
        metrics.RATE_LIMIT_FAIL_OPEN.inc()
    if not decision.allowed:
        refused_by = decision.refused_by.name if decision.refused_by else "limit"
        metrics.RATE_LIMIT_REFUSALS.labels(bucket, refused_by).inc()
        response = error_response(429, f"Rate limit exceeded ({refused_by})", request_id)
        response.headers["Retry-After"] = str(decision.retry_after)
        return response

    return await forward_request(request.app.state.http_client, request, upstream, request_id, client_ip)
