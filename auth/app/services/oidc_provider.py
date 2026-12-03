"""HTTP calls to a company's OIDC identity provider: discovery, JWKS and the token endpoint.

Discovery documents and key sets are cached in process with a TTL, so a login normally makes
one network call (the token request). Every call has an explicit timeout, and every failure is
turned into one of the errors below so callers never see raw httpx exceptions.
"""

import asyncio
import ipaddress
import socket
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import httpx

from app.core.config import settings


class IdPUnavailableError(Exception):
    """The IdP could not be reached or returned something unusable (maps to 502)."""


class IdPTimeoutError(IdPUnavailableError):
    """The IdP did not answer within the timeout (maps to 504)."""


class IdPNotAllowedError(IdPUnavailableError):
    """The IdP URL points somewhere auth must not call: not https, or a private or local address."""


class TokenRequestRejectedError(Exception):
    """The token endpoint refused the authorization code (expired, reused, wrong verifier)."""


@dataclass(frozen=True)
class ProviderMetadata:
    issuer: str
    authorization_endpoint: str
    token_endpoint: str
    jwks_uri: str


class _TTLCache:
    def __init__(self) -> None:
        self._entries: dict[str, tuple[float, Any]] = {}

    def get(self, key: str) -> Any | None:
        entry = self._entries.get(key)
        if entry is None or entry[0] <= time.monotonic():
            return None
        return entry[1]

    def set(self, key: str, value: Any, ttl_seconds: float) -> None:
        self._entries[key] = (time.monotonic() + ttl_seconds, value)

    def clear(self) -> None:
        self._entries.clear()


_metadata_cache = _TTLCache()
_jwks_cache = _TTLCache()


def clear_caches() -> None:
    _metadata_cache.clear()
    _jwks_cache.clear()


def backchannel_url(url: str) -> str:
    """The address auth uses to reach an IdP URL (see OIDC_BACKCHANNEL_REWRITES)."""
    for public, internal in settings.oidc_backchannel_rewrites.items():
        if url == public or url.startswith(public.rstrip("/") + "/"):
            return internal.rstrip("/") + url[len(public.rstrip("/")) :]
    return url


async def _resolve(host: str) -> list[str]:
    """The host's addresses. Replaced in tests, which stay offline."""
    infos = await asyncio.get_running_loop().getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    return [str(info[4][0]) for info in infos]


# IPv6 ranges that carry an IPv4 address: IPv4-compatible (deprecated) and NAT64. Python counts
# them as global, but on a NAT64 network 64:ff9b::a9fe:a9fe reaches 169.254.169.254.
_EMBEDDED_IPV4 = (
    ipaddress.ip_network("::/96"),
    ipaddress.ip_network("64:ff9b::/96"),
    ipaddress.ip_network("64:ff9b:1::/48"),
)


def _is_public(address: str) -> bool:
    ip: ipaddress.IPv4Address | ipaddress.IPv6Address = ipaddress.ip_address(address.split("%", 1)[0])
    if isinstance(ip, ipaddress.IPv6Address):
        if any(ip in network for network in _EMBEDDED_IPV4):
            return False
        embedded = ip.ipv4_mapped or ip.sixtofour or (ip.teredo[1] if ip.teredo else None)
        if embedded is not None:
            ip = embedded
    # is_global is False for loopback, private, link-local (cloud metadata at 169.254.169.254),
    # shared/CGNAT, reserved and unspecified ranges.
    return ip.is_global and not ip.is_multicast


async def check_idp_url(url: str) -> None:
    """Refuses a URL auth must not fetch on a tenant's behalf (SSRF, F12).

    The issuer, and the endpoints its discovery document names, are chosen by a company admin, so
    auth would otherwise call any address it can reach: the cloud metadata service, Redis, Postgres
    or other internal services. URLs the operator mapped in OIDC_BACKCHANNEL_REWRITES (a dev
    Keycloak inside compose) are trusted. Everything else must be https to a public address.
    This checks the name before httpx resolves it again, so a DNS answer that changes in between
    (rebinding) is not covered; redirects are not followed, which closes the simpler bypass.
    """
    if backchannel_url(url) != url:
        return
    parts = urlsplit(url)
    host = parts.hostname
    if parts.scheme != "https" or not host:
        raise IdPNotAllowedError("The identity provider must be reached over https")
    try:
        addresses = [str(ipaddress.ip_address(host))]
    except ValueError:
        try:
            addresses = await _resolve(host)
        except OSError as e:
            raise IdPUnavailableError("The identity provider's host name does not resolve") from e
    if not addresses or not all(_is_public(address) for address in addresses):
        raise IdPNotAllowedError("The identity provider must be on a public address")


def _client() -> httpx.AsyncClient:
    return httpx.AsyncClient(timeout=settings.oidc_http_timeout_seconds)


async def _get_json(url: str, what: str) -> dict[str, Any]:
    await check_idp_url(url)
    try:
        async with _client() as http_client:
            response = await http_client.get(backchannel_url(url))
        response.raise_for_status()
        data = response.json()
    except httpx.TimeoutException as e:
        raise IdPTimeoutError(f"Identity provider timed out ({what})") from e
    except (httpx.HTTPError, ValueError) as e:
        raise IdPUnavailableError(f"Identity provider request failed ({what})") from e
    if not isinstance(data, dict):
        raise IdPUnavailableError(f"Identity provider returned a malformed response ({what})")
    return data


async def get_metadata(issuer: str) -> ProviderMetadata:
    cached = _metadata_cache.get(issuer)
    if cached is not None:
        return cached

    data = await _get_json(f"{issuer}/.well-known/openid-configuration", "discovery")
    # OIDC Discovery 4.3: the advertised issuer must exactly match the configured one.
    if data.get("issuer") != issuer:
        raise IdPUnavailableError("Discovery issuer does not match the configured issuer")
    try:
        metadata = ProviderMetadata(
            issuer=data["issuer"],
            authorization_endpoint=data["authorization_endpoint"],
            token_endpoint=data["token_endpoint"],
            jwks_uri=data["jwks_uri"],
        )
    except KeyError as e:
        raise IdPUnavailableError(f"Discovery document is missing {e}") from e

    _metadata_cache.set(issuer, metadata, settings.oidc_discovery_ttl_seconds)
    return metadata


async def get_jwks(jwks_uri: str, force_refresh: bool = False) -> dict[str, Any]:
    if not force_refresh:
        cached = _jwks_cache.get(jwks_uri)
        if cached is not None:
            return cached

    jwks = await _get_json(jwks_uri, "jwks")
    if not isinstance(jwks.get("keys"), list):
        raise IdPUnavailableError("JWKS document has no keys")
    _jwks_cache.set(jwks_uri, jwks, settings.oidc_jwks_ttl_seconds)
    return jwks


async def request_tokens(token_endpoint: str, data: dict[str, str]) -> dict[str, Any]:
    await check_idp_url(token_endpoint)
    try:
        async with _client() as http_client:
            response = await http_client.post(backchannel_url(token_endpoint), data=data)
    except httpx.TimeoutException as e:
        raise IdPTimeoutError("Identity provider timed out (token)") from e
    except httpx.HTTPError as e:
        raise IdPUnavailableError("Identity provider request failed (token)") from e

    # RFC 6749 5.2: a refused grant is a 400 with an error code. invalid_client (400 or 401) means
    # our own client credentials are wrong, which is a server-side misconfiguration, not the user.
    if response.status_code == 400:
        try:
            error = str(response.json().get("error", "unknown_error"))
        except (ValueError, AttributeError):
            error = "unknown_error"
        if error not in ("invalid_client", "unauthorized_client"):
            raise TokenRequestRejectedError(f"Identity provider rejected the login: {error}")
        raise IdPUnavailableError(f"Identity provider rejected our client credentials: {error}")
    if response.is_error:
        raise IdPUnavailableError(f"Identity provider returned HTTP {response.status_code} (token)")

    try:
        tokens = response.json()
    except ValueError as e:
        raise IdPUnavailableError("Identity provider returned a malformed token response") from e
    if not isinstance(tokens, dict) or not isinstance(tokens.get("id_token"), str):
        raise IdPUnavailableError("Token response has no id_token")
    return tokens
