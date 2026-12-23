from datetime import UTC, datetime
from uuid import UUID

from pydantic import ValidationError
from sqlalchemy import select, tuple_
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.analysis import AnalysisTask
from app.models.enums import TaskStatus
from app.models.identity import User
from app.schemas.analysis import CareerPlanResult
from app.schemas.career_history import CareerPlanView, CareerPlanWithHistory, PreviousLearningPlan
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


def _learning_plan(
    plan: CareerPlanResult, task_id: UUID, saved_at: datetime,
) -> PreviousLearningPlan | None:
    if (
        plan.plan_id != task_id or plan.ai_status != "validated" or not plan.ai_model
        or plan.ai_fallback_used or not plan.ai_plan
    ):
        return None
    focus = plan.ai_plan.focus_job_id
    jobs = [job for job in plan.recommendations if job.job_id == focus]
    advice = [item for item in plan.ai_plan.advice if item.job_id == focus]
    if len(jobs) != 1 or len(advice) != 1 or not advice[0].task_plan:
        return None
    return PreviousLearningPlan(
        plan_id=task_id,
        saved_at=saved_at if saved_at.tzinfo else saved_at.replace(tzinfo=UTC),
        materials=plan.materials,
        job_title=jobs[0].job_title,
        next_task=advice[0].next_task,
        steps=advice[0].task_plan.steps,
    )


async def _previous(
    session: AsyncSession, user: User, before: datetime,
) -> PreviousLearningPlan | None:
    history = _records(user.id).where(AnalysisTask.created_at < before).order_by(
        AnalysisTask.created_at.desc(), AnalysisTask.id.desc()
    ).limit(PLAN_HISTORY_PAGE_SIZE)
    page = history
    while True:
        rows = (await session.execute(page)).all()
        for task_id, saved_at, snapshot in rows:
            # Skip async duplicates and failed attempts before re-reading candidates.
            if not isinstance(snapshot, dict) or snapshot.get("mode") == "async":
                continue
            data = snapshot.get("result")
            if not isinstance(data, dict) or data.get(
                "aiStatus", data.get("ai_status")
            ) != "validated":
                continue
            try:
                candidate = await latest_plan(session, user, task_id)
            except ValidationError:
                # A damaged old snapshot must not hide the current result.
                continue
            if candidate:
                summary = _learning_plan(candidate, task_id, saved_at)
                if summary:
                    return summary
        if len(rows) < PLAN_HISTORY_PAGE_SIZE:
            return None
        last = rows[-1]
        page = history.where(
            tuple_(AnalysisTask.created_at, AnalysisTask.id) < (last.created_at, last.id)
        )


async def read_career_plan(
    session: AsyncSession, user: User, plan_id: UUID | None = None,
) -> CareerPlanView | None:
    current = await latest_plan(session, user, plan_id)
    if not current or not current.ai_fallback_used or current.ai_plan or current.partial_advice:
        return current
    task_id = plan_id or current.plan_id
    if not task_id:
        return current
    before = await _saved_at(session, user.id, task_id)
    previous = await _previous(session, user, before) if before else None
    if not previous:
        return current
    return CareerPlanWithHistory(**current.model_dump(), previous_learning_plan=previous)
