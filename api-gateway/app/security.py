import asyncio
import logging
import time
from dataclasses import dataclass
from ipaddress import ip_address, ip_network
from typing import Any

import httpx
import jwt
from fastapi import HTTPException, Request, status

from app.core.config import settings

logger = logging.getLogger(__name__)

ACCESS_TOKEN_TYPE = "at+jwt"  # noqa: S105 (RFC 9068 media type, not a secret)
REQUIRED_CLAIMS = ["iss", "aud", "sub", "cid", "exp", "iat", "jti"]
LEEWAY_SECONDS = 30


@dataclass(frozen=True)
class GatewayIdentity:
    user_id: int
    company_id: int
    role: str | None = None
    plan: str | None = None


class JWKSUnavailableError(Exception):
    """Auth's key set could not be fetched and no earlier copy is cached."""


class JWKSCache:
    """Auth's public signing keys, by kid, cached in memory.

    Refetched when the cache is older than ttl_seconds, or when a token names an unknown kid
    (auth rotated its key), at most once every min_refresh_seconds. If a refetch fails, the
    keys already cached keep working.
    """

    def __init__(
        self,
        url: str,
        ttl_seconds: int,
        timeout_seconds: float,
        min_refresh_seconds: int,
        transport: httpx.AsyncBaseTransport | None = None,
    ) -> None:
        self.url = url
        self.ttl_seconds = ttl_seconds
        self.timeout_seconds = timeout_seconds
        self.min_refresh_seconds = min_refresh_seconds
        self.transport = transport
        self._keys: dict[str, jwt.PyJWK] | None = None
        self._fetched_at = 0.0
        self._attempted_at = float("-inf")
        self._lock = asyncio.Lock()

    async def get_key(self, kid: str) -> jwt.PyJWK | None:
        if self._keys is None or time.monotonic() - self._fetched_at > self.ttl_seconds:
            await self._refresh(force=False)
        keys = self._keys or {}
        key = keys.get(kid)
        if key is None and time.monotonic() - self._attempted_at >= self.min_refresh_seconds:
            await self._refresh(force=True)
            key = (self._keys or {}).get(kid)
        return key

    async def _refresh(self, force: bool) -> None:
        async with self._lock:
            now = time.monotonic()
            if self._keys is not None:
                # Throttle every refetch (including while auth is down and the copy is stale),
                # and skip it if another request refreshed while this one waited for the lock.
                if now - self._attempted_at < self.min_refresh_seconds:
                    return
                if not force and now - self._fetched_at <= self.ttl_seconds:
                    return
            self._attempted_at = now
            try:
                self._keys = await self._fetch()
                self._fetched_at = now
            except (httpx.HTTPError, ValueError, jwt.PyJWKError) as e:
                if self._keys is None:
                    raise JWKSUnavailableError(f"Cannot fetch signing keys from {self.url}: {e}") from e
                logger.warning("Keeping cached signing keys; refetch failed: %s", e)

    async def _fetch(self) -> dict[str, jwt.PyJWK]:
        async with httpx.AsyncClient(timeout=self.timeout_seconds, transport=self.transport) as client:
            response = await client.get(self.url)
            response.raise_for_status()
            data: dict[str, Any] = response.json()
        keys: dict[str, jwt.PyJWK] = {}
        for jwk in data.get("keys", []):
            if jwk.get("kty") != "RSA" or jwk.get("use", "sig") != "sig" or not jwk.get("kid"):
                continue
            keys[jwk["kid"]] = jwt.PyJWK(jwk, algorithm="RS256")
        return keys


jwks_cache = JWKSCache(
    settings.auth_jwks_url,
    ttl_seconds=settings.jwks_cache_seconds,
    timeout_seconds=settings.jwks_timeout_seconds,
    min_refresh_seconds=settings.jwks_min_refresh_seconds,
)


def _unauthorized(detail: str) -> HTTPException:
    return HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)


def _verify_legacy_hs256(token: str) -> GatewayIdentity:
    """Old auth tokens (shared secret, user_id/company_id claims). Deleted in F3b."""
    try:
        payload = jwt.decode(token, settings.jwt_secret or "", algorithms=["HS256"])
    except jwt.ExpiredSignatureError as exc:
        raise _unauthorized("Access token expired") from exc
    except jwt.InvalidTokenError as exc:
        raise _unauthorized("Invalid access token") from exc
    if payload.get("type") != "access":
        raise _unauthorized("Wrong token type")
    try:
        return GatewayIdentity(user_id=int(payload["user_id"]), company_id=int(payload["company_id"]))
    except (KeyError, TypeError, ValueError) as exc:
        raise _unauthorized("Invalid access claims") from exc


async def verify_access_token(token: str) -> GatewayIdentity:
    """Verify an access token from auth: RS256 only, key by kid from the JWKS, iss/aud/exp checked."""
    try:
        header = jwt.get_unverified_header(token)
    except jwt.InvalidTokenError as exc:
        raise _unauthorized("Invalid access token") from exc

    alg = header.get("alg")
    if alg == "HS256" and settings.accept_legacy_hs256:
        return _verify_legacy_hs256(token)
    if alg != "RS256":
        raise _unauthorized("Invalid access token")
    if header.get("typ") != ACCESS_TOKEN_TYPE:
        raise _unauthorized("Wrong token type")
    kid = header.get("kid")
    if not isinstance(kid, str) or not kid:
        raise _unauthorized("Invalid access token")

    try:
        key = await jwks_cache.get_key(kid)
    except JWKSUnavailableError as exc:
        logger.error("%s", exc)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE, detail="Token verification unavailable"
        ) from exc
    if key is None:
        raise _unauthorized("Invalid access token")

    try:
        payload = jwt.decode(
            token,
            key.key,
            algorithms=["RS256"],
            issuer=settings.jwt_issuer,
            audience=settings.jwt_audience,
            leeway=LEEWAY_SECONDS,
            options={"require": REQUIRED_CLAIMS},
        )
    except jwt.ExpiredSignatureError as exc:
        raise _unauthorized("Access token expired") from exc
    except jwt.InvalidTokenError as exc:
        raise _unauthorized("Invalid access token") from exc

    try:
        return GatewayIdentity(
            user_id=int(payload["sub"]),
            company_id=int(payload["cid"]),
            role=payload.get("role"),
            plan=payload.get("plan"),
        )
    except (TypeError, ValueError) as exc:
        raise _unauthorized("Invalid access claims") from exc


def is_public_path(path: str) -> bool:
    normalized = "/" + path.strip("/")
    return any(normalized == public.rstrip("/") for public in settings.public_paths)


async def get_identity(request: Request) -> GatewayIdentity:
    authorization = request.headers.get("authorization", "")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token:
        raise _unauthorized("Bearer token required")
    return await verify_access_token(token)


def _is_trusted_proxy(host: str) -> bool:
    try:
        candidate = ip_address(host)
    except ValueError:
        return False
    for trusted in settings.trusted_proxies:
        try:
            if candidate in ip_network(trusted, strict=False):
                return True
        except ValueError:
            continue
    return False


def get_client_ip(request: Request) -> str:
    peer = request.client.host if request.client else None
    if peer is None:
        return "unknown"
    if not _is_trusted_proxy(peer):
        return peer

    forwarded = request.headers.get("x-forwarded-for", "")
    # Walk right-to-left so a client-supplied prefix cannot spoof the originating IP.
    for hop in reversed([entry.strip() for entry in forwarded.split(",") if entry.strip()]):
        if not _is_trusted_proxy(hop):
            try:
                ip_address(hop)
            except ValueError:
                return "unknown"
            return hop
    return peer
