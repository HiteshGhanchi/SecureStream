"""Envelope encryption for secrets stored in the database (company IdP client secrets).

Each secret gets its own random 256-bit data key (AES-256-GCM). The data key is stored wrapped by a
key-encryption key (KEK) from configuration, identified by id. Both encryptions are bound to what
the secret belongs to (associated data), so a ciphertext copied to another company's row does not
decrypt. Rotating the KEK only re-wraps data keys; secrets are never re-encrypted.
"""

import base64
import json
import os
from dataclasses import dataclass

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

FORMAT_VERSION = 1


class SecretBoxError(Exception):
    """A stored secret cannot be decrypted (unknown key id, tampered, or bound to something else)."""


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode()


def _unb64(text: str) -> bytes:
    return base64.b64decode(text)


def derive_kek(material: str) -> bytes:
    """A 256-bit KEK from configured key material (a random string of at least 32 characters)."""
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=b"securestream-kek-v1", info=b"kek").derive(
        material.encode()
    )


@dataclass(frozen=True)
class SecretBox:
    keks: dict[str, bytes]
    active_kid: str

    @classmethod
    def from_config(cls, keks: dict[str, str], active_kid: str) -> "SecretBox":
        return cls({kid: derive_kek(material) for kid, material in keks.items()}, active_kid)

    def encrypt(self, plaintext: str, context: str) -> str:
        aad = context.encode()
        dek = AESGCM.generate_key(bit_length=256)
        nonce = os.urandom(12)
        ciphertext = AESGCM(dek).encrypt(nonce, plaintext.encode(), aad)
        return json.dumps(
            {"v": FORMAT_VERSION, "ct": _b64(ciphertext), "nonce": _b64(nonce), **self._wrap(dek, aad)}
        )

    def decrypt(self, envelope: str, context: str) -> str:
        aad = context.encode()
        try:
            data = json.loads(envelope)
            if data.get("v") != FORMAT_VERSION:
                raise SecretBoxError("Unsupported envelope version")
            dek = self._unwrap(data, aad)
            return AESGCM(dek).decrypt(_unb64(data["nonce"]), _unb64(data["ct"]), aad).decode()
        except (InvalidTag, KeyError, ValueError, TypeError) as e:
            raise SecretBoxError(f"Cannot decrypt secret: {type(e).__name__}") from e

    def needs_rewrap(self, envelope: str) -> bool:
        return json.loads(envelope).get("kid") != self.active_kid

    def rewrap(self, envelope: str, context: str) -> str:
        """Re-wrap the data key with the active KEK; the encrypted secret itself is unchanged."""
        aad = context.encode()
        data = json.loads(envelope)
        dek = self._unwrap(data, aad)
        return json.dumps({**data, **self._wrap(dek, aad)})

    def _wrap(self, dek: bytes, aad: bytes) -> dict[str, str]:
        nonce = os.urandom(12)
        wrapped = AESGCM(self.keks[self.active_kid]).encrypt(nonce, dek, aad)
        return {"kid": self.active_kid, "wdek": _b64(wrapped), "wnonce": _b64(nonce)}

    def _unwrap(self, data: dict, aad: bytes) -> bytes:
        kek = self.keks.get(data.get("kid", ""))
        if kek is None:
            raise SecretBoxError(f"Unknown key-encryption key id: {data.get('kid')}")
        try:
            return AESGCM(kek).decrypt(_unb64(data["wnonce"]), _unb64(data["wdek"]), aad)
        except InvalidTag as e:
            raise SecretBoxError("Cannot unwrap data key") from e


def oidc_secret_context(company_id: int) -> str:
    return f"companies/{company_id}/oidc_client_secret"


_box: SecretBox | None = None


def get_box() -> SecretBox:
    global _box
    if _box is None:
        from app.core.config import settings

        _box = SecretBox.from_config(settings.secrets_keks, settings.secrets_active_kek)
    return _box


def reset_box() -> None:
    global _box
    _box = None
