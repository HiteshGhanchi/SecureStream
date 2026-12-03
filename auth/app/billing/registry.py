"""The configured payment provider (settings.billing_provider), replaceable in tests."""

from app.billing.fake import FakeProvider, HttpWebhookSender
from app.billing.paddle import PaddleProvider
from app.billing.provider import BillingProvider
from app.core.config import settings

_provider: BillingProvider | None = None


def get_provider() -> BillingProvider:
    global _provider
    if _provider is None:
        if settings.billing_provider == "paddle":
            key = settings.paddle_api_key  # present: checked at start-up (check_billing)
            if key is None:
                raise RuntimeError("PADDLE_API_KEY is required for BILLING_PROVIDER=paddle")
            _provider = PaddleProvider(key.get_secret_value(), settings.paddle_http_timeout_seconds)
        else:
            sender = HttpWebhookSender(
                settings.billing_fake_webhook_url, settings.paddle_webhook_secret.get_secret_value()
            )
            _provider = FakeProvider(sender)
    return _provider


def set_provider(provider: BillingProvider | None) -> None:
    global _provider
    _provider = provider


def price_id_for(plan: str) -> str:
    """The provider price for a paid plan's new checkouts and plan changes."""
    if settings.billing_provider == "paddle":
        return settings.paddle_price_ids[plan]
    return f"pri_fake_{plan}"
