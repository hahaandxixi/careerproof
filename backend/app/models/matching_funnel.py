from __future__ import annotations

from datetime import datetime
from uuid import UUID

from sqlalchemy import Boolean, CheckConstraint, DateTime, Index, String, Uuid, false
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base

STEP_NAMES: tuple[str, ...] = (
    "start",
    "authenticated",
    "submitted",
    "parsed",
    "upload_failed",
    "parse_failed",
    "matched",
    "empty",
    "match_failed",
    "job_open",
    "report_ready",
    "applied",
)


class MatchingFunnelJourney(Base):
    """Anonymous journey id plus per-step presence flags; no identity fields."""

    __tablename__ = "matching_funnel_journeys"
    __table_args__ = (
        CheckConstraint("kind IN ('resume', 'project')", name="ck_matching_funnel_kind"),
        Index("ix_matching_funnel_started_at", "started_at"),
    )

    journey_id: Mapped[UUID] = mapped_column(Uuid, primary_key=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    kind: Mapped[str | None] = mapped_column(String(16), nullable=True)

    start: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    authenticated: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    submitted: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    parsed: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    upload_failed: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    parse_failed: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    matched: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    empty: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    match_failed: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    job_open: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    report_ready: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
    applied: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default=false(), nullable=False
    )
