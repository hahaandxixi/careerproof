from fastapi import APIRouter, Depends, Response
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.database import get_session
from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import UserRole
from app.services.workspace import require_workspace

from app.api.dependencies import get_current_user
from app.models.identity import User
from app.schemas.auth import UserView
from app.schemas.common import ApiResponse, success

router = APIRouter()


@router.get("/me", response_model=ApiResponse[UserView])
async def me(current_user: User = Depends(get_current_user)) -> ApiResponse[UserView]:
    return success(UserView.model_validate(current_user))


async def _guide_state(session, user):
    if user.role == UserRole.STUDENT:
        scope = "student"
    else:
        enterprise, role = await require_workspace(session, user)
        scope = f"{enterprise}:{role.value}"
    completed = await session.scalar(select(AuditLog.id).where(
        AuditLog.actor_id == user.id, AuditLog.action == "guide.completed",
        AuditLog.resource_type == "role_guide", AuditLog.resource_id == scope,
    ).limit(1))
    return scope, completed is not None


@router.get("/me/guide", response_model=ApiResponse[bool])
async def guide_state(
    response: Response, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    response.headers["Cache-Control"] = "private, no-store"
    return success((await _guide_state(session, user))[1])


@router.put("/me/guide", response_model=ApiResponse[bool])
async def complete_guide(
    scope: str, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    identity, completed = await _guide_state(session, user)
    if scope != f"{user.id}:{identity}":
        raise AppError("当前身份已改变", status_code=409, code=4098)
    if not completed:
        session.add(AuditLog(actor_id=user.id, action="guide.completed",
                             resource_type="role_guide", resource_id=identity))
        await session.commit()
    return success(True)
