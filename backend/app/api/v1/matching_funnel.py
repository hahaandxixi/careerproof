from __future__ import annotations

from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Query, Request, Response
from fastapi.security import HTTPAuthorizationCredentials
from pydantic import ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import bearer, get_current_user
from app.core.database import get_session
from app.core.exceptions import AppError
from app.models.enums import UserRole
from app.models.identity import User
from app.schemas.common import APIModel, ApiResponse, success
from app.services.login_limit import canonical_source
from app.services.matching_funnel import matching_funnel_summary, record_matching_funnel_event

router = APIRouter()

FunnelStep = Literal[
    "start",
    "authenticated",
    "submitted",
    "parsed",
    "upload_failed",
    "parse_failed",
    "matched",
    "empty",
    "match_failed",
    "job_open",
    "report_ready",
    "applied",
]
FunnelKind = Literal["resume", "project"]


class MatchingFunnelEvent(APIModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=False)

    journey_id: UUID = Field(alias="journeyId")
    step: FunnelStep
    kind: FunnelKind | None = None


@router.post("/matching-funnel/events", response_model=ApiResponse[dict])
async def record_event(
    payload: MatchingFunnelEvent,
    request: Request,
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[dict]:
    if payload.step == "start":
        if payload.kind is not None:
            raise AppError("开始时尚未选择材料", code=4221, status_code=422)
        request.app.state.funnel_limit.admit(
            canonical_source(request.client.host if request.client else None)
        )
    if payload.step != "start" or credentials or request.cookies.get("careerproof_access"):
        current_user = await get_current_user(request, credentials, session)
        if current_user.role is not UserRole.STUDENT:
            raise AppError("仅求职者可上报", code=4030, status_code=403)
    await record_matching_funnel_event(
        session, payload.journey_id, payload.step, payload.kind
    )
    return success({}, message="accepted")


@router.get("/matching-funnel/summary", response_model=ApiResponse[dict])
async def summary(
    response: Response,
    days: int = Query(default=7, ge=1, le=30),
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[dict]:
    if current_user.role is not UserRole.ADMIN:
        raise AppError("仅管理员可查看", code=4030, status_code=403)
    response.headers["Cache-Control"] = "private, no-store"
    return success(await matching_funnel_summary(session, days))
