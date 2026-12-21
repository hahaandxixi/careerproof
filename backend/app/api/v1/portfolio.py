from typing import Literal
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, Query
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.api.upload_admission import (
    ProjectUploadForm,
    ResumeUploadForm,
    ResumeVersionUploadForm,
    authenticated_upload,
    multipart_body,
)
from app.core.config import settings
from app.core.database import get_session
from app.models.identity import User
from app.schemas.common import ApiResponse, success
from app.schemas.portfolio import (
    KnowledgeSearchResult,
    MaterialArchiveUpdate,
    MaterialVersionView,
    ProjectCreate,
    ProjectFilePreview,
    ProjectFileView,
    ProjectHistoryView,
    ProjectVersionUploadData,
    ProjectView,
    ResumeHistoryView,
    ResumePreview,
    ResumeUploadData,
)
from app.services.portfolio import (
    RESUME_MAX_BYTES,
    PortfolioService,
    execute_project_scan_task,
    execute_resume_parse_task,
)
from app.services.retrieval import search_owned_chunks
from app.services.task_runner import FastAPIBackgroundTaskRunner, TaskSubmissionService

router = APIRouter()
resume_upload_form = authenticated_upload(ResumeUploadForm, lambda: RESUME_MAX_BYTES)
resume_version_upload = authenticated_upload(ResumeVersionUploadForm, lambda: RESUME_MAX_BYTES)
project_upload_form = authenticated_upload(ProjectUploadForm, lambda: settings.max_archive_bytes)


@router.get("/knowledge/search", response_model=ApiResponse[list[KnowledgeSearchResult]])
async def search_knowledge(
    q: str = Query(min_length=1, max_length=200),
    limit: int = Query(default=8, ge=1, le=20),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[KnowledgeSearchResult]]:
    return success(await search_owned_chunks(session, current_user, q, limit))


@router.get("/resume-versions/{version_id}/preview", response_model=ApiResponse[ResumePreview])
async def preview_resume(
    version_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[ResumePreview]:
    return success(await PortfolioService(session).preview_resume(version_id, current_user))


@router.get(
    "/project-versions/{version_id}/files", response_model=ApiResponse[list[ProjectFileView]]
)
async def project_files(
    version_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[ProjectFileView]]:
    return success(await PortfolioService(session).list_project_files(version_id, current_user))


@router.get("/project-files/{file_id}", response_model=ApiResponse[ProjectFilePreview])
async def preview_project_file(
    file_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[ProjectFilePreview]:
    return success(await PortfolioService(session).preview_project_file(file_id, current_user))


@router.get("/resumes", response_model=ApiResponse[list[ResumeHistoryView]])
async def list_resumes(
    include_archived: bool = Query(default=False, alias="includeArchived"),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[ResumeHistoryView]]:
    return success(await PortfolioService(session).list_resumes(current_user, include_archived))


@router.get("/resumes/{resume_id}/versions", response_model=ApiResponse[list[MaterialVersionView]])
async def list_resume_versions(
    resume_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[MaterialVersionView]]:
    return success(await PortfolioService(session).list_resume_versions(resume_id, current_user))


@router.get("/projects", response_model=ApiResponse[list[ProjectHistoryView]])
async def list_projects(
    include_archived: bool = Query(default=False, alias="includeArchived"),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[ProjectHistoryView]]:
    return success(await PortfolioService(session).list_projects(current_user, include_archived))


@router.patch("/materials/{kind}/{material_id}/archive", response_model=ApiResponse[dict])
async def archive_material(
    kind: Literal["resume", "project"],
    material_id: UUID,
    payload: MaterialArchiveUpdate,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[dict]:
    return success(
        await PortfolioService(session).archive_material(
            kind, material_id, payload.archived, current_user
        )
    )


@router.get(
    "/projects/{project_id}/versions", response_model=ApiResponse[list[MaterialVersionView]]
)
async def list_project_versions(
    project_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[MaterialVersionView]]:
    return success(await PortfolioService(session).list_project_versions(project_id, current_user))


def _submit_resume_parse(background_tasks: BackgroundTasks, accepted: ResumeUploadData) -> None:
    TaskSubmissionService(FastAPIBackgroundTaskRunner()).submit(
        background_tasks, execute_resume_parse_task, accepted.task_id, accepted.version_id,
    )


@router.post(
    "/resumes", response_model=ApiResponse[ResumeUploadData], status_code=202,
    openapi_extra=multipart_body(ResumeUploadForm),
)
async def upload_resume(
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
    form: ResumeUploadForm = Depends(resume_upload_form),
) -> ApiResponse[ResumeUploadData]:
    file = form.file
    content = await file.read(RESUME_MAX_BYTES + 1)
    accepted = await PortfolioService(session).create_resume_upload(
        title=form.title,
        filename=file.filename or "resume",
        mime_type=file.content_type or "application/octet-stream",
        content=content,
        current_user=current_user,
        request_id=form.request_id,
    )
    _submit_resume_parse(background_tasks, accepted)
    return success(accepted, message="accepted")


@router.post(
    "/resumes/{resume_id}/versions", response_model=ApiResponse[ResumeUploadData], status_code=202,
    openapi_extra=multipart_body(ResumeVersionUploadForm),
)
async def upload_resume_version(
    resume_id: UUID,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
    form: ResumeVersionUploadForm = Depends(resume_version_upload),
) -> ApiResponse[ResumeUploadData]:
    accepted, created = await PortfolioService(session).append_resume_version(
        resume_id=resume_id,
        request_id=form.request_id,
        filename=form.file.filename or "resume",
        mime_type=form.file.content_type or "application/octet-stream",
        content=await form.file.read(RESUME_MAX_BYTES + 1),
        current_user=current_user,
    )
    if created:
        _submit_resume_parse(background_tasks, accepted)
    return success(accepted, message="accepted")


@router.post("/projects", response_model=ApiResponse[ProjectView], status_code=201)
async def create_project(
    payload: ProjectCreate,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[ProjectView]:
    return success(
        await PortfolioService(session).create_project(payload, current_user),
        message="created",
    )


@router.post(
    "/projects/{project_id}/versions",
    response_model=ApiResponse[ProjectVersionUploadData],
    status_code=202,
    openapi_extra=multipart_body(ProjectUploadForm),
)
async def upload_project_version(
    project_id: UUID,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
    form: ProjectUploadForm = Depends(project_upload_form),
) -> ApiResponse[ProjectVersionUploadData]:
    file = form.file
    content = await file.read(settings.max_archive_bytes + 1)
    accepted, created = await PortfolioService(session).create_project_version(
        project_id=project_id,
        filename=file.filename or "project.zip",
        content=content,
        current_user=current_user,
        request_id=form.request_id,
        material_role=form.material_role,
    )
    if created:
        TaskSubmissionService(FastAPIBackgroundTaskRunner()).submit(
            background_tasks,
            execute_project_scan_task,
            accepted.task_id,
            accepted.version_id,
        )
    return success(accepted, message="accepted")
