"""Daily AI budget checks, interrupted-use bookkeeping and shared display.

Moved out of :mod:`app.services.analysis`; this module only depends on the
database models, settings and :class:`app.services.ai_budget.SharedBudgetService`
so the budget subpackage does not import the analysis service back.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import UTC, datetime, timedelta, timezone
from uuid import UUID

from sqlalchemy import exists, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.database import async_session_factory
from app.models.analysis import AiUsageLog, AnalysisTask
from app.models.enums import TaskStatus
from app.models.identity import User
from app.services.ai_budget import SharedBudgetService

logger = logging.getLogger(__name__)


async def _daily_ai_budget(session: AsyncSession, user_id: UUID) -> tuple[bool, str | None, dict]:
    # Serialize external calls for the same account so concurrent tasks cannot
    # both pass the same daily budget snapshot before either usage row is saved.
    # Serialize this user's model budget without blocking notification FK checks
    # for the same recipient while a provider request is in flight.
    await session.scalar(select(User.id).where(User.id == user_id).with_for_update(key_share=True))
    local_now = datetime.now(timezone(timedelta(hours=8)))
    start_utc = local_now.replace(hour=0, minute=0, second=0, microsecond=0).astimezone(UTC)
    row = (
        await session.execute(
            select(
                # One ledger row per real model request since B-08; a task with
                # several requests still counts as exactly one report.
                func.count(func.distinct(AiUsageLog.analysis_task_id)),
                func.coalesce(func.sum(AiUsageLog.input_tokens), 0),
                func.coalesce(func.sum(AiUsageLog.output_tokens), 0),
            )
            .join(AnalysisTask, AnalysisTask.id == AiUsageLog.analysis_task_id)
            .where(
                AnalysisTask.created_by == user_id,
                AiUsageLog.created_at >= start_utc,
            )
        )
    ).one()
    reservation_cutoff = max(
        start_utc,
        datetime.now(UTC)
        - timedelta(seconds=max(int(settings.ai_workflow_timeout_seconds * 2), 600)),
    )
    active_visual_reservations = int(
        await session.scalar(
            select(func.count(AnalysisTask.id)).where(
                AnalysisTask.created_by == user_id,
                AnalysisTask.task_type == "visual_review",
                AnalysisTask.status == TaskStatus.RUNNING,
                AnalysisTask.created_at >= reservation_cutoff,
                ~exists(
                    select(AiUsageLog.id).where(
                        AiUsageLog.analysis_task_id == AnalysisTask.id
                    )
                ),
            )
        )
        or 0
    )
    report_count, input_tokens, output_tokens = map(int, row)
    effective_report_count = report_count + active_visual_reservations
    stats = {
        "reportCount": effective_report_count,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
    }
    if effective_report_count >= settings.ai_daily_report_limit:
        return False, "daily_report_limit", stats
    if (
        input_tokens + settings.ai_per_report_input_token_limit
        > settings.ai_daily_input_token_limit
    ):
        return False, "daily_input_token_limit", stats
    if (
        output_tokens + settings.ai_per_report_output_token_limit
        > settings.ai_daily_output_token_limit
    ):
        return False, "daily_output_token_limit", stats
    return True, None, stats


def _log_interrupted_booking(booking: asyncio.Task) -> None:
    if not booking.cancelled() and booking.exception():
        # Category only: database errors can embed statement parameters.
        logger.warning(
            "ai_usage.interrupted_booking_failed",
            extra={"db_error": type(booking.exception()).__name__},
        )


async def record_interrupted_usage(
    *,
    created_by: UUID,
    task_type: str,
    provider_name: str | None,
    model: str | None,
    usage: object | None,
    snapshot: dict | None = None,
    current_step: str = "请求已取消",
    session_factory=None,
) -> None:
    """Best-effort usage ledger row for a cancelled synchronous AI call.

    A cancelled request is unwound while its own session is still open, but that
    session may hold a cancelled connection. The booking therefore runs in a
    shielded task on an independent session: the provider has already been paid
    for these tokens, so losing the row would under-count the daily budget.

    Nothing is written when the provider reported no tokens, and no booking
    failure may mask the cancellation the caller is re-raising.
    """
    if usage is None:
        return
    if not (usage.input_tokens or usage.output_tokens or usage.cache_hit_tokens):
        return

    factory = session_factory or async_session_factory

    async def _book() -> None:
        async with factory() as session:
            task = AnalysisTask(
                created_by=created_by,
                task_type=task_type,
                status=TaskStatus.FAILED,
                progress=100,
                current_step=current_step,
                completed_at=datetime.now(UTC),
                input_snapshot={
                    **(snapshot or {}),
                    "interrupted": "request_cancelled",
                    "usage": usage.model_dump(),
                },
            )
            session.add(task)
            await session.flush()
            session.add(
                AiUsageLog(
                    analysis_task_id=task.id,
                    model=model or "unknown",
                    input_tokens=usage.input_tokens,
                    output_tokens=usage.output_tokens,
                    cache_hit_tokens=usage.cache_hit_tokens,
                    latency_ms=usage.latency_ms,
                    unit_price_snapshot={"provider": provider_name, "priceVerified": False},
                )
            )
            await session.commit()

    booking = asyncio.create_task(_book())
    try:
        await asyncio.shield(booking)
    except asyncio.CancelledError:
        # A second cancellation arrived while booking. Leave the shielded write
        # running and re-raise: the caller's cancellation must never be swallowed.
        booking.add_done_callback(_log_interrupted_booking)
        raise
    except Exception as exc:  # booking is auxiliary; never replace the original error
        logger.warning(
            "ai_usage.interrupted_booking_failed", extra={"db_error": type(exc).__name__},
        )


async def _shared_budget_display(session: AsyncSession, user_id: UUID) -> dict:
    """Advisory snapshot; atomic physical-request admission makes the decision."""
    budget = SharedBudgetService()
    capacity = await budget.capacity(session, user_id, day=budget.today())
    return {"reportCount": len(capacity.task_ids), "inputTokens": capacity.inputs,
            "outputTokens": capacity.outputs, "admissionMode": "shared_daily_v1",
            "tokenBasis": "capacity_actual_plus_unknown_bounds",
            "knownInputTokens": capacity.known_inputs, "knownOutputTokens": capacity.known_outputs,
            "heldInputBound": capacity.held_inputs, "heldOutputBound": capacity.held_outputs,
            "adjustedInputCapacity": capacity.adjusted_inputs,
            "adjustedOutputCapacity": capacity.adjusted_outputs,
            "unknownReservationCount": capacity.unknown_count}
