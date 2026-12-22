from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.models.identity import User
from app.schemas.common import ApiResponse, success
from app.schemas.evidence_growth import (
    GrowthAnalyze,
    GrowthCreate,
    GrowthMaterials,
    ReportSupplements,
)
from app.schemas.growth_answer import AnswerDraftSave
from app.schemas.pagination import GrowthTaskPage
from app.services.analysis import execute_match_task
from app.services.evidence_growth import EvidenceGrowthService
from app.services.growth_answer import GrowthAnswerService
from app.services.report_supplements import report_supplements
from app.services.task_runner import FastAPIBackgroundTaskRunner, TaskSubmissionService

router = APIRouter()


@router.get("/match-reports/{report_id}/supplements", response_model=ApiResponse[list[dict]])
async def supplements(
    report_id: UUID, response: Response,
    user: User = Depends(get_current_user), session: AsyncSession = Depends(get_session),
):
    response.headers["Cache-Control"] = "private, no-store"
    return success(await report_supplements(session, report_id, user))


@router.post("/match-reports/{report_id}/supplements", response_model=ApiResponse[list[dict]])
async def add_supplements(
    report_id: UUID, payload: ReportSupplements,
    user: User = Depends(get_current_user), session: AsyncSession = Depends(get_session),
):
    return success(await report_supplements(session, report_id, user, payload))


@router.post(
    "/match-reports/{report_id}/growth-tasks", response_model=ApiResponse[dict], status_code=201
)
async def create(
    report_id: UUID,
    payload: GrowthCreate,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await EvidenceGrowthService(session).create(report_id, payload, user))


@router.get("/growth-tasks", response_model=ApiResponse[GrowthTaskPage])
async def list_tasks(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100, alias="pageSize"),
    q: str = Query(default="", max_length=200),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await EvidenceGrowthService(session).list(user, page, page_size, q))


@router.get("/growth-tasks/{task_id}", response_model=ApiResponse[dict])
async def get(
    task_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await EvidenceGrowthService(session).get(task_id, user))


@router.put("/growth-tasks/{task_id}/materials", response_model=ApiResponse[dict])
async def attach(
    task_id: UUID,
    payload: GrowthMaterials,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await EvidenceGrowthService(session).attach(task_id, payload, user))


@router.post("/growth-tasks/{task_id}/analyze", response_model=ApiResponse[dict], status_code=202)
async def analyze(
    task_id: UUID,
    payload: GrowthAnalyze,
    background_tasks: BackgroundTasks,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    result = await EvidenceGrowthService(session).analyze(task_id, payload, user)
    if result["analysisStatus"] == "pending":
        TaskSubmissionService(FastAPIBackgroundTaskRunner()).submit(
            background_tasks, execute_match_task, UUID(result["analysisTaskId"])
        )
    return success(result)


@router.get("/growth-tasks/{task_id}/answer-draft", response_model=ApiResponse[dict | None])
async def get_answer_draft(
    task_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await GrowthAnswerService(session).get(task_id, user))


@router.put("/growth-tasks/{task_id}/answer-draft", response_model=ApiResponse[dict])
async def save_answer_draft(
    task_id: UUID,
    payload: AnswerDraftSave,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await GrowthAnswerService(session).save(task_id, payload, user))


@router.get(
    "/growth-tasks/{task_id}/answer-draft/references",
    response_model=ApiResponse[list[dict]],
)
async def list_answer_draft_references(
    task_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await GrowthAnswerService(session).selectable_references(task_id, user))


@router.get(
    "/match-reports/{report_id}/growth-tasks/{requirement_id}",
    response_model=ApiResponse[dict | None],
)
async def existing(
    report_id: UUID,
    requirement_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await EvidenceGrowthService(session).existing(report_id, requirement_id, user))


@router.get(
    "/match-reports/{report_id}/enterprise-replies/{requirement_id}",
    response_model=ApiResponse[dict | None],
)
async def enterprise_reply(
    report_id: UUID,
    requirement_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
    application_id: UUID | None = Query(default=None, alias="applicationId"),
):
    result = await EvidenceGrowthService(session).enterprise_reply(
        report_id, requirement_id, user, application_id=application_id
    )
    return success(result)
