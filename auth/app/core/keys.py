"""RS256 signing key for access tokens and the public JWKS other services verify with (ADR 0002)."""

import base64
import hashlib
import json
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.rsa import RSAPrivateKey, RSAPublicKey
from cryptography.hazmat.primitives.serialization import load_pem_private_key, load_pem_public_key

from app.core.config import settings

SIGNING_ALGORITHM = "RS256"
MIN_KEY_BITS = 2048


class KeyConfigError(Exception):
    """A configured key file is missing, unreadable or not a usable RSA key."""


@dataclass(frozen=True)
class SigningKey:
    kid: str
    private_key: RSAPrivateKey


def _b64url_uint(value: int) -> str:
    raw = value.to_bytes((value.bit_length() + 7) // 8, "big")
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _rsa_members(public_key: RSAPublicKey) -> dict[str, str]:
    numbers = public_key.public_numbers()
    return {"e": _b64url_uint(numbers.e), "kty": "RSA", "n": _b64url_uint(numbers.n)}


def key_id(public_key: RSAPublicKey) -> str:
    """RFC 7638 JWK thumbprint (SHA-256): the same key always gets the same kid."""
    canonical = json.dumps(_rsa_members(public_key), separators=(",", ":"), sort_keys=True)
    digest = hashlib.sha256(canonical.encode()).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode()


def public_jwk(public_key: RSAPublicKey) -> dict[str, str]:
    return {**_rsa_members(public_key), "kid": key_id(public_key), "use": "sig", "alg": SIGNING_ALGORITHM}


def _check_size(key: RSAPrivateKey | RSAPublicKey, path: Path) -> None:
    if key.key_size < MIN_KEY_BITS:
        raise KeyConfigError(f"{path}: RSA key is {key.key_size} bits, need at least {MIN_KEY_BITS}")


def _read(path: Path) -> bytes:
    try:
        return path.read_bytes()
    except OSError as e:
        raise KeyConfigError(f"Cannot read key file {path}: {e}") from e


def load_private_key(path: Path) -> RSAPrivateKey:
    try:
        key = load_pem_private_key(_read(path), password=None)
    except (ValueError, TypeError) as e:
        raise KeyConfigError(f"{path} is not an unencrypted PEM private key") from e
    if not isinstance(key, RSAPrivateKey):
        raise KeyConfigError(f"{path} is not an RSA private key")
    _check_size(key, path)
    return key


def load_public_key(path: Path) -> RSAPublicKey:
    try:
        key = load_pem_public_key(_read(path))
    except ValueError as e:
        raise KeyConfigError(f"{path} is not a PEM public key") from e
    if not isinstance(key, RSAPublicKey):
        raise KeyConfigError(f"{path} is not an RSA public key")
    _check_size(key, path)
    return key


@lru_cache(maxsize=1)
def get_signing_key() -> SigningKey:
    private_key = load_private_key(settings.jwt_private_key_path)
    return SigningKey(kid=key_id(private_key.public_key()), private_key=private_key)


@lru_cache(maxsize=1)
def get_jwks() -> dict[str, list[dict[str, str]]]:
    """Current signing key first, then previous keys still accepted during a rotation."""
    keys = [public_jwk(get_signing_key().private_key.public_key())]
    for path in settings.jwt_previous_public_key_paths:
        jwk = public_jwk(load_public_key(path))
        if all(existing["kid"] != jwk["kid"] for existing in keys):
            keys.append(jwk)
    return {"keys": keys}


@lru_cache(maxsize=1)
def _verification_keys() -> dict[str, RSAPublicKey]:
    """Every public key a token may still be signed with, by key id: the current key and the
    previous ones kept during a rotation (the same set the JWKS publishes)."""
    keys = {get_signing_key().kid: get_signing_key().private_key.public_key()}
    for path in settings.jwt_previous_public_key_paths:
        public = load_public_key(path)
        keys.setdefault(key_id(public), public)
    return keys


def get_verification_key(kid: str | None) -> RSAPublicKey | None:
    """The public key for a token's `kid`; a token without one is checked against the current key."""
    keys = _verification_keys()
    if kid is None:
        return keys[get_signing_key().kid]
    return keys.get(kid)


def clear_key_caches() -> None:
    get_signing_key.cache_clear()
    get_jwks.cache_clear()
    _verification_keys.cache_clear()
