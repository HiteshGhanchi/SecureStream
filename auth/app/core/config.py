from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8")
    database_url: str
    jwt_secret: str
    jwt_algorithm: str = "HS256"
    access_token_expire_minutes: int = 30
    # Base URL the company IdP redirects back to after login (callback lands on /auth/callback).
    oidc_redirect_base_url: str
    # Calls to company IdPs: timeout per request, and how long discovery and key sets are cached.
    oidc_http_timeout_seconds: float = 5.0
    oidc_discovery_ttl_seconds: int = 3600
    oidc_jwks_ttl_seconds: int = 600


settings = Settings()
