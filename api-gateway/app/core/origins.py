"""Validation of browser origins in configuration (F12).

An origin allowed for credentialed CORS or trusted for CSRF must be exact: a wildcard, "null" (sent
by sandboxed frames and file:// pages) or a typo such as a trailing slash would either open the API
to any site or silently match nothing. Plain http is accepted only for loopback hosts, for local
development. The same module exists in auth and api-gateway; keep them in step.
"""

from urllib.parse import urlsplit

LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "[::1]"}


def validate_origin(origin: str) -> str:
    """Returns the origin unchanged if it is a valid, exact browser origin; raises ValueError otherwise."""
    if origin in {"*", "null"}:
        raise ValueError(f"{origin!r} is not allowed as an origin; list each origin exactly")
    if origin != origin.lower():
        raise ValueError(f"{origin!r}: origins must be lowercase")
    try:
        parts = urlsplit(origin)
        port = parts.port
    except ValueError as exc:
        raise ValueError(f"{origin!r} is not a valid origin") from exc
    if parts.scheme not in {"http", "https"} or not parts.hostname:
        raise ValueError(f"{origin!r} must look like https://host[:port]")
    if parts.path or parts.query or parts.fragment or "?" in origin or "#" in origin:
        raise ValueError(f"{origin!r} must have no path, query or fragment (and no trailing slash)")
    if parts.username is not None or parts.password is not None or "@" in parts.netloc:
        raise ValueError(f"{origin!r} must not contain user information")
    if parts.netloc.endswith(":") or port == {"http": 80, "https": 443}[parts.scheme]:
        # Browsers omit an empty or default port from Origin, so this could never match.
        raise ValueError(f"{origin!r}: leave out an empty or default port")
    host = parts.netloc.rsplit(":", 1)[0] if port is not None else parts.netloc
    if parts.scheme == "http" and host not in LOOPBACK_HOSTS:
        raise ValueError(f"{origin!r}: plain http is allowed only for localhost; use https")
    return origin


def validate_origins(origins: list[str]) -> list[str]:
    return [validate_origin(origin) for origin in origins]
