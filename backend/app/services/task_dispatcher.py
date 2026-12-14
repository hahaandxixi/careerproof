"""Resume database-backed pending jobs after request or process interruption.

The dispatcher is intentionally stateless apart from the in-process ``_active``
map: pending work lives in ``analysis_tasks`` so a crashed API process (or a
separate ``python -m app.worker`` process) picks the batch up again.

Two properties matter for multi-worker deployments:

* One batch costs three queries regardless of batch size - the pending page plus
  one version lookup per material task type - instead of one lookup per task.
* On PostgreSQL the pending page is read with ``FOR UPDATE SKIP LOCKED`` so a
  worker never waits on a row another worker is already claiming.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from contextlib import suppress
from typing import Any
from uuid import UUID

from sqlalchemy import select

from app.core.config import settings
from app.models.analysis import AnalysisTask
from app.models.enums import TaskStatus
from app.models.portfolio import ProjectVersion, ResumeVersion
from app.services.analysis import execute_match_task
from app.services.application_verification import execute_application_verification_task
from app.services.career_planning import execute_career_plan_task
from app.services.interview_practice import execute_interview_task
from app.services.portfolio import execute_project_scan_task, execute_resume_parse_task
from app.services.task_runner import run_bounded

logger = logging.getLogger(__name__)
_active: dict[UUID, asyncio.Task[None]] = {}

# (callback, positional args) ready to hand to ``run_bounded``.
_Plan = tuple[Callable[..., Awaitable[None]], tuple[Any, ...]] | None
# task id -> owned resume/project version id, resolved once per batch.
_Versions = tuple[dict[UUID, UUID], dict[UUID, UUID]]


def _plan_job_match(
    task: AnalysisTask, _versions: _Versions, _session_factory
) -> _Plan:
    return execute_match_task, (task.id,)


def _plan_application_verification(
    task: AnalysisTask, _versions: _Versions, _session_factory
) -> _Plan:
    return execute_application_verification_task, (task.id,)


def _plan_career_plan(
    task: AnalysisTask, _versions: _Versions, _session_factory
) -> _Plan:
    # Async career plans are ordinary queued tasks: the envelope row holds the
    # request, the executor stores ``resultId`` when it completes.
    return execute_career_plan_task, (task.id,)


def _plan_interview_practice(
    task: AnalysisTask, _versions: _Versions, session_factory
) -> _Plan:
    return execute_interview_task, (task.id, session_factory)


def _plan_resume_parse(
    task: AnalysisTask, versions: _Versions, _session_factory
) -> _Plan:
    version_id = versions[0].get(task.id)
    return None if version_id is None else (execute_resume_parse_task, (task.id, version_id))


def _plan_project_scan(
    task: AnalysisTask, versions: _Versions, _session_factory
) -> _Plan:
    version_id = versions[1].get(task.id)
    return None if version_id is None else (execute_project_scan_task, (task.id, version_id))


# Handlers resolve the execute_* symbols above at call time, so tests keep
# patching ``task_dispatcher.execute_match_task`` and friends.
TASK_HANDLERS: dict[str, Callable[[AnalysisTask, _Versions, Any], _Plan]] = {
    "job_match": _plan_job_match,
    "application_verification": _plan_application_verification,
    "career_plan": _plan_career_plan,
    "interview_practice": _plan_interview_practice,
    "resume_parse": _plan_resume_parse,
    "project_scan": _plan_project_scan,
}


async def _version_index(session, tasks: list[AnalysisTask]) -> _Versions:
    """Resolve material version ids for the whole batch with two queries."""
    resume_ids = {task.id for task in tasks if task.task_type == "resume_parse"}
    project_ids = {task.id for task in tasks if task.task_type == "project_scan"}
    resume_versions: dict[UUID, UUID] = {}
    project_versions: dict[UUID, UUID] = {}
    if resume_ids:
        rows = await session.execute(
            select(ResumeVersion.analysis_task_id, ResumeVersion.id).where(
                ResumeVersion.analysis_task_id.in_(resume_ids)
            )
        )
        for task_id, version_id in rows.all():
            resume_versions.setdefault(task_id, version_id)
    if project_ids:
        rows = await session.execute(
            select(ProjectVersion.analysis_task_id, ProjectVersion.id).where(
                ProjectVersion.analysis_task_id.in_(project_ids)
            )
        )
        for task_id, version_id in rows.all():
            project_versions.setdefault(task_id, version_id)
    return resume_versions, project_versions


async def _pending_jobs(
    session_factory,
) -> list[tuple[UUID, Callable[..., Awaitable[None]], tuple[Any, ...]]]:
    async with session_factory() as session:
        statement = (
            select(AnalysisTask)
            .where(AnalysisTask.status == TaskStatus.PENDING)
            .order_by(AnalysisTask.created_at, AnalysisTask.id)
            .limit(settings.task_concurrency * 4)
        )
        if session.get_bind().dialect.name == "postgresql":
            # Do not queue behind another dispatcher's claim; its rows are its own.
            statement = statement.with_for_update(skip_locked=True)
        tasks = list(await session.scalars(statement))
        versions = await _version_index(session, tasks)
    jobs: list[tuple[UUID, Callable[..., Awaitable[None]], tuple[Any, ...]]] = []
    for task in tasks:
        planner = TASK_HANDLERS.get(task.task_type)
        plan = None if planner is None else planner(task, versions, session_factory)
        if plan is not None:
            jobs.append((task.id, *plan))
    return jobs


def _forget(task_id: UUID, execution: asyncio.Task[None]) -> None:
    if _active.get(task_id) is execution:
        _active.pop(task_id, None)
    if not execution.cancelled() and (error := execution.exception()):
        logger.error("Dispatched task %s escaped its worker: %s", task_id, error)


async def dispatch_pending_tasks(session_factory) -> int:
    scheduled = 0
    for task_id, callback, args in await _pending_jobs(session_factory):
        if task_id in _active:
            continue
        execution = asyncio.create_task(
            run_bounded(callback, *args), name=f"careerproof-task-{task_id}"
        )
        _active[task_id] = execution
        execution.add_done_callback(lambda done, key=task_id: _forget(key, done))
        scheduled += 1
    return scheduled


async def stop_dispatched_tasks() -> None:
    tasks = list(_active.values())
    for task in tasks:
        task.cancel()
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)
    _active.clear()


async def wait_for_dispatched_tasks() -> None:
    """Testing hook: wait until the current dispatcher batch settles."""
    while tasks := list(_active.values()):
        with suppress(asyncio.CancelledError):
            await asyncio.gather(*tasks)
