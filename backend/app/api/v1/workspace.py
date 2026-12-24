"""Staffing a job never grants blanket access to its applicants."""

from uuid import UUID

from fastapi import APIRouter, Depends, Response
from pydantic import ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.core.database import get_session
from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseDepartment as Department
from app.models.identity import EnterpriseMembership as Member
from app.models.identity import User
from app.models.recruitment import Application, Job
from app.schemas.common import APIModel, ApiResponse, success
from app.services.application_scope import department_jobs
from app.services.meeting_team import release_reviews
from app.services.staffing import job_staffing, require_hr, staffing_status
from app.services.workspace import lock_enterprise, require_workspace
from app.tools.fixture_provenance import fixture_job_ids, retired_demo_job_ids


def no_store(response: Response):
    response.headers["Cache-Control"] = "private, no-store"


router = APIRouter(dependencies=[Depends(no_store)])


class AssignmentEdit(APIModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1, strict=True)
    department_id: UUID | None
    hr_id: UUID | None


def _summary(job, department, staffing, *, for_assignment=True):
    return {
        "jobId": str(job.id),
        "enterpriseId": str(job.enterprise_id),
        "title": job.title,
        **({"city": job.city, "employmentType": job.employment_type} if for_assignment else {}),
        "status": job.status,
        "staffingStatus": staffing,
        "departmentId": str(job.department_id) if job.department_id else None,
        "departmentName": department,
        "hrId": str(job.hr_id) if job.hr_id else None,
        "version": job.version,
    }


def _eligible(eid):
    return (
        Job.enterprise_id == eid,
        Job.id.not_in(fixture_job_ids()),
        Job.id.not_in(retired_demo_job_ids()),
    )


async def _manager(session, user):
    eid, role = await require_workspace(session, user)
    if role not in (MembershipRole.OWNER, MembershipRole.HR):
        raise AppError("请由企业管理员或 HR 分配岗位", status_code=403, code=4033)
    return eid, role


@router.get("/enterprises/departments", response_model=ApiResponse[list[dict]])
async def departments(
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    eid, _ = await _manager(session, user)
    rows = await session.execute(
        select(Department.id, Department.name)
        .where(Department.enterprise_id == eid)
        .order_by(Department.name, Department.id)
    )
    return success([{"id": str(did), "name": name} for did, name in rows])


@router.get("/workspace/jobs", response_model=ApiResponse[list[dict]])
async def jobs(
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    eid, role = await require_workspace(session, user)
    statement = (
        select(Job, Department.name, staffing_status())
        .outerjoin(
            Department, (Department.id == Job.department_id) & (Department.enterprise_id == eid)
        )
        .where(*_eligible(eid))
    )
    if role == MembershipRole.REVIEWER:
        statement = statement.where(department_jobs(user.id))
    rows = await session.execute(statement.order_by(Job.created_at.desc(), Job.id))
    for_assignment = role in (MembershipRole.OWNER, MembershipRole.HR)
    return success([_summary(*row, for_assignment=for_assignment) for row in rows])


@router.put("/workspace/jobs/{job_id}", response_model=ApiResponse[dict])
async def assign(
    job_id: UUID,
    payload: AssignmentEdit,
    user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    eid, role = await _manager(session, user)
    await lock_enterprise(session, eid)
    if await _manager(session, user) != (eid, role):
        raise AppError("当前企业身份已改变", status_code=403, code=4033)
    job = await session.scalar(
        select(Job).where(*_eligible(eid), Job.id == job_id).with_for_update()
    )
    if not job:
        raise AppError("岗位不存在或不属于当前企业", status_code=404, code=4040)
    if payload.version != job.version:
        raise AppError("岗位分工已更新，请刷新确认", status_code=409, code=4098)
    department = None
    if payload.department_id:
        await require_hr(session, eid)
        department = await session.scalar(
            select(Department.name).where(
                Department.enterprise_id == eid,
                Department.id == payload.department_id,
            )
        )
        if not department:
            raise AppError("请选择本企业的部门", status_code=409, code=4098)
    if payload.hr_id and not await session.scalar(
        select(Member.id)
        .join(User, User.id == Member.user_id)
        .where(
            Member.enterprise_id == eid,
            Member.user_id == payload.hr_id,
            Member.role == MembershipRole.HR,
            Member.is_active.is_(True),
            User.role == UserRole.ENTERPRISE,
            User.is_active.is_(True),
        )
    ):
        raise AppError("请重新选择本企业的 HR", status_code=409, code=4098)
    if (job.department_id, job.hr_id) != (payload.department_id, payload.hr_id):
        if job.department_id != payload.department_id:
            await release_reviews(
                session, Application.job_id == job.id, user, department_changed=True
            )
        job.department_id, job.hr_id = payload.department_id, payload.hr_id
        job.version += 1
        session.add(
            AuditLog(
                actor_id=user.id,
                action="workspace.assign",
                resource_type="job",
                resource_id=str(job.id),
                details={
                    "department": str(payload.department_id or ""),
                    "hr": str(payload.hr_id or ""),
                },
            )
        )
    await session.flush()
    result = _summary(job, department, await job_staffing(session, job.id))
    await session.commit()
    return success(result)
