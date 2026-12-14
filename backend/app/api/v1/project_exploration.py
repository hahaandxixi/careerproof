from fastapi import APIRouter, Depends, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.models.identity import User
from app.schemas.common import ApiResponse, success
from app.schemas.project_exploration import ProjectPreviewRequest, ProjectPreviewResult
from app.services.project_exploration import preview_project_jobs

router = APIRouter()


@router.post("/project-job-previews", response_model=ApiResponse[ProjectPreviewResult])
async def project_job_preview(
    payload: ProjectPreviewRequest,
    response: Response,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[ProjectPreviewResult]:
    """仅用本人项目预览最近至多 100 个可见岗位，不保存结果。"""
    response.headers["Cache-Control"] = "private, no-store"
    return success(await preview_project_jobs(session, payload, current_user))
