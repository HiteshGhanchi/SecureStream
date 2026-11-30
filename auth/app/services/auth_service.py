import secrets
from dataclasses import dataclass

from authlib.integrations.httpx_client import AsyncOAuth2Client
from joserfc import jwt as joserfc_jwt
from joserfc.errors import JoseError
from joserfc.jwk import KeySet
from joserfc.jws import extract_compact
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.secrets_box import get_box, oidc_secret_context
from app.models.db_models import Company, User
from app.repositories.repository import (
    get_company_by_domain,
    get_company_by_id,
    get_or_create_oidc_user,
)
from app.schemas.auth_schemas import OIDCClaims
from app.services import oidc_provider

# Asymmetric algorithms only: an IdP must never be able to sign ID tokens with a shared secret.
ID_TOKEN_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512"]
ID_TOKEN_LEEWAY_SECONDS = 60


class IdTokenError(Exception):
    """The IdP returned an ID token that failed verification."""


class UserDeactivatedError(Exception):
    """The IdP signed the user in, but their SecureStream account is deactivated."""


@dataclass(frozen=True)
class LoginSecrets:
    """Per-login values kept in the browser between login-init and the callback."""

    state: str
    nonce: str
    code_verifier: str

    @classmethod
    def generate(cls, company_id: int) -> "LoginSecrets":
        return cls(
            state=f"{secrets.token_urlsafe(32)}:{company_id}",
            nonce=secrets.token_urlsafe(32),
            # RFC 7636: 43 to 128 characters; token_urlsafe(48) gives 64.
            code_verifier=secrets.token_urlsafe(48),
        )


class SsoNotConfiguredError(Exception):
    """The company has no IdP connected (its members sign in by magic link)."""


def idp_of(company: Company) -> tuple[str, str]:
    """(issuer URL, client id) of a company with SSO connected."""
    if not company.oidc_issuer_url or not company.oidc_client_id:
        raise SsoNotConfiguredError("Company has no IdP connected")
    return company.oidc_issuer_url, company.oidc_client_id


def client_secret_of(company: Company) -> str:
    if not company.oidc_client_secret_enc:
        raise SsoNotConfiguredError("Company has no IdP connected")
    return get_box().decrypt(company.oidc_client_secret_enc, oidc_secret_context(company.id))


async def build_authorization_url(company: Company, redirect_uri: str, login: LoginSecrets) -> str:
    issuer, client_id = idp_of(company)
    metadata = await oidc_provider.get_metadata(issuer)

    oauth_client = AsyncOAuth2Client(client_id=client_id, code_challenge_method="S256")
    url, _ = oauth_client.create_authorization_url(
        metadata.authorization_endpoint,
        redirect_uri=redirect_uri,
        state=login.state,
        code_verifier=login.code_verifier,
        nonce=login.nonce,
        scope="openid email profile",
    )
    return url


def verify_id_token(id_token: str, jwks: dict, issuer: str, client_id: str, nonce: str) -> OIDCClaims:
    """Verify signature, iss, aud, azp, exp, iat and nonce of an OIDC ID token (OIDC Core 3.1.3.7)."""
    try:
        key_set = KeySet.import_key_set(jwks)  # type: ignore[arg-type]
        token = joserfc_jwt.decode(id_token, key_set, algorithms=ID_TOKEN_ALGORITHMS)
        registry = joserfc_jwt.JWTClaimsRegistry(
            leeway=ID_TOKEN_LEEWAY_SECONDS,
            iss={"essential": True, "value": issuer},
            aud={"essential": True, "value": client_id},
            sub={"essential": True},
            exp={"essential": True},
            iat={"essential": True},
            nonce={"essential": True, "value": nonce},
        )
        registry.validate(token.claims)
    except (JoseError, ValueError) as e:
        raise IdTokenError(f"Invalid ID token: {e}") from e

    claims = token.claims
    aud = claims["aud"]
    if isinstance(aud, list) and len(aud) > 1 and claims.get("azp") != client_id:
        raise IdTokenError("Invalid ID token: azp does not match client")

    try:
        parsed = OIDCClaims(
            iss=claims["iss"],
            sub=claims["sub"],
            email=claims.get("email"),
            email_verified=claims.get("email_verified", False),
        )
    except ValidationError as e:
        raise IdTokenError("Invalid ID token: missing or malformed email") from e
    if not parsed.email_verified:
        raise IdTokenError("Email address is not verified by the identity provider")
    return parsed


def _token_kid(id_token: str) -> str | None:
    try:
        kid = extract_compact(id_token.encode()).headers().get("kid")
    except (JoseError, ValueError):
        return None
    return kid if isinstance(kid, str) else None


def _jwks_has_kid(jwks: dict, kid: str) -> bool:
    return any(isinstance(key, dict) and key.get("kid") == kid for key in jwks.get("keys", []))


async def exchange_code_for_claims(
    company: Company, code: str, redirect_uri: str, nonce: str, code_verifier: str
) -> OIDCClaims:
    issuer, client_id = idp_of(company)
    metadata = await oidc_provider.get_metadata(issuer)

    try:
        tokens = await oidc_provider.request_tokens(
            metadata.token_endpoint,
            {
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": redirect_uri,
                "client_id": client_id,
                "client_secret": client_secret_of(company),
                "code_verifier": code_verifier,
            },
        )
    except oidc_provider.TokenRequestRejectedError as e:
        raise IdTokenError(str(e)) from e
    id_token = tokens["id_token"]

    jwks = await oidc_provider.get_jwks(metadata.jwks_uri)
    kid = _token_kid(id_token)
    if kid is not None and not _jwks_has_kid(jwks, kid):
        # The IdP rotated its signing key since we cached the set: fetch it once more.
        jwks = await oidc_provider.get_jwks(metadata.jwks_uri, force_refresh=True)

    return verify_id_token(id_token, jwks, issuer, client_id, nonce)


async def get_company_for_domain(db: AsyncSession, email: str) -> Company | None:
    """
    Extract domain from email and retrieve the Company configuration for that domain.
    Returns None if no company is registered for the domain.
    """
    domain = email.split("@")[1]
    return await get_company_by_domain(db, domain)


async def get_company_for_id(db: AsyncSession, company_id: int) -> Company | None:
    """
    Retrieve a Company by its ID.
    Returns None if the company is not found.
    """
    return await get_company_by_id(db, company_id)


async def handle_login_callback(
    db: AsyncSession, company_id: int, code: str, redirect_uri: str, nonce: str, code_verifier: str
) -> tuple[User, OIDCClaims]:
    """
    Orchestrate the login callback flow:
    1. Load the company by ID
    2. Exchange the authorization code for OIDC claims
    3. Get or create the user, keyed by (issuer, sub)

    Returns a tuple of (User, OIDCClaims) on success.
    Raises ValueError or other exceptions if any step fails.
    """
    company = await get_company_for_id(db, company_id)
    if company is None:
        raise ValueError(f"Company not found: {company_id}")
    if not company.sso_enabled or not company.domain_verified:
        raise SsoNotConfiguredError("Company has no IdP connected")

    claims = await exchange_code_for_claims(company, code, redirect_uri, nonce, code_verifier)
    domain = claims.email.rsplit("@", 1)[1].lower()
    if domain != company.domain.lower():
        raise IdTokenError("Email domain does not belong to this company")
    user = await get_or_create_oidc_user(db, company.id, claims.iss, claims.sub, claims.email)
    if not user.is_active:
        raise UserDeactivatedError("User is deactivated")

    return user, claims
