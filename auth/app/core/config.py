from pathlib import Path
from typing import Literal, Self

from pydantic import Field, SecretStr, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.core.file_env import apply_file_env
from app.core.origins import validate_origins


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

    # CSRF: browser requests to cookie endpoints must come from one of these origins. Each must be an
    # exact origin (validated at start-up).
    csrf_trusted_origins: list[str] = ["http://localhost:5173", "http://localhost:8001"]

    # Billing (F10, ADR 0010). "paddle" talks to Paddle's sandbox; live payments are deliberately
    # impossible this round (docs/PADDLE_GO_LIVE.md lists what going live needs). "fake" simulates
    # Paddle locally (signed webhooks, no network, and dev endpoints that complete a checkout
    # without paying), so it must be chosen explicitly: dev compose and the tests do. A deployment
    # that forgets the setting gets the real provider, which refuses to start without its keys.
    billing_provider: Literal["fake", "paddle"] = "paddle"
    paddle_environment: Literal["sandbox"] = "sandbox"
    paddle_api_key: SecretStr | None = None
    # Publishable client-side token for Paddle.js (test_... in sandbox).
    paddle_client_token: str | None = None
    # Secret of the webhook notification destination; the fake provider signs with it too.
    paddle_webhook_secret: SecretStr = Field(min_length=32)
    # Paddle catalog ids: product -> plan (webhooks), plan -> price (new checkouts).
    paddle_product_ids: dict[str, str] = {}
    paddle_price_ids: dict[str, str] = {}
    paddle_http_timeout_seconds: float = 4.0
    # Accepted age of a webhook's signed timestamp. Replays are harmless (events are idempotent);
    # Paddle's SDKs use 5 s, too tight for container clock skew.
    billing_webhook_tolerance_seconds: int = Field(default=60, ge=5, le=600)
    # Where the fake provider delivers its signed webhooks (through the gateway in compose).
    billing_fake_webhook_url: str = "http://localhost:8000/auth/billing/webhooks/paddle"

    # Operations (F11): JSON log level, and the port that serves Prometheus metrics. No port means
    # no metrics server (tests, bare runs). Never the app port, so /metrics is not reachable through it.
    log_level: str = "INFO"
    metrics_port: int | None = Field(default=None, ge=1, le=65535)

    @field_validator("csrf_trusted_origins")
    @classmethod
    def origins_are_exact(cls, origins: list[str]) -> list[str]:
        return validate_origins(origins)

    @model_validator(mode="after")
    def check_billing(self) -> Self:
        if self.billing_provider == "paddle":
            key = self.paddle_api_key.get_secret_value() if self.paddle_api_key else ""
            if not key.startswith("pdl_sdbx_apikey_"):
                raise ValueError(
                    "PADDLE_API_KEY must be a sandbox key (pdl_sdbx_apikey_...); live is not allowed yet"
                )
            if not (self.paddle_client_token or "").startswith("test_"):
                raise ValueError("PADDLE_CLIENT_TOKEN must be a sandbox client token (test_...)")
            for name, ids in (
                ("PADDLE_PRICE_IDS", self.paddle_price_ids),
                ("PADDLE_PRODUCT_IDS", self.paddle_product_ids),
            ):
                plans = set(ids) if name == "PADDLE_PRICE_IDS" else set(ids.values())
                if plans != {"pro", "business"}:
                    raise ValueError(f"{name} must map exactly the paid plans pro and business")
        return self

    @model_validator(mode="after")
    def check_keks(self) -> Self:
        if self.secrets_active_kek not in self.secrets_keks:
            raise ValueError("SECRETS_ACTIVE_KEK must be one of the ids in SECRETS_KEKS")
        short = [kid for kid, value in self.secrets_keks.items() if len(value) < 32]
        if short:
            raise ValueError(f"SECRETS_KEKS entries must be at least 32 characters: {', '.join(short)}")
        return self


# Secrets as files (`NAME_FILE`) are read before the settings, see file_env.py.
SECRET_FILE_NAMES = ("DATABASE_URL", "SECRETS_KEKS", "PADDLE_WEBHOOK_SECRET", "PADDLE_API_KEY")
apply_file_env(names=SECRET_FILE_NAMES)
settings = Settings()
