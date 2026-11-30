from typing import Self

from pydantic import model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict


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

    # Migration from the old HS256 tokens: accept them for one access-token lifetime after
    # switching auth to RS256, then turn off. Removed in F3b.
    accept_legacy_hs256: bool = False
    jwt_secret: str | None = None

    redis_url: str = "redis://localhost:6379/0"
    auth_service_url: str = "http://localhost:8000"
    rate_limit_requests: int = 60
    rate_limit_window_seconds: int = 60
    public_paths: list[str] = [
        "/auth/login-init",
        "/auth/callback",
        "/auth/refresh",
        "/auth/logout",
        "/auth/logout-all",
        "/auth/.well-known/jwks.json",
    ]
    trusted_proxies: list[str] = []

    @model_validator(mode="after")
    def legacy_needs_secret(self) -> Self:
        if self.accept_legacy_hs256 and not self.jwt_secret:
            raise ValueError("ACCEPT_LEGACY_HS256 needs JWT_SECRET")
        return self


settings = Settings()
