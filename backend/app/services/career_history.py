from datetime import datetime
from uuid import UUID

from pydantic import ValidationError
from sqlalchemy import select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.analysis import AnalysisTask
from app.models.enums import TaskStatus
from app.models.identity import User
from app.schemas.analysis import CareerPlanResult
from app.services.career_planning import PLAN_HISTORY_PAGE_SIZE, latest_plan


def _records(owner_id: UUID):
    return select(
        AnalysisTask.id, AnalysisTask.created_at, AnalysisTask.input_snapshot
    ).where(
        AnalysisTask.created_by == owner_id,
        AnalysisTask.task_type == "career_plan",
        AnalysisTask.status == TaskStatus.COMPLETED,
    )


async def _saved_at(session: AsyncSession, owner_id: UUID, task_id: UUID) -> datetime | None:
    # Async tasks are queued before the actual save. Compare saves, not queue times.
    records = _records(owner_id)
    row = (await session.execute(records.where(AnalysisTask.id == task_id))).one_or_none()
    if not row:
        return None
    snapshot = row.input_snapshot
    if snapshot.get("mode") != "async":
        return row.created_at
    wrapper = snapshot.get("careerPlan")
    if not isinstance(wrapper, dict) or snapshot.get("resultId") != str(task_id):
        return None
    if "sourcePlanId" in wrapper and wrapper["sourcePlanId"] is None:
        # The request was not saved. Only earlier records existed at submission.
        return row.created_at
    try:
        source_id = UUID(str(wrapper.get("sourcePlanId")))
    except ValueError:
        return None
    source = (await session.execute(records.where(AnalysisTask.id == source_id))).one_or_none()
    if not source or source.input_snapshot.get("mode") == "async":
        return None
    return source.created_at


def _usable(plan: CareerPlanResult, task_id: UUID) -> bool:
    if plan.plan_id != task_id or plan.ai_fallback_used or not (plan.ai_model or "").strip():
        return False
    if plan.ai_status == "partially_validated":
        return bool(plan.partial_advice)
    return bool(
        plan.ai_status == "validated" and plan.ai_plan
        and any(row.job_id == plan.ai_plan.focus_job_id for row in plan.ai_plan.advice)
    )


async def last_valid_plan_id(
    session: AsyncSession, user: User, before: UUID | None = None,
) -> UUID | None:
    """Look up only the owner's most recent usable plan. Do not send the plan itself."""
    history = _records(user.id)
    if before:
        cutoff = await _saved_at(session, user.id, before)
        if not cutoff:
            return None
        history = history.where(AnalysisTask.created_at < cutoff)
    history = history.order_by(
        AnalysisTask.created_at.desc(), AnalysisTask.id.desc()
    ).limit(PLAN_HISTORY_PAGE_SIZE)
    page = history
    while True:
        rows = (await session.execute(page)).all()
        for task_id, _, snapshot in rows:
            if not isinstance(snapshot, dict) or snapshot.get("mode") == "async":
                continue
            data = snapshot.get("result")
            if not isinstance(data, dict) or data.get(
                "aiStatus", data.get("ai_status")
            ) not in {"validated", "partially_validated"}:
                continue
            try:
                candidate = await latest_plan(session, user, task_id)
            except ValidationError:
                # A damaged old snapshot must not hide an earlier usable plan.
                continue
            if candidate and _usable(candidate, task_id):
                return task_id
        if len(rows) < PLAN_HISTORY_PAGE_SIZE:
            return None
        last = rows[-1]
        page = history.where(
            tuple_(AnalysisTask.created_at, AnalysisTask.id) < (last.created_at, last.id)
        )
