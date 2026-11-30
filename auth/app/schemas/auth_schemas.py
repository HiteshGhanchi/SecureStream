from pydantic import BaseModel, EmailStr, HttpUrl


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
