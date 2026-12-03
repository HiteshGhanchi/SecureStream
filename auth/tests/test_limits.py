"""Request body cap (F12): oversized bodies are refused before they are read or parsed."""

from fastapi.testclient import TestClient

from app.core.limits import MAX_BODY_BYTES
from app.main import app

client = TestClient(app)


def test_oversized_bodies_are_413_before_parsing() -> None:
    body = b"{" + b" " * MAX_BODY_BYTES + b"}"
    response = client.post(
        "/auth/signup", content=body, headers={"Content-Type": "application/json", "X-Request-Id": "rid-413"}
    )
    assert response.status_code == 413
    assert response.json() == {"detail": "Request body too large", "request_id": "rid-413"}


def test_chunked_bodies_are_measured_too() -> None:
    def chunks():
        for _ in range(5):
            yield b" " * (MAX_BODY_BYTES // 4)

    response = client.post("/auth/signup", content=chunks(), headers={"Content-Type": "application/json"})
    assert response.status_code == 413


def test_bodies_under_the_cap_reach_the_app() -> None:
    def chunks():
        yield b"{"
        yield b"}"

    # Parsed and validated (422 for missing fields), so the replayed body arrived intact.
    response = client.post("/auth/signup", content=chunks(), headers={"Content-Type": "application/json"})
    assert response.status_code == 422


def test_the_webhook_caps_its_own_body() -> None:
    response = client.post(
        "/auth/billing/webhooks/paddle",
        content=b"x" * (MAX_BODY_BYTES + 1),
        headers={"Content-Type": "application/json"},
    )
    # Not 413: the webhook reads it and refuses the missing signature instead.
    assert response.status_code == 400
    assert "signature" in response.text.lower()
