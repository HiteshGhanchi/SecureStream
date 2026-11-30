"""Proving domain ownership with a DNS TXT record.

The owner publishes `securestream-verification=<token>` at `_securestream-challenge.<domain>`.
In dev (DNS_VERIFICATION_MODE=simulated) records are kept in memory and set through an endpoint,
since dev domains such as companya.com cannot be published for real.
"""

import secrets

import dns.asyncresolver
import dns.exception
import dns.resolver

from app.core.config import settings

RECORD_PREFIX = "_securestream-challenge"
VALUE_PREFIX = "securestream-verification="

_simulated: dict[str, set[str]] = {}


def new_verification_token() -> str:
    return secrets.token_urlsafe(24)


def record_name(domain: str) -> str:
    return f"{RECORD_PREFIX}.{domain}"


def expected_value(token: str) -> str:
    return f"{VALUE_PREFIX}{token}"


def set_simulated_record(domain: str, value: str) -> None:
    _simulated.setdefault(record_name(domain), set()).add(value)


def clear_simulated_records() -> None:
    _simulated.clear()


class DnsLookupError(Exception):
    """The lookup itself failed (timeout, no nameserver): try again later."""


async def txt_records(name: str) -> set[str]:
    if settings.dns_verification_mode == "simulated":
        return set(_simulated.get(name, set()))
    try:
        answer = await dns.asyncresolver.resolve(name, "TXT", lifetime=5)
    except (dns.resolver.NXDOMAIN, dns.resolver.NoAnswer):
        return set()
    except dns.exception.DNSException as e:
        raise DnsLookupError(f"DNS lookup failed: {type(e).__name__}") from e
    # A TXT record can be split into several strings; they form one value.
    return {b"".join(record.strings).decode(errors="replace") for record in answer}


async def domain_has_token(domain: str, token: str) -> bool:
    return expected_value(token) in await txt_records(record_name(domain))
