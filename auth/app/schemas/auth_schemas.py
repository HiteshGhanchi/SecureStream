from typing import Literal

from pydantic import BaseModel, ConfigDict, EmailStr, Field, HttpUrl

from app.models.db_models import Role


class LoginInitRequest(BaseModel):
    email: EmailStr


class LoginInitResponse(BaseModel):
    redirect_url: HttpUrl


class OIDCClaims(BaseModel):
    iss: str
    sub: str
    email: EmailStr
    email_verified: bool = False


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "Bearer"  # noqa: S105 (a scheme name, not a secret)
    expires_in: int


class LoginMethodResponse(BaseModel):
    """`sso`: send the browser to `redirect_url`. `email`: tell the user to check their inbox (sent
    whatever the address, so this answer never reveals whether an account exists)."""

    method: Literal["sso", "email"]
    redirect_url: HttpUrl | None = None


class SignupRequest(BaseModel):
    email: EmailStr
    company_name: str = Field(min_length=1, max_length=200)


class MagicLinkConsumeRequest(BaseModel):
    token: str = Field(min_length=20, max_length=200)


class CompanyUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str | None = Field(default=None, min_length=1, max_length=200)
    default_role: Role | None = None


class SsoConnectRequest(BaseModel):
    issuer_url: HttpUrl
    client_id: str = Field(min_length=1, max_length=255)
    client_secret: str = Field(min_length=1, max_length=2000)


class SimulatedTxtRequest(BaseModel):
    value: str = Field(min_length=1, max_length=255)


class InviteRequest(BaseModel):
    email: EmailStr
    role: Role = Role.creator


class UserUpdateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    role: Role | None = None
    is_active: bool | None = None
