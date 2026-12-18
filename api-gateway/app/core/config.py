from typing import Self

from pydantic import BaseModel, Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.core.file_env import apply_file_env
from app.core.origins import validate_origins


class PlanLimit(BaseModel):
    """Requests allowed per rate-limit window for one plan."""

    user: int = Field(ge=1)  # per signed-in user
    company: int = Field(ge=1)  # all users of one company together


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")

    # Access tokens are RS256, verified with auth's public keys (ADR 0002).
    auth_jwks_url: str = "http://localhost:8000/auth/.well-known/jwks.json"
    jwt_issuer: str = "securestream-auth"
    jwt_audience: str = "api-gateway"
    jwks_cache_seconds: int = 300
    jwks_timeout_seconds: float = 3.0
    # Unknown kids refetch the key set at most this often, so junk tokens cannot hammer auth.
    jwks_min_refresh_seconds: int = 30

    # Upstreams, routed by path prefix. Paths are forwarded unchanged (no prefix stripping).
    auth_service_url: str = "http://localhost:8000"
    media_service_url: str = "http://localhost:8002"
    # Video bytes never pass through the gateway (uploads and playback go to storage with
    # presigned URLs, ADR 0005), so request and response bodies are small and these are short.
    upstream_connect_timeout_seconds: float = 2.0
    upstream_read_timeout_seconds: float = 30.0
    upstream_write_timeout_seconds: float = 30.0
    upstream_pool_timeout_seconds: float = 2.0
    upstream_max_connections: int = 200
    upstream_max_keepalive_connections: int = 50

    # Rate limits (ADR 0007): sliding window in Redis, fail open when Redis is down.
    redis_url: str = "redis://localhost:6379/0"
    redis_timeout_seconds: float = 0.25
    rate_limit_window_seconds: int = Field(default=60, ge=1)
    rate_limit_anonymous: int = Field(default=30, ge=1)  # per client IP, public endpoints
    # Per client IP for playlists and heartbeats: one viewer makes several requests a minute, and
    # an office behind one NAT address may have many viewers.
    rate_limit_playback: int = Field(default=600, ge=1)
    # Per client IP for payment-provider webhooks: Paddle can send a burst of events after a
    # checkout, from a few addresses. Its own bucket, so it never shares the anonymous one.
    rate_limit_webhook: int = Field(default=120, ge=1)
    rate_limit_plans: dict[str, PlanLimit] = {
        "free": PlanLimit(user=60, company=300),
        "pro": PlanLimit(user=300, company=1500),
        "business": PlanLimit(user=600, company=6000),
    }
    rate_limit_default_plan: str = "free"
    # After a Redis error, skip rate limiting for this long instead of waiting on Redis per request.
    rate_limit_redis_retry_seconds: float = 5.0

    public_paths: list[str] = [
        "/auth/login-init",
        "/auth/callback",
        "/auth/refresh",
        "/auth/logout",
        "/auth/logout-all",
        "/auth/.well-known/jwks.json",
        "/auth/signup",
        "/auth/magic-link/consume",
        # Billing (F10): the plan catalog (landing page), and Paddle's webhook, which auth verifies
        # by its signature instead of an access token.
        "/auth/billing/plans",
        "/auth/billing/webhooks/paddle",
    ]
    webhook_paths: list[str] = ["/auth/billing/webhooks/paddle"]
    # Whole subtrees without an access token: share-link recipients and playback playlists carry
    # their own tokens, which media-service verifies.
    public_path_prefixes: list[str] = ["/api/media/share/", "/api/media/playback/"]
    playback_path_prefix: str = "/api/media/playback/"
    trusted_proxies: list[str] = []
    # Browser origins allowed to call the API with credentials (the frontend). Each must be an exact
    # origin (validated at start-up); an empty list means no browser access (API clients only).
    cors_allowed_origins: list[str] = []

    # Request limits (F12): over them the gateway answers 431, 414 and 413 without forwarding.
    max_header_bytes: int = Field(default=16384, ge=1024)
    max_url_bytes: int = Field(default=8192, ge=256)
    max_body_bytes: int = Field(default=65536, ge=1024)
    # Payment-provider webhooks carry whole subscription objects; auth caps them at the same size.
    max_webhook_body_bytes: int = Field(default=262144, ge=1024)

    # Strict-Transport-Security on every response, in seconds; 0 (the default) sends none. Turn it on
    # only where the gateway is reached over https (the deploy round), as browsers ignore it over http.
    hsts_seconds: int = Field(default=0, ge=0)
    hsts_include_subdomains: bool = True

    log_level: str = "INFO"
    # Port that serves Prometheus metrics (F11); unset means no metrics server. Never the app port.
    metrics_port: int | None = Field(default=None, ge=1, le=65535)

    @field_validator("cors_allowed_origins")
    @classmethod
    def origins_are_exact(cls, origins: list[str]) -> list[str]:
        return validate_origins(origins)

    @model_validator(mode="after")
    def default_plan_exists(self) -> Self:
        if self.rate_limit_default_plan not in self.rate_limit_plans:
            raise ValueError("RATE_LIMIT_DEFAULT_PLAN must be one of RATE_LIMIT_PLANS")
        return self

    def routes(self) -> list[tuple[str, str]]:
        """(path prefix, upstream base URL), longest prefix first."""
        routes = [("/auth", self.auth_service_url), ("/api/media", self.media_service_url)]
        return sorted(routes, key=lambda route: len(route[0]), reverse=True)


# Secrets as files (`NAME_FILE`) are read before the settings, see file_env.py.
SECRET_FILE_NAMES = ("REDIS_URL",)
apply_file_env(names=SECRET_FILE_NAMES)
settings = Settings()
