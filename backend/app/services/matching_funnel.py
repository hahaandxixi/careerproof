from __future__ import annotations

from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import case, func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.matching_funnel import STEP_NAMES, MatchingFunnelJourney

KINDS = ("resume", "project")
SUMMARY_STEPS = (*STEP_NAMES, "pending")


async def record_matching_funnel_event(
    session: AsyncSession,
    journey_id: UUID,
    step: str,
    kind: str | None = None,
) -> None:
    if step not in STEP_NAMES:
        raise ValueError("unknown matching funnel step")
    if kind is not None and kind not in KINDS:
        raise ValueError("unknown matching funnel kind")

    now = datetime.now(UTC)
    insert_values: dict[str, object] = {name: False for name in STEP_NAMES}
    insert_values[step] = True
    insert_values.update(
        journey_id=journey_id,
        kind=kind,
        started_at=now if step == "start" else None,
    )
    updates: dict[object, object] = {getattr(MatchingFunnelJourney, step): True}
    if step == "start":
        updates[MatchingFunnelJourney.started_at] = func.coalesce(
            MatchingFunnelJourney.started_at, now
        )
    if kind is not None:
        updates[MatchingFunnelJourney.kind] = func.coalesce(
            MatchingFunnelJourney.kind, kind
        )

    dialect = session.get_bind().dialect.name
    if dialect == "postgresql":
        insert = pg_insert
    elif dialect == "sqlite":
        insert = sqlite_insert
    else:
        raise RuntimeError(f"unsupported database dialect for matching funnel: {dialect}")

    statement = (
        insert(MatchingFunnelJourney)
        .values(**insert_values)
        .on_conflict_do_update(
            index_elements=[MatchingFunnelJourney.journey_id],
            set_=updates,
        )
    )
    await session.execute(statement)
    await session.commit()


async def matching_funnel_summary(
    session: AsyncSession,
    days: int,
    *,
    now: datetime | None = None,
) -> dict[str, object]:
    if not 1 <= days <= 30:
        raise ValueError("days must be between 1 and 30")
    current = datetime.now(UTC) if now is None else now
    cutoff = current - timedelta(days=days)
    totals = [
        func.coalesce(
            func.sum(case((getattr(MatchingFunnelJourney, name).is_(True), 1), else_=0)),
            0,
        ).label(name)
        for name in STEP_NAMES
    ]
    # Retry outcomes overlap. Count outstanding journeys directly, never as
    # the difference of independent totals.
    pending = (
        MatchingFunnelJourney.submitted
        & ~MatchingFunnelJourney.upload_failed
        & ~MatchingFunnelJourney.parse_failed
        & ~MatchingFunnelJourney.parsed
    )
    totals.append(func.sum(case((pending, 1), else_=0)).label("pending"))
    statement = (
        select(MatchingFunnelJourney.kind, *totals)
        .where(
            MatchingFunnelJourney.started_at.is_not(None),
            MatchingFunnelJourney.started_at >= cutoff,
        )
        .group_by(MatchingFunnelJourney.kind)
    )
    counts = {group: dict.fromkeys(SUMMARY_STEPS, 0) for group in ("overall", *KINDS)}
    for row in await session.execute(statement):
        kind = row[0]
        for name, value in zip(SUMMARY_STEPS, row[1:], strict=True):
            count = int(value or 0)
            counts["overall"][name] += count
            if kind in KINDS:
                counts[kind][name] += count
    return {"days": days, **counts}
