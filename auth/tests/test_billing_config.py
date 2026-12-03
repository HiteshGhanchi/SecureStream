"""Billing settings are checked at start-up: only Paddle's sandbox, and complete when used (F10)."""

import pytest
from pydantic import ValidationError

from app.core.config import Settings

BASE = {
    "database_url": "postgresql+asyncpg://u:p@localhost/x",
    "jwt_private_key_path": "unused-key.pem",
    "oidc_redirect_base_url": "http://localhost:8001",
    "secrets_keks": {"k": "0123456789abcdef0123456789abcdef"},
    "secrets_active_kek": "k",
    "paddle_webhook_secret": "test-secret-not-real-0123456789abcdef",
}
PADDLE = {
    "billing_provider": "paddle",
    "paddle_api_key": "pdl_sdbx_apikey_test-secret-not-real",
    "paddle_client_token": "test_abc",
    "paddle_price_ids": {"pro": "pri_1", "business": "pri_2"},
    "paddle_product_ids": {"pro_1": "pro", "pro_2": "business"},
}


def make(**overrides) -> Settings:
    return Settings(_env_file=None, **{**BASE, **overrides})  # type: ignore[call-arg]


def test_the_real_provider_is_the_default_and_needs_its_keys(monkeypatch):
    """Simulated billing completes checkouts without payment, so it is never the default."""
    monkeypatch.delenv("BILLING_PROVIDER", raising=False)
    with pytest.raises(ValidationError, match="PADDLE_API_KEY"):
        make()


def test_fake_provider_needs_no_paddle_account():
    assert make(billing_provider="fake").billing_provider == "fake"


def test_complete_sandbox_settings_are_accepted():
    assert make(**PADDLE).billing_provider == "paddle"


@pytest.mark.parametrize(
    "change",
    [
        {
            "paddle_api_key": "pdl_live_apikey_test-secret-not-real"
        },  # live payments are not allowed this round
        {"paddle_api_key": None},
        {"paddle_client_token": "live_abc"},
        {"paddle_price_ids": {"pro": "pri_1"}},
        {"paddle_product_ids": {"pro_1": "pro"}},
    ],
)
def test_incomplete_or_live_paddle_settings_are_refused(change):
    with pytest.raises(ValidationError):
        make(**{**PADDLE, **change})


def test_the_webhook_secret_must_be_long():
    with pytest.raises(ValidationError):
        make(billing_provider="fake", paddle_webhook_secret="short")
