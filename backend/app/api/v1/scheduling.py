from __future__ import annotations

from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.models.identity import User
from app.schemas.common import ApiResponse, success
from app.schemas.scheduling import RequestAction, RequestForm
from app.services.scheduling import SchedulingService

router = APIRouter()


@router.get("/interview-requests", response_model=ApiResponse[list[dict]])
async def list_interview_requests(
    response: Response,
    application_id: UUID | None = Query(default=None, alias="applicationId"),
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[dict]]:
    response.headers["Cache-Control"] = "private, no-store"
    return success(await SchedulingService(session).list(user, application_id))


@router.get("/interview-requests/stats", response_model=ApiResponse[dict])
async def interview_request_stats(
    response: Response,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[dict]:
    response.headers["Cache-Control"] = "private, no-store"
    return success(await SchedulingService(session).stats(user))


@router.get("/interview-requests/{request_id}", response_model=ApiResponse[dict])
async def get_interview_request(
    request_id: UUID,
    response: Response,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[dict]:
    response.headers["Cache-Control"] = "private, no-store"
    return success(await SchedulingService(session).detail(user, request_id))


@router.post(
    "/applications/{application_id}/interview-requests",
    response_model=ApiResponse[dict],
    status_code=201,
)
async def create_interview_request(
    application_id: UUID,
    payload: RequestForm,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[dict]:
    return success(
        await SchedulingService(session).create(application_id, payload, user)
    )


@router.post(
    "/interview-requests/{request_id}/actions",
    response_model=ApiResponse[dict | None],
)
async def act_on_interview_request(
    request_id: UUID,
    payload: RequestAction,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[dict | None]:
    return success(
        await SchedulingService(session).action(request_id, payload, user)
    )
