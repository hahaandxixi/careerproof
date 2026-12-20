from __future__ import annotations

import secrets
import string
from datetime import datetime
from uuid import UUID

from sqlalchemy import (
    Boolean,
    DateTime,
    Enum,
    ForeignKey,
    Index,
    Integer,
    String,
    UniqueConstraint,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.models.base import TimestampMixin, UUIDPrimaryKeyMixin, VersionMixin
from app.models.enums import MembershipRole, UserRole

_ENTERPRISE_CODE_ALPHABET = string.ascii_uppercase + string.digits


def generate_enterprise_code() -> str:
    return "".join(secrets.choice(_ENTERPRISE_CODE_ALPHABET) for _ in range(8))


class User(Base, UUIDPrimaryKeyMixin, TimestampMixin, VersionMixin):
    """For users, version is the generation shared by all account sessions."""

    __tablename__ = "users"

    email: Mapped[str] = mapped_column(String(320), unique=True, index=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    display_name: Mapped[str] = mapped_column(String(100))
    role: Mapped[UserRole] = mapped_column(Enum(UserRole, name="user_role"), index=True)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)


class RefreshToken(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "refresh_tokens"

    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    jti_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class StudentProfile(Base, UUIDPrimaryKeyMixin, TimestampMixin, VersionMixin):
    __tablename__ = "student_profiles"

    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), unique=True)
    school: Mapped[str | None] = mapped_column(String(200), nullable=True)
    major: Mapped[str | None] = mapped_column(String(200), nullable=True)
    graduation_year: Mapped[int | None] = mapped_column(nullable=True)


class Enterprise(Base, UUIDPrimaryKeyMixin, TimestampMixin, VersionMixin):
    __tablename__ = "enterprises"

    name: Mapped[str] = mapped_column(String(200), index=True)
    code: Mapped[str] = mapped_column(
        String(8), unique=True, index=True, default=generate_enterprise_code
    )
    description: Mapped[str] = mapped_column(String(2000), default="")
    is_verified: Mapped[bool] = mapped_column(Boolean, default=False)


class EnterpriseDepartment(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "enterprise_departments"
    __table_args__ = (
        UniqueConstraint(
            "enterprise_id", "name", name="uq_enterprise_departments_enterprise_name"
        ),
    )

    enterprise_id: Mapped[UUID] = mapped_column(
        ForeignKey("enterprises.id", ondelete="CASCADE"), index=True
    )
    name: Mapped[str] = mapped_column(String(60))


class TeamJoinCode(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "team_join_codes"
    __table_args__ = (
        Index(
            "uq_team_department_code", "enterprise_id", "department_id", unique=True,
            sqlite_where=text("revoked_at IS NULL AND department_id IS NOT NULL"),
            postgresql_where=text("revoked_at IS NULL AND department_id IS NOT NULL"),
        ),
        Index(
            "uq_team_hr_code", "enterprise_id", unique=True,
            sqlite_where=text("revoked_at IS NULL AND department_id IS NULL"),
            postgresql_where=text("revoked_at IS NULL AND department_id IS NULL"),
        ),
    )

    enterprise_id: Mapped[UUID] = mapped_column(
        ForeignKey("enterprises.id", ondelete="CASCADE"), index=True
    )
    department_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("enterprise_departments.id", ondelete="CASCADE"), nullable=True, index=True
    )
    created_by: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    code_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    max_uses: Mapped[int] = mapped_column(Integer)
    used_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")


class EnterpriseMembership(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "enterprise_memberships"
    __table_args__ = (
        Index(
            "uq_enterprise_member_active",
            "enterprise_id",
            "user_id",
            unique=True,
            sqlite_where=text("is_active = 1"),
            postgresql_where=text("is_active = true"),
        ),
    )

    enterprise_id: Mapped[UUID] = mapped_column(
        ForeignKey("enterprises.id", ondelete="CASCADE"), index=True
    )
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    role: Mapped[MembershipRole] = mapped_column(Enum(MembershipRole, name="membership_role"))
    department_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("enterprise_departments.id", ondelete="SET NULL"), nullable=True, index=True
    )
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)


class EnterpriseLoginKey(Base, UUIDPrimaryKeyMixin):
    """An individual login key, bound once when the account joins a workspace."""

    __tablename__ = "enterprise_login_keys"
    __table_args__ = (
        Index(
            "uq_enterprise_pending_key",
            "user_id",
            unique=True,
            sqlite_where=text("membership_id IS NULL"),
            postgresql_where=text("membership_id IS NULL"),
        ),
    )

    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    membership_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("enterprise_memberships.id", ondelete="CASCADE"), unique=True
    )
    key_hash: Mapped[str] = mapped_column(String(64), unique=True)


class HrInvitation(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "hr_invitations"
    __table_args__ = (
        Index(
            "uq_hr_invitation_pending_role",
            "enterprise_id",
            "user_id",
            "role",
            unique=True,
            sqlite_where=text("status = 'pending'"),
            postgresql_where=text("status = 'pending'"),
        ),
    )

    enterprise_id: Mapped[UUID] = mapped_column(
        ForeignKey("enterprises.id", ondelete="CASCADE"), index=True
    )
    inviter_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    user_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), index=True)
    role: Mapped[MembershipRole] = mapped_column(
        Enum(MembershipRole, name="membership_role"), default=MembershipRole.HR
    )
    status: Mapped[str] = mapped_column(String(16), default="pending")
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
