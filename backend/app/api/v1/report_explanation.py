"""On-demand opt-in explanation route for an owned frozen match report."""

from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.models.enums import TaskStatus
from app.models.identity import User
from app.schemas.analysis import TaskAccepted
from app.schemas.common import ApiResponse, success
from app.services.analysis import execute_match_task
from app.services.report_explanation import (
    ReportExplanationRequest,
    ReportExplanationService,
)
from app.services.task_runner import FastAPIBackgroundTaskRunner, TaskSubmissionService

router = APIRouter()


@router.post(
    "/match-reports/{report_id}/explanation",
    response_model=ApiResponse[TaskAccepted],
    status_code=202,
)
async def create_report_explanation(
    report_id: UUID,
    payload: ReportExplanationRequest,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[TaskAccepted]:
    accepted = await ReportExplanationService(session).create(
        report_id, payload, current_user
    )
    if accepted.status == TaskStatus.PENDING:
        TaskSubmissionService(FastAPIBackgroundTaskRunner()).submit(
            background_tasks, execute_match_task, accepted.task_id
        )
    return success(accepted, message="accepted")
