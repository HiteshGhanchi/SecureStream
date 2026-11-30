from pathlib import Path

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")
    database_url: str

    # Access tokens are signed RS256 with this private key (PEM). Generate one with
    # `python generate_signing_key.py <path>`. Public keys of previous signing keys stay in
    # the JWKS during a rotation so tokens they signed keep verifying until they expire.
    jwt_private_key_path: Path
    jwt_previous_public_key_paths: list[Path] = []
    jwt_issuer: str = "securestream-auth"
    jwt_audience: list[str] = ["api-gateway", "media-service"]
    access_token_expire_minutes: int = Field(default=10, ge=1, le=60)

    # Refresh tokens: each one lives this many days unless used (it is replaced on every use),
    # and a login session ends after the absolute limit however often it is refreshed.
    refresh_token_idle_days: int = Field(default=7, ge=1)
    refresh_token_absolute_days: int = Field(default=30, ge=1)

    # Cookies are Secure unless explicitly turned off (only for plain-http local development).
    cookie_secure: bool = True

    # Where the browser goes after the OIDC callback. Errors get `?error=<code>` appended.
    login_success_redirect_url: str = "http://localhost:5173/"
    login_error_redirect_url: str = "http://localhost:5173/login"

    # Base URL the company IdP redirects back to after login (callback lands on /auth/callback).
    oidc_redirect_base_url: str
    # Calls to company IdPs: timeout per request, and how long discovery and key sets are cached.
    oidc_http_timeout_seconds: float = 5.0
    oidc_discovery_ttl_seconds: int = 3600
    oidc_jwks_ttl_seconds: int = 600
    # Server-to-server calls to an IdP (discovery, JWKS, token) replace these URL prefixes, for
    # when auth reaches the IdP at a different address than browsers do. Dev compose maps
    # http://localhost:8080 (Keycloak as the browser sees it) to http://keycloak:8080. Issuer
    # checks always use the configured, public issuer URL.
    oidc_backchannel_rewrites: dict[str, str] = {}


settings = Settings()
