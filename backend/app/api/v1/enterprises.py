from typing import Literal
from uuid import UUID

from fastapi import APIRouter, Depends, Response
from pydantic import ConfigDict
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.models.identity import User
from app.schemas.common import APIModel, ApiResponse, success
from app.schemas.enterprises import EnterpriseCreate, EnterpriseView
from app.services.enterprises import EnterpriseService
from app.services.hr_team import HrTeamService

router = APIRouter()


class HrInviteRequest(APIModel):
    model_config = ConfigDict(extra="forbid")
    user_id: UUID


class HrDecisionRequest(APIModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["accept", "decline", "cancel"]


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


@router.post("/{enterprise_id}/hr-invitations", response_model=ApiResponse[dict])
async def invite_hr(
    enterprise_id: UUID, request: HrInviteRequest, team: HrTeamService = Depends(hr_team)
):
    return success(await team.invite(enterprise_id, request.user_id))


@router.post("/hr-invitations/{invitation_id}/decision", response_model=ApiResponse[dict])
async def decide_hr_invitation(
    invitation_id: UUID, request: HrDecisionRequest, team: HrTeamService = Depends(hr_team)
):
    return success(await team.decide(invitation_id, request.decision))


@router.post(
    "/{enterprise_id}/hr-members/{membership_id}/deactivate", response_model=ApiResponse[dict]
)
async def deactivate_hr(
    enterprise_id: UUID, membership_id: UUID, team: HrTeamService = Depends(hr_team)
):
    return success(await team.deactivate(enterprise_id, membership_id))


@router.get("/me", response_model=ApiResponse[list[EnterpriseView]])
async def my_enterprises(
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[list[EnterpriseView]]:
    return success(await EnterpriseService(session).mine(current_user))


@router.post("", response_model=ApiResponse[EnterpriseView], status_code=201)
async def create_enterprise(
    request: EnterpriseCreate,
    current_user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
) -> ApiResponse[EnterpriseView]:
    return success(
        await EnterpriseService(session).create(request, current_user), message="created"
    )
