"""Write a new RSA private key for signing access tokens.

Usage: python generate_signing_key.py <private-key.pem> [--public <public-key.pem>]

Standalone on purpose (no app settings needed). Dev compose runs it on first start;
outside dev, generate the key once and mount it as a secret. See AUTH_README.md for rotation.
"""

import argparse
import os
from pathlib import Path

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("private_key", type=Path)
    parser.add_argument("--public", type=Path, help="also write the public key here")
    parser.add_argument("--bits", type=int, default=3072)
    args = parser.parse_args()

    if args.private_key.exists():
        raise SystemExit(f"{args.private_key} already exists; refusing to overwrite a signing key")

    key = rsa.generate_private_key(public_exponent=65537, key_size=args.bits)
    pem = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    args.private_key.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(args.private_key, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(pem)
    print(f"Wrote {args.bits}-bit RSA signing key to {args.private_key}")

    if args.public:
        args.public.write_bytes(
            key.public_key().public_bytes(
                serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
            )
        )
        print(f"Wrote public key to {args.public}")


if __name__ == "__main__":
    main()
