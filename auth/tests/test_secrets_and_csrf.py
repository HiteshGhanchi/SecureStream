"""Envelope encryption, CSRF origin checks and DNS verification, without a database."""

import json

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from starlette.requests import Request

from app.core import csrf
from app.core.config import Settings, settings
from app.core.secrets_box import SecretBox, SecretBoxError
from app.services import dns_verification

OLD = "old-kek-material-0123456789abcdefghij"
NEW = "new-kek-material-0123456789abcdefghij"


def box(keks: dict[str, str], active: str) -> SecretBox:
    return SecretBox.from_config(keks, active)


def test_round_trip_and_no_plain_text_in_the_envelope():
    b = box({"k1": OLD}, "k1")
    envelope = b.encrypt("idp-client-secret", "companies/1/oidc_client_secret")
    assert "idp-client-secret" not in envelope
    assert json.loads(envelope)["kid"] == "k1"
    assert b.decrypt(envelope, "companies/1/oidc_client_secret") == "idp-client-secret"


def test_each_secret_gets_its_own_data_key():
    b = box({"k1": OLD}, "k1")
    one, two = (json.loads(b.encrypt("same", "ctx")) for _ in range(2))
    assert one["wdek"] != two["wdek"] and one["ct"] != two["ct"]


def test_bound_to_its_context():
    b = box({"k1": OLD}, "k1")
    envelope = b.encrypt("s", "companies/1/oidc_client_secret")
    with pytest.raises(SecretBoxError):
        b.decrypt(envelope, "companies/2/oidc_client_secret")


def test_tampering_and_unknown_keys_are_refused():
    b = box({"k1": OLD}, "k1")
    data = json.loads(b.encrypt("s", "ctx"))
    data["ct"] = data["ct"][:-4] + "AAAA"
    with pytest.raises(SecretBoxError):
        b.decrypt(json.dumps(data), "ctx")
    with pytest.raises(SecretBoxError, match="Unknown"):
        box({"k2": NEW}, "k2").decrypt(b.encrypt("s", "ctx"), "ctx")
    with pytest.raises(SecretBoxError):
        b.decrypt("not json", "ctx")


def test_rotation_rewraps_without_reencrypting():
    old = box({"k1": OLD}, "k1")
    envelope = old.encrypt("s", "ctx")
    both = box({"k1": OLD, "k2": NEW}, "k2")
    assert both.decrypt(envelope, "ctx") == "s"
    assert both.needs_rewrap(envelope)

    rewrapped = both.rewrap(envelope, "ctx")
    assert json.loads(rewrapped)["kid"] == "k2"
    assert json.loads(rewrapped)["ct"] == json.loads(envelope)["ct"]
    assert not both.needs_rewrap(rewrapped)
    # After rotation the old KEK can be removed.
    assert box({"k2": NEW}, "k2").decrypt(rewrapped, "ctx") == "s"


def test_config_refuses_weak_or_missing_keks():
    base = {"database_url": "x", "jwt_private_key_path": "x", "oidc_redirect_base_url": "x"}
    with pytest.raises(ValidationError, match="SECRETS_ACTIVE_KEK"):
        Settings(**base, secrets_keks={"a": OLD}, secrets_active_kek="b")
    with pytest.raises(ValidationError, match="at least 32"):
        Settings(**base, secrets_keks={"a": "short"}, secrets_active_kek="a")


def request(headers: dict[str, str]) -> Request:
    raw = [(k.lower().encode(), v.encode()) for k, v in headers.items()]
    return Request({"type": "http", "headers": raw, "method": "POST", "path": "/auth/refresh"})


@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": "http://localhost:5173"},
        {},
        {"Sec-Fetch-Site": "same-origin"},
    ],
)
def test_trusted_or_non_browser_requests_pass(headers):
    csrf.require_trusted_origin(request(headers))


@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": "https://evil.example"},
        {"Origin": "null"},
        {"Origin": "http://localhost:5173/"},
        {"Origin": "http://LOCALHOST:5173"},
        {"Sec-Fetch-Site": "cross-site"},
    ],
)
def test_cross_site_browser_requests_are_refused(headers):
    with pytest.raises(HTTPException) as info:
        csrf.require_trusted_origin(request(headers))
    assert info.value.status_code == 403


async def test_simulated_dns_records(monkeypatch):
    monkeypatch.setattr(settings, "dns_verification_mode", "simulated")
    dns_verification.clear_simulated_records()
    assert not await dns_verification.domain_has_token("acme.test", "tok")
    dns_verification.set_simulated_record("acme.test", "securestream-verification=other")
    assert not await dns_verification.domain_has_token("acme.test", "tok")
    dns_verification.set_simulated_record("acme.test", "securestream-verification=tok")
    assert await dns_verification.domain_has_token("acme.test", "tok")
    assert dns_verification.record_name("acme.test") == "_securestream-challenge.acme.test"
    dns_verification.clear_simulated_records()


INVALID_ORIGINS = [
    "*",
    "null",
    "http://app.example.com",
    "https://a.example/",
    "https://a.example/x",
    "https://a.example?x=1",
    "https://a.example#x",
    "https://u@a.example",
    "https://A.example",
    "ftp://a",
    "a.example",
    "https://",
    "https://a.example:99999",
    "https://a.example:443",
    "http://localhost:80",
    "https://a.example:",
]
VALID_ORIGINS = [
    "http://localhost:5173",
    "http://127.0.0.1:8001",
    "http://[::1]:5173",
    "https://app.example.com",
    "https://app.example.com:8443",
]


@pytest.mark.parametrize("origin", INVALID_ORIGINS)
def test_untrusted_origin_settings_are_refused(origin):
    from pydantic import ValidationError

    from app.core.config import Settings

    with pytest.raises(ValidationError):
        Settings(csrf_trusted_origins=[origin])


@pytest.mark.parametrize("origin", VALID_ORIGINS)
def test_exact_origin_settings_are_accepted(origin):
    from app.core.config import Settings

    assert Settings(csrf_trusted_origins=[origin]).csrf_trusted_origins == [origin]
