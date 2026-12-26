from typing import Literal
from urllib.parse import quote
from uuid import UUID

from fastapi import APIRouter, BackgroundTasks, Depends, Query
from fastapi.responses import Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.models.identity import User
from app.schemas.application_verification import ApplicationVerificationRequest
from app.schemas.applications import ApplicationCreate, ApplicationReply, ResumeSubmission
from app.schemas.common import ApiResponse, PaginatedData, success
from app.schemas.recruitment import (
    FinalResultEdit,
    HandoffEdit,
    RatingCommentRequest,
    ReviewDecisionEdit,
    RoundReportEdit,
    ScheduleEdit,
    ScoreEdit,
    WorkflowEdit,
)
from app.services.application_verification import (
    ApplicationVerificationService,
    execute_application_verification_task,
)
from app.services.applications import ApplicationService
from app.services.rating_comments import rating_comment
from app.services.recruitment import RecruitmentService
from app.services.recruitment_stage import RecruitmentStage
from app.services.resume_screening import analyze_resume
from app.services.round_reports import round_report
from app.services.task_runner import FastAPIBackgroundTaskRunner, TaskSubmissionService

router = APIRouter()
CandidateStatus = Literal["submitted", "viewed", "downloaded", "replied"]
CandidateVerdict = Literal[
    "supported", "claimed_only", "gap", "unsupported", "supported_only", "needs_material"
]


@router.post("/applications/resume", response_model=ApiResponse[dict], status_code=201)
async def submit_resume(
    payload: ResumeSubmission, background: BackgroundTasks,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    receipt = await ApplicationService(session).create(payload, user)
    if payload.external_ai_consent:
        background.add_task(analyze_resume, UUID(receipt["id"]))
    return success(receipt)


@router.post("/applications/{application_id}/resume-analysis", response_model=ApiResponse[dict],
             status_code=202)
async def retry_resume_analysis(
    application_id: UUID, background: BackgroundTasks,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    await ApplicationService(session).retry_screening(application_id, user)
    background.add_task(analyze_resume, application_id)
    return success({"state": "pending"})


@router.post("/applications", response_model=ApiResponse[dict], status_code=201)
async def create(
    payload: ApplicationCreate,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await ApplicationService(session).create(payload, user))


@router.get("/recruitment", response_model=ApiResponse[dict])
async def recruitment(
    response: Response, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
    scope: Literal["full", "access"] = "full",
    page: int | None = Query(default=None, ge=1, le=1_000_000),
    page_size: int = Query(default=25, ge=1, le=100),
    q: str | None = Query(default=None, max_length=200),
    job_id: UUID | None = Query(default=None),
    application_id: UUID | None = Query(default=None),
    stage: RecruitmentStage | None = None,
    mine: bool = False,
):
    response.headers["Cache-Control"] = "private, no-store"
    return success(await RecruitmentService(session).roster(
        user, access_only=scope == "access", page=page, page_size=page_size,
        q=q, job_id=job_id, application_id=application_id, stage=stage, mine=mine,
    ))


@router.put("/applications/{application_id}/handoff", response_model=ApiResponse[dict])
async def handoff(
    application_id: UUID, payload: HandoffEdit, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await RecruitmentService(session).handoff(application_id, user, payload))


@router.put("/applications/{application_id}/rounds/{number}", response_model=ApiResponse[dict])
async def schedule(
    application_id: UUID, number: int, payload: ScheduleEdit,
    user: User = Depends(get_current_user), session: AsyncSession = Depends(get_session),
):
    result = await RecruitmentService(session).schedule(application_id, number, user, payload)
    return success(result)


@router.put(
    "/applications/{application_id}/rounds/{number}/scores", response_model=ApiResponse[dict]
)
async def score(
    application_id: UUID, number: int, payload: ScoreEdit,
    user: User = Depends(get_current_user), session: AsyncSession = Depends(get_session),
):
    return success(await RecruitmentService(session).score(application_id, number, user, payload))


@router.post(
    "/applications/{application_id}/rounds/{number}/rating-comment",
    response_model=ApiResponse[dict],
)
async def draft_rating_comment(
    application_id: UUID,
    number: int,
    payload: RatingCommentRequest,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(
        await rating_comment(RecruitmentService(session), application_id, number, user, payload)
    )


@router.post(
    "/applications/{application_id}/rounds/{number}/report", response_model=ApiResponse[dict]
)
async def interview_report(
    application_id: UUID,
    number: int,
    payload: RoundReportEdit,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(
        await round_report(RecruitmentService(session), application_id, number, user, payload)
    )


@router.post("/applications/{application_id}/review-decision", response_model=ApiResponse[dict])
async def review_decision(
    application_id: UUID, payload: ReviewDecisionEdit, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await RecruitmentService(session).review_decision(application_id, user, payload))


@router.post("/applications/{application_id}/claim-feedback", response_model=ApiResponse[dict])
async def claim_feedback(
    application_id: UUID, payload: WorkflowEdit, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await RecruitmentService(session).claim_feedback(application_id, user, payload))


@router.post("/applications/{application_id}/result", response_model=ApiResponse[dict])
async def confirm_result(
    application_id: UUID, payload: FinalResultEdit, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await RecruitmentService(session).confirm_result(application_id, user, payload))


@router.post("/applications/{application_id}/archive", response_model=ApiResponse[dict])
async def archive(
    application_id: UUID, payload: WorkflowEdit, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await RecruitmentService(session).archive(application_id, user, payload))


@router.post("/applications/{application_id}/archive/export", response_class=Response,
             responses={200: {"content": {"text/csv": {}}}})
async def export_archive(
    application_id: UUID, payload: WorkflowEdit, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    content = await RecruitmentService(session).export_archive(application_id, user, payload)
    return Response(
        content,
        media_type="text/csv",
        headers={
            "Cache-Control": "private, no-store",
            "Content-Disposition": (
                "attachment; filename*=UTF-8''"
                f"{quote('智能捷聘-面试评分-')}{application_id}.csv"
            ),
        },
    )


@router.get("/applications/mine", response_model=ApiResponse[PaginatedData[dict]])
async def mine(
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100, alias="pageSize"),
    job_id: UUID | None = Query(default=None, alias="jobId"),
    q: str | None = Query(default=None, max_length=200),
    view: Literal["all", "active", "priority", "waiting", "action", "withdrawn"] = "all",
    scope: Literal["product", "all"] = "all",
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await ApplicationService(session).mine(
        user, page, page_size, job_id, q=q, view=view, product=scope == "product",
    ))


@router.get("/jobs/{job_id}/applications", response_model=ApiResponse[PaginatedData[dict]])
async def candidates(
    job_id: UUID,
    page: int = Query(default=1, ge=1),
    page_size: int = Query(default=20, ge=1, le=100, alias="pageSize"),
    q: str | None = Query(default=None, max_length=200),
    status: CandidateStatus | None = None,
    requirement_id: UUID | None = Query(default=None, alias="requirementId"),
    verdict: CandidateVerdict | None = None,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await ApplicationService(session).candidates(
        job_id, user, page, page_size, q=q, status=status,
        requirement_id=requirement_id, verdict=verdict,
    ))


@router.get("/jobs/{job_id}/applications/access", response_model=ApiResponse[dict])
async def candidate_access(
    job_id: UUID, response: Response, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session), application_id: UUID | None = None,
):
    response.headers["Cache-Control"] = "private, no-store"
    return success(await ApplicationService(session).candidate_access(job_id, user, application_id))


@router.get("/jobs/{job_id}/applications/evidence-counts", response_model=ApiResponse[dict])
async def candidate_evidence_counts(
    job_id: UUID,
    response: Response,
    q: str | None = Query(default=None, max_length=200),
    status: CandidateStatus | None = None,
    requirement_id: UUID | None = Query(default=None, alias="requirementId"),
    verdict: CandidateVerdict | None = None,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    response.headers["Cache-Control"] = "private, no-store"
    return success(await ApplicationService(session).candidate_evidence_counts(
        job_id, user, q=q, status=status, requirement_id=requirement_id, verdict=verdict,
    ))


@router.get("/applications/{application_id}", response_model=ApiResponse[dict])
async def detail(
    application_id: UUID,
    response: Response,
    scope: Literal["product", "all"] = "all",
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    response.headers["Cache-Control"] = "private, no-store"
    return success(await ApplicationService(session).detail(
        application_id, user, product=scope == "product",
    ))


@router.post("/applications/{application_id}/view", response_model=ApiResponse[dict])
async def view(
    application_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await ApplicationService(session).open(application_id, user))


@router.post(
    "/applications/{application_id}/verification", response_model=ApiResponse[dict], status_code=202
)
async def create_verification(
    application_id: UUID,
    payload: ApplicationVerificationRequest,
    background_tasks: BackgroundTasks,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    result = await ApplicationVerificationService(session).create(application_id, payload, user)
    if result["status"] == "pending" and not result["reused"]:
        TaskSubmissionService(FastAPIBackgroundTaskRunner()).submit(
            background_tasks, execute_application_verification_task, UUID(result["taskId"])
        )
    return success(result, message="accepted")


@router.get("/applications/{application_id}/verification", response_model=ApiResponse[dict | None])
async def latest_verification(
    application_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await ApplicationVerificationService(session).latest(application_id, user))


@router.get(
    "/applications/{application_id}/verification/{task_id}", response_model=ApiResponse[dict]
)
async def get_verification(
    application_id: UUID,
    task_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await ApplicationVerificationService(session).get(application_id, task_id, user))


@router.post("/applications/{application_id}/reply", response_model=ApiResponse[dict])
async def reply(
    application_id: UUID,
    payload: ApplicationReply,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await ApplicationService(session).reply(application_id, payload, user))


@router.post("/applications/{application_id}/withdraw", response_model=ApiResponse[dict])
async def withdraw(
    application_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return success(await ApplicationService(session).withdraw(application_id, user))


@router.post("/applications/{application_id}/resume-download")
async def download(
    application_id: UUID,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    content, mime, filename = await ApplicationService(session).download(application_id, user)
    return Response(
        content=content,
        media_type=mime,
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(filename, safe='')}",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )
