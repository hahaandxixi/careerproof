from __future__ import annotations

from uuid import UUID

from pydantic import ConfigDict, EmailStr, Field

from app.models.enums import UserRole
from app.schemas.common import APIModel


class RegisterRequest(APIModel):
    email: EmailStr
    password: str = Field(min_length=8, max_length=128)
    display_name: str = Field(min_length=1, max_length=100)
    role: UserRole


class LoginRequest(APIModel):
    email: EmailStr
    password: str = Field(min_length=1, max_length=128)
    identity_key: str | None = Field(default=None, max_length=128, repr=False)


class RejoinRequest(APIModel):
    model_config = ConfigDict(extra="forbid")
    email: EmailStr
    password: str = Field(min_length=1, max_length=128, repr=False)
    code: str = Field(min_length=1, max_length=64, repr=False)


class UserView(APIModel):
    id: UUID
    email: EmailStr
    display_name: str
    role: UserRole
    is_active: bool


class AuthData(APIModel):
    user: UserView
    access_token_expires_in: int


class RegistrationData(AuthData):
    identity_key: str | None = Field(default=None, repr=False)


class RefreshData(APIModel):
    access_token_expires_in: int


class SessionStatusData(APIModel):
    authenticated: bool
    has_refresh_session: bool
    user: UserView | None = None
