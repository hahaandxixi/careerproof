from __future__ import annotations

import asyncio
import weakref
from contextlib import suppress
from time import monotonic
from typing import Literal
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, Header, Query
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.api.v1.workbench_summary import WorkbenchSummary, workbench_summary
from app.core.config import settings
from app.core.database import async_session_factory, get_session
from app.core.exceptions import AppError
from app.models.enums import TaskStatus
from app.models.identity import User
from app.repositories.analysis import AnalysisRepository
from app.schemas.analysis import (
    AnalysisTaskView,
    CareerPlanRequest,
    CareerPlanResult,
    EvidenceReviewUpdate,
    JobRecommendationRequest,
    JobRecommendationResult,
    MatchCreate,
    MatchItemView,
    MatchReportHistorySummary,
    MatchReportView,
    SkillPanoramaReport,
    TaskAccepted,
)
from app.schemas.common import ApiResponse, PaginatedData, success
from app.schemas.report_comparison import ReportComparison
from app.services.analysis import AnalysisService, execute_match_task, format_sse_event
from app.services.career_planning import (
    create_career_plan,
    create_career_plan_task,
    execute_career_plan_task,
    latest_plan,
)
from app.services.portfolio import retry_material_task
from app.services.recommendations import recommend_jobs
from app.services.report_comparison import compare_reports, previous_comparison
from app.services.task_events import (
    record_task_event,
    replay_task_events,
    subscribe_task_events,
)
from app.services.task_runner import FastAPIBackgroundTaskRunner, TaskSubmissionService

router = APIRouter()


class _StreamSlot:
    """Concurrency lease for one live progress stream.

    Held weakly by the per-loop registry, so a stream abandoned without being
    iterated (tests, disconnected clients) frees its slot on garbage collection.
    """


# Per-loop so parallel pytest event loops cannot exhaust each other's budget.
_active_streams: weakref.WeakKeyDictionary[
    asyncio.AbstractEventLoop, weakref.WeakSet[_StreamSlot]
] = weakref.WeakKeyDictionary()


def _acquire_stream_slot() -> tuple[weakref.WeakSet[_StreamSlot], _StreamSlot]:
    loop = asyncio.get_running_loop()
    streams = _active_streams.get(loop)
    if streams is None:
        streams = weakref.WeakSet()
        _active_streams[loop] = streams
    if len(streams) >= settings.sse_max_concurrent_streams:
        raise AppError("实时进度连接数已达上限，请稍后重试", code=4292, status_code=429)
    slot = _StreamSlot()
    streams.add(slot)
    return streams, slot


@router.post("/career-plans", response_model=ApiResponse[CareerPlanResult])
async def create_career_plan_endpoint(
    payload: CareerPlanRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[CareerPlanResult]:
    return success(await create_career_plan(session, payload, current_user))


@router.post(
    "/career-plans/async", response_model=ApiResponse[TaskAccepted], status_code=202
)
async def create_career_plan_async(
    payload: CareerPlanRequest,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
    idempotency_key: str | None = Header(default=None, alias="X-Idempotency-Key"),
) -> ApiResponse[TaskAccepted]:
    """Queue a career plan instead of holding the request open for the model.

    Progress and completion arrive on ``/analysis-tasks/{task_id}/events``;
    ``resultId`` in the task view names the saved plan to fetch afterwards. A
    repeated ``X-Idempotency-Key`` (or ``idempotencyKey``) returns the same task
    so a retried request cannot buy two model calls.
    """
    key = (idempotency_key or payload.idempotency_key or "").strip() or None
    task, created = await create_career_plan_task(
        session, payload, current_user, idempotency_key=key
    )
    if created:
        TaskSubmissionService(FastAPIBackgroundTaskRunner()).submit(
            background_tasks, execute_career_plan_task, task.id
        )
    return success(TaskAccepted(task_id=task.id, status=task.status), message="accepted")


@router.get("/career-plans/latest", response_model=ApiResponse[CareerPlanResult | None])
async def latest_career_plan_endpoint(
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[CareerPlanResult | None]:
    return success(await latest_plan(session, current_user))


@router.get("/career-plans/{plan_id}", response_model=ApiResponse[CareerPlanResult])
async def career_plan_endpoint(
    plan_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[CareerPlanResult]:
    result = await latest_plan(session, current_user, plan_id)
    if result is None:
        raise AppError("未找到职业规划", code=4040, status_code=404)
    return success(result)


@router.post(
    "/job-recommendations",
    response_model=ApiResponse[JobRecommendationResult],
)
async def create_job_recommendations(
    payload: JobRecommendationRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[JobRecommendationResult]:
    return success(await recommend_jobs(session, payload, current_user))


@router.post("/matches", response_model=ApiResponse[TaskAccepted], status_code=202)
async def create_match(
    payload: MatchCreate,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[TaskAccepted]:
    accepted = await AnalysisService(session).create_match_task(payload, current_user)
    TaskSubmissionService(FastAPIBackgroundTaskRunner()).submit(
        background_tasks,
        execute_match_task,
        accepted.task_id,
    )
    return success(accepted, message="accepted")


@router.post(
    "/analysis-tasks/{task_id}/retry", response_model=ApiResponse[TaskAccepted], status_code=202
)
async def retry_task(
    task_id: UUID,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[TaskAccepted]:
    task = await AnalysisService(session).get_task(task_id, current_user)
    if task.task_type == "job_match":
        accepted = await AnalysisService(session).retry_match(task_id, current_user)
        callback, args = execute_match_task, (task_id,)
    else:
        accepted, callback, args = await retry_material_task(session, task_id, current_user)
    TaskSubmissionService(FastAPIBackgroundTaskRunner()).submit(background_tasks, callback, *args)
    return success(accepted, message="accepted")


@router.get("/workbench/summary", response_model=ApiResponse[WorkbenchSummary])
async def get_workbench_summary(
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[WorkbenchSummary]:
    return success(await workbench_summary(session, current_user))


@router.get("/match-reports", response_model=ApiResponse[PaginatedData[MatchReportHistorySummary]])
async def list_match_reports(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100, alias="pageSize"),
    q: str | None = Query(default=None, max_length=200),
    job_id: UUID | None = Query(default=None, alias="jobId"),
    scope: Literal["product", "all"] = Query(default="product"),
    candidate_id: str | None = Query(default=None, alias="candidateId", max_length=200),
    view: Literal["reports", "jobs"] = Query(default="reports"),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[PaginatedData[MatchReportHistorySummary]]:
    return success(await AnalysisService(session).list_reports(
        current_user, page, page_size, q=q, job_id=job_id, scope=scope,
        view=view, candidate_id=candidate_id,
    ))


@router.get(
    "/match-reports/skill-panorama/summary",
    response_model=ApiResponse[PaginatedData[SkillPanoramaReport]],
)
async def get_skill_panorama_summary(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=12, ge=1, le=12, alias="pageSize"),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[PaginatedData[SkillPanoramaReport]]:
    return success(await AnalysisService(session).skill_panorama(current_user, page, page_size))


@router.get("/analysis-tasks/{task_id}", response_model=ApiResponse[AnalysisTaskView])
async def get_analysis_task(
    task_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[AnalysisTaskView]:
    return success(await AnalysisService(session).get_task(task_id, current_user))


def _parse_last_event_id(raw: str | None) -> int | None:
    """Parse an ``EventSource`` replay cursor; junk from any client is ignored."""
    if raw is None:
        return None
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return None
    return value if value >= 0 else None


def _state_from_payload(payload: dict) -> tuple[str, int, str | None] | None:
    status, progress = payload.get("status"), payload.get("progress")
    if not isinstance(status, str) or not isinstance(progress, int):
        return None
    return (status, progress, payload.get("currentStep"))


@router.get("/analysis-tasks/{task_id}/events", response_class=StreamingResponse)
async def task_events(
    task_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
    last_event_id: str | None = Header(default=None, alias="Last-Event-ID"),
) -> StreamingResponse:
    authorized_task = await AnalysisService(session).get_task(task_id, current_user)
    # Every authorization read starts a transaction. Release its connection
    # before the long-lived stream, including for non-verification tasks.
    await session.commit()
    slots, slot = _acquire_stream_slot()
    resume_after = _parse_last_event_id(last_event_id)

    async def stream():
        started = monotonic()
        last_state: tuple[str, int, str | None] | None = None
        last_write = started
        # Handed to EventSource once, on the very first frame: a proxy-safe
        # reconnect delay. SSE fields are order-independent inside a frame, so
        # it rides along with the first state event instead of an extra frame.
        pending_retry: int | None = settings.sse_retry_ms

        def render(event: str, payload: dict, seq: int) -> str:
            nonlocal pending_retry
            frame = format_sse_event(
                event,
                {**payload, "eventSeq": seq},
                event_id=seq,
                retry_ms=pending_retry,
            )
            pending_retry = None
            return frame

        try:
            # A reconnecting client states where it stopped; replay what this
            # process still remembers before reading the live row.
            if resume_after is not None:
                for frame in replay_task_events(task_id, after=resume_after):
                    yield render(frame.event, frame.payload, frame.seq)
                    last_write = monotonic()
                    replay_state = _state_from_payload(frame.payload)
                    if replay_state is not None:
                        last_state = replay_state
            while True:
                # Subscribe before reading: a commit landing between the read and
                # the wait still wakes us instead of being lost until the poll.
                async with subscribe_task_events(task_id) as wakeup:
                    async with async_session_factory() as polling_session:
                        task = await AnalysisRepository(polling_session).get_task(task_id)
                        if not task:
                            yield format_sse_event("task.failed", {"message": "任务不存在"})
                            return
                        if task.task_type == "application_verification":
                            try:
                                await AnalysisService(polling_session).get_task(
                                    task_id, current_user
                                )
                                await polling_session.commit()
                            except AppError:
                                yield format_sse_event(
                                    "task.failed", {"message": "投递授权已失效或依据已变化"}
                                )
                                return
                        state = (task.status.value, task.progress, task.current_step)
                        if state != last_state:
                            event = (
                                "task.completed"
                                if task.status == TaskStatus.COMPLETED
                                else "task.failed"
                                if task.status == TaskStatus.FAILED
                                else "task.progress"
                            )
                            payload = {
                                "taskId": str(task.id),
                                "status": task.status.value,
                                "progress": task.progress,
                                "currentStep": task.current_step,
                                "errorMessage": task.error_message,
                            }
                            seq = record_task_event(task_id, event, payload)
                            yield render(event, payload, seq)
                            last_write = monotonic()
                            last_state = state
                        if task.status in {
                            TaskStatus.COMPLETED,
                            TaskStatus.FAILED,
                            TaskStatus.CANCELLED,
                        }:
                            return
                    if monotonic() - started >= settings.sse_max_duration_seconds:
                        # Close gently instead of pinning a zombie connection to
                        # a task that may never move again; the client can re-open.
                        yield format_sse_event(
                            "task.timeout", {"message": "实时进度连接已达时限，请刷新任务状态"}
                        )
                        return
                    silence = monotonic() - last_write
                    if silence >= settings.sse_keepalive_seconds:
                        # Comment frame: a 60s-idle reverse proxy sees traffic
                        # while the task itself is still queued or thinking.
                        yield ": ping\n\n"
                        last_write = monotonic()
                    wait = min(
                        settings.sse_poll_fallback_seconds,
                        max(0.05, settings.sse_keepalive_seconds - (monotonic() - last_write)),
                    )
                    with suppress(TimeoutError):
                        # Instant push on a real change, slow poll as the floor.
                        await asyncio.wait_for(wakeup.get(), timeout=wait)
        finally:
            slots.discard(slot)

    # The frontend proxy may buffer small compressed progress frames until EOF.
    # Match reports need their evidence checkpoints while analysis is running.
    cache_control = (
        "no-cache, no-transform" if authorized_task.task_type == "job_match" else "no-cache"
    )
    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": cache_control, "X-Accel-Buffering": "no"},
    )


@router.get("/match-reports/{report_id}", response_model=ApiResponse[MatchReportView])
async def get_match_report(
    report_id: UUID,
    scope: Literal["product", "all"] = Query(default="all"),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[MatchReportView]:
    return success(await AnalysisService(session).get_report(
        report_id, current_user, product=scope == "product",
    ))


@router.patch(
    "/match-reports/{report_id}/items/{requirement_id}/review",
    response_model=ApiResponse[MatchItemView],
)
async def review_match_evidence(
    report_id: UUID,
    requirement_id: UUID,
    payload: EvidenceReviewUpdate,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[MatchItemView]:
    item = await AnalysisService(session).review_evidence(
        report_id, requirement_id, payload, current_user
    )
    return success(item, message="reviewed")


@router.get("/match-reports/{target_id}/previous-comparison",
            response_model=ApiResponse[ReportComparison | None])
async def get_previous_comparison(
    target_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await previous_comparison(session, target_id, current_user))


@router.get("/match-reports/{base_id}/comparison/{target_id}",
            response_model=ApiResponse[ReportComparison])
async def get_report_comparison(
    base_id: UUID, target_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await compare_reports(session, base_id, target_id, current_user))
