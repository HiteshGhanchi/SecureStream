"""Real RS256 keys and access tokens shaped like the ones auth issues."""

import time
import uuid

import jwt
from cryptography.hazmat.primitives.asymmetric import rsa

from app.core.config import settings

KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
OTHER_KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)


def jwk(key, kid: str) -> dict:
    data = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    return {**data, "kid": kid, "use": "sig", "alg": "RS256"}


def make_token(key=KEY, kid="key-1", alg="RS256", typ="at+jwt", **overrides) -> str:
    now = int(time.time())
    claims = {
        "iss": settings.jwt_issuer,
        "aud": ["api-gateway", "media-service"],
        "sub": "1",
        "cid": 2,
        "role": "creator",
        "plan": "free",
        "jti": str(uuid.uuid4()),
        "iat": now,
        "exp": now + 600,
    }
    claims.update(overrides)
    claims = {k: v for k, v in claims.items() if v is not None}
    return jwt.encode(claims, key, algorithm=alg, headers={"kid": kid, "typ": typ})
