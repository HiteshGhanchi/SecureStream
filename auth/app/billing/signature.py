"""Webhook signatures (Paddle-Signature header).

Paddle sends `ts=<unix time>;h1=<hex>`, where h1 is the HMAC-SHA256, keyed with the notification
destination's secret, of `<ts>:<raw request body>`. During a secret rotation several h1 values can
be present; any one matching is enough. Source:
https://developer.paddle.com/webhooks/about/signature-verification
"""

import hashlib
import hmac


class InvalidSignatureError(Exception):
    """The webhook is not from the provider, was changed on the way, or is too old."""


def sign(raw: bytes, secret: str, ts: int) -> str:
    """The header value for a body: used by the fake provider and by tests."""
    digest = hmac.new(secret.encode(), f"{ts}:".encode() + raw, hashlib.sha256).hexdigest()
    return f"ts={ts};h1={digest}"


def verify_paddle_signature(raw: bytes, header: str | None, secret: str, now: int, tolerance: int) -> None:
    """Raise InvalidSignatureError unless the header signs exactly this body, recently enough."""
    pairs = [part.split("=", 1) for part in (header or "").split(";") if "=" in part]
    ts = next((value for key, value in pairs if key.strip() == "ts"), None)
    signatures = [value.strip() for key, value in pairs if key.strip() == "h1"]
    if ts is None or not ts.strip().isdigit() or not signatures:
        raise InvalidSignatureError("malformed signature header")
    if abs(now - int(ts)) > tolerance:
        raise InvalidSignatureError("signature timestamp outside the accepted window")
    expected = hmac.new(secret.encode(), ts.strip().encode() + b":" + raw, hashlib.sha256).hexdigest()
    if not any(hmac.compare_digest(expected, candidate) for candidate in signatures):
        raise InvalidSignatureError("signature does not match")
