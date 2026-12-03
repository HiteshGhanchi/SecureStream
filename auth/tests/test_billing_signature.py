"""Paddle-Signature verification and webhook payload parsing (F10)."""

import hashlib
import hmac
import json
from pathlib import Path

import pytest

from app.billing.events import SubscriptionSnapshot, TransactionSnapshot, WebhookEnvelope
from app.billing.signature import InvalidSignatureError, sign, verify_paddle_signature

SECRET = "pdl_ntfset_test_secret_0123456789abcdef"
BODY = b'{"event_id":"evt_1","event_type":"subscription.created"}'
NOW = 1_796_300_000
FIXTURES = Path(__file__).parent / "fixtures" / "paddle"


def verify(header: str | None, body: bytes = BODY, secret: str = SECRET, now: int = NOW) -> None:
    verify_paddle_signature(body, header, secret, now, tolerance=60)


def test_a_correct_signature_passes():
    verify(sign(BODY, SECRET, NOW))


def test_the_documented_scheme_is_hmac_sha256_of_ts_colon_body():
    expected = hmac.new(SECRET.encode(), f"{NOW}:".encode() + BODY, hashlib.sha256).hexdigest()
    verify(f"ts={NOW};h1={expected}")


@pytest.mark.parametrize(
    ("header", "body", "secret", "now", "reason"),
    [
        (lambda: sign(BODY, SECRET, NOW), BODY + b" ", SECRET, NOW, "tampered body"),
        (lambda: sign(BODY, SECRET, NOW), BODY, "another-secret-0123456789abcdef", NOW, "wrong secret"),
        (lambda: sign(BODY, SECRET, NOW - 61), BODY, SECRET, NOW, "too old"),
        (lambda: sign(BODY, SECRET, NOW + 61), BODY, SECRET, NOW, "from the future"),
        (lambda: "h1=abc", BODY, SECRET, NOW, "no timestamp"),
        (lambda: f"ts={NOW}", BODY, SECRET, NOW, "no signature"),
        (lambda: "ts=soon;h1=abc", BODY, SECRET, NOW, "timestamp not a number"),
        (lambda: None, BODY, SECRET, NOW, "missing header"),
        (lambda: "", BODY, SECRET, NOW, "empty header"),
    ],
)
def test_bad_signatures_are_refused(header, body, secret, now, reason):
    with pytest.raises(InvalidSignatureError):
        verify(header(), body=body, secret=secret, now=now)


def test_any_of_several_signatures_may_match_during_secret_rotation():
    good = sign(BODY, SECRET, NOW).split(";h1=")[1]
    verify(f"ts={NOW};h1={'0' * 64};h1={good}")


def test_subscription_created_fixture_parses():
    envelope = WebhookEnvelope.model_validate(
        json.loads((FIXTURES / "subscription_created.json").read_text())
    )
    assert envelope.event_type == "subscription.created"
    sub = SubscriptionSnapshot.model_validate(envelope.data)
    assert sub.status == "active"
    assert sub.items[0].price.product_id.startswith("pro_")
    assert sub.custom_data == {"ss_company_id": "1", "ss_checkout_id": "0d2f8a0e-1c43-4b1a-9a7e-2f5f0b1c3d4e"}
    assert sub.transaction_id == "txn_01hv8wzffffffffffffffffffff"
    assert sub.current_billing_period is not None


def test_transaction_completed_fixture_parses():
    envelope = WebhookEnvelope.model_validate(
        json.loads((FIXTURES / "transaction_completed.json").read_text())
    )
    txn = TransactionSnapshot.model_validate(envelope.data)
    assert (txn.details.totals.subtotal, txn.details.totals.tax, txn.details.totals.grand_total) == (
        "4900",
        "980",
        "5880",
    )
    assert txn.invoice_number == "325-10566"
    assert txn.subscription_id == "sub_01hv8x0aaaaaaaaaaaaaaaaaaa"
