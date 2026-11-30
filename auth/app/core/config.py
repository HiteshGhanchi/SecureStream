from pathlib import Path
from typing import Literal, Self

from pydantic import Field, model_validator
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
    # "auth" too: auth's own admin endpoints accept the same access tokens.
    jwt_audience: list[str] = ["api-gateway", "media-service", "auth"]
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

    # Envelope encryption of stored secrets (company IdP client secrets). Key-encryption keys by
    # id, each a random string of at least 32 characters; new secrets use the active one, older ids
    # stay listed until `python rotate_secrets.py` has re-wrapped everything (AUTH_README.md).
    secrets_keks: dict[str, str]
    secrets_active_kek: str

    # Self-serve onboarding and magic links (F8).
    public_app_url: str = "http://localhost:5173"
    magic_link_ttl_minutes: int = Field(default=15, ge=5, le=60)
    magic_links_per_hour: int = Field(default=5, ge=1, le=50)
    # "dns" looks TXT records up for real; "simulated" (dev only) uses records set through
    # PUT /auth/company/domain/simulated-txt.
    dns_verification_mode: Literal["dns", "simulated"] = "dns"
    smtp_url: str = "smtp://localhost:1025"
    mail_from: str = "SecureStream <no-reply@securestream.local>"

    # CSRF: browser requests to cookie endpoints must come from one of these origins.
    csrf_trusted_origins: list[str] = ["http://localhost:5173", "http://localhost:8001"]

    @model_validator(mode="after")
    def check_keks(self) -> Self:
        if self.secrets_active_kek not in self.secrets_keks:
            raise ValueError("SECRETS_ACTIVE_KEK must be one of the ids in SECRETS_KEKS")
        short = [kid for kid, value in self.secrets_keks.items() if len(value) < 32]
        if short:
            raise ValueError(f"SECRETS_KEKS entries must be at least 32 characters: {', '.join(short)}")
        return self


settings = Settings()
