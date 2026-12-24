from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from pydantic import ConfigDict, Field
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.models.identity import User
from app.schemas.common import APIModel, ApiResponse, success
from app.schemas.enterprises import EnterpriseEnrollment, JoinPreview
from app.services.join_codes import JoinCodeService

router = APIRouter()


class JoinCodeCreateRequest(APIModel):
    model_config = ConfigDict(extra="forbid")
    role: Literal["hr", "reviewer"]
    department_name: str | None = Field(default=None, max_length=60)
    max_uses: int = Field(default=1, ge=1, le=1, strict=True)
    valid_hours: int = Field(default=24, ge=1, le=168, strict=True)


class JoinCodeView(APIModel):
    id: UUID
    role: Literal["hr", "reviewer"]
    department_id: UUID | None = None
    department_name: str | None = None
    used_count: int
    max_uses: int
    expires_at: str
    revoked_at: str | None = None
    status: Literal["active", "expired", "revoked", "full", "paused"]


class JoinCodeIssued(JoinCodeView):
    code: str = Field(repr=False)


class JoinRequest(APIModel):
    model_config = ConfigDict(extra="forbid")
    code: str = Field(min_length=1, max_length=64, repr=False)


def _service(
    response: Response,
    session: AsyncSession = Depends(get_session),
) -> JoinCodeService:
    response.headers["Cache-Control"] = "private, no-store"
    return JoinCodeService(session)


@router.get("/join-codes", response_model=ApiResponse[list[JoinCodeView]])
async def list_join_codes(
    current_user: User = Depends(get_current_user),
    service: JoinCodeService = Depends(_service),
) -> ApiResponse[list[JoinCodeView]]:
    return success(await service.list_codes(current_user))


@router.post("/join-codes", response_model=ApiResponse[JoinCodeIssued])
async def issue_join_code(
    request: JoinCodeCreateRequest,
    current_user: User = Depends(get_current_user),
    service: JoinCodeService = Depends(_service),
) -> ApiResponse[JoinCodeIssued]:
    return success(
        await service.issue(
            current_user,
            role=request.role,
            department_name=request.department_name,
            valid_hours=request.valid_hours,
        )
    )


@router.post("/join-codes/{code_id}/revoke", response_model=ApiResponse[JoinCodeView])
async def revoke_join_code(
    code_id: UUID,
    current_user: User = Depends(get_current_user),
    service: JoinCodeService = Depends(_service),
) -> ApiResponse[JoinCodeView]:
    return success(await service.revoke(code_id, current_user))


@router.post("/join/preview", response_model=ApiResponse[JoinPreview])
async def preview_join(
    request: JoinRequest,
    current_user: User = Depends(get_current_user),
    service: JoinCodeService = Depends(_service),
) -> ApiResponse[JoinPreview]:
    return success(await service.preview(request.code, current_user))


@router.post("/join", response_model=ApiResponse[EnterpriseEnrollment])
async def join_team(
    request: JoinRequest,
    current_user: User = Depends(get_current_user),
    service: JoinCodeService = Depends(_service),
) -> ApiResponse[EnterpriseEnrollment]:
    return success(await service.join(request.code, current_user))
