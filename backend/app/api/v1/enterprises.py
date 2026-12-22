from uuid import UUID

from fastapi import APIRouter, Depends, Query, Response
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.models.identity import User
from app.schemas.common import ApiResponse, success
from app.schemas.enterprises import (
    EnterpriseCreate,
    EnterpriseEnrollment,
    EnterpriseResolveRequest,
    EnterpriseStaffMember,
    EnterpriseView,
)
from app.services.enterprises import EnterpriseService
from app.services.hr_team import HrTeamService

router = APIRouter()


def hr_team(
    response: Response,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> HrTeamService:
    response.headers["Cache-Control"] = "private, no-store"
    return HrTeamService(session, user)


@router.get("/hr-team", response_model=ApiResponse[dict])
async def read_team(team: HrTeamService = Depends(hr_team)):
    return success(await team.read())


@router.post(
    "/{enterprise_id}/hr-members/{membership_id}/deactivate", response_model=ApiResponse[dict]
)
async def deactivate_hr(
    enterprise_id: UUID, membership_id: UUID,
    confirm_last_member: bool = Query(False, alias="confirmLastMember"),
    team: HrTeamService = Depends(hr_team),
):
    return success(await team.deactivate(
        enterprise_id, membership_id, confirm_last_member=confirm_last_member,
    ))


@router.post("/resolve", response_model=ApiResponse[list[EnterpriseView]])
async def resolve_enterprise(
    request: EnterpriseResolveRequest,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[EnterpriseView]]:
    return success(await EnterpriseService(session).resolve(request.code, current_user))


@router.get("/{enterprise_id}/staff", response_model=ApiResponse[list[EnterpriseStaffMember]])
async def enterprise_staff(
    enterprise_id: UUID,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[EnterpriseStaffMember]]:
    return success(await EnterpriseService(session).staff(enterprise_id, current_user))


@router.get("/me", response_model=ApiResponse[list[EnterpriseView]])
async def my_enterprises(
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[EnterpriseView]]:
    return success(await EnterpriseService(session).mine(current_user))


@router.post("", response_model=ApiResponse[EnterpriseEnrollment], status_code=201)
async def create_enterprise(
    request: EnterpriseCreate,
    response: Response,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[EnterpriseEnrollment]:
    response.headers["Cache-Control"] = "private, no-store"
    return success(
        await EnterpriseService(session).create(request, current_user), message="created"
    )
