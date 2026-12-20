from __future__ import annotations

from datetime import datetime
from uuid import UUID

from sqlalchemy import (
    JSON,
    Boolean,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    false,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base
from app.models.base import TimestampMixin, UUIDPrimaryKeyMixin, VersionMixin


class SchedulingRequest(Base, UUIDPrimaryKeyMixin, TimestampMixin, VersionMixin):
    __tablename__ = "scheduling_requests"
    __table_args__ = (
        CheckConstraint("round_number > 0", name="ck_scheduling_requests_round_number"),
        CheckConstraint(
            "status IN ('queued', 'claimed', 'needs_update', 'invited', "
            "'confirmed', 'reschedule', 'cancelled', 'revoked', 'completed')",
            name="ck_scheduling_requests_status",
        ),
        CheckConstraint(
            "format IN ('video', 'onsite', 'phone')",
            name="ck_scheduling_requests_format",
        ),
        CheckConstraint(
            "duration_min >= 15 AND duration_min <= 180",
            name="ck_scheduling_requests_duration_min",
        ),
        Index(
            "uq_scheduling_request_active_round",
            "application_id",
            "round_number",
            unique=True,
            postgresql_where=text(
                "status IN ('queued', 'claimed', 'needs_update', 'invited', "
                "'confirmed', 'reschedule')"
            ),
            sqlite_where=text(
                "status IN ('queued', 'claimed', 'needs_update', 'invited', "
                "'confirmed', 'reschedule')"
            ),
        ),
    )

    application_id: Mapped[UUID] = mapped_column(
        ForeignKey("applications.id", ondelete="CASCADE")
    )
    enterprise_id: Mapped[UUID] = mapped_column(
        ForeignKey("enterprises.id", ondelete="CASCADE"), index=True
    )
    round_number: Mapped[int] = mapped_column(Integer)
    status: Mapped[str] = mapped_column(String(20), default="queued", server_default="queued")
    created_by: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    assignee_hr_id: Mapped[UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), nullable=True, index=True
    )
    interviewer_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    format: Mapped[str] = mapped_column(String(16), default="video", server_default="video")
    duration_min: Mapped[int] = mapped_column(Integer, default=45, server_default="45")
    preferred_slots: Mapped[list[str]] = mapped_column(
        JSON, default=list, server_default=text("'[]'")
    )
    focus_evidence_ids: Mapped[list[str]] = mapped_column(
        JSON, default=list, server_default=text("'[]'")
    )
    internal_note: Mapped[str] = mapped_column(Text, default="", server_default="")
    urgent: Mapped[bool] = mapped_column(Boolean, default=False, server_default=false())
    feedback: Mapped[str | None] = mapped_column(Text, nullable=True)
    candidate_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    invited_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    claimed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    confirmed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class SchedulingRequestEvent(Base, UUIDPrimaryKeyMixin, TimestampMixin):
    __tablename__ = "scheduling_request_events"

    request_id: Mapped[UUID] = mapped_column(
        ForeignKey("scheduling_requests.id", ondelete="CASCADE"), index=True
    )
    actor_id: Mapped[UUID] = mapped_column(ForeignKey("users.id", ondelete="RESTRICT"))
    action: Mapped[str] = mapped_column(String(50))
    details: Mapped[dict] = mapped_column(JSON, default=dict, server_default=text("'{}'"))
