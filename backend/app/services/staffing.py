"""Recruiting availability follows the current team, independently of publication."""

from sqlalchemy import case, select

from app.core.exceptions import AppError
from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseDepartment as Department
from app.models.identity import EnterpriseMembership as Member
from app.models.identity import User
from app.models.recruitment import Job


def active_members(enterprise_id, role, department_id=None):
    stmt = (
        select(Member.id)
        .join(User, User.id == Member.user_id)
        .where(
            Member.enterprise_id == enterprise_id,
            Member.role == role,
            Member.is_active.is_(True),
            User.role == UserRole.ENTERPRISE,
            User.is_active.is_(True),
        )
    )
    if role == MembershipRole.REVIEWER:
        stmt = stmt.join(Department, Department.id == Member.department_id).where(
            Department.enterprise_id == Member.enterprise_id,
            Member.department_id == department_id,
        )
    return stmt


async def has_hr(session, enterprise_id):
    return bool(await session.scalar(active_members(enterprise_id, MembershipRole.HR).limit(1)))


async def require_hr(session, enterprise_id):
    if not await has_hr(session, enterprise_id):
        raise AppError(
            "请先由管理员邀请 HR，等 HR 加入后再启用用人部门。", code=4098, status_code=409,
        )


def staffing_status():
    """Correlate to the selected job, including when listing a full page of applications."""
    hr = active_members(Job.enterprise_id, MembershipRole.HR)
    reviewers = active_members(Job.enterprise_id, MembershipRole.REVIEWER, Job.department_id)
    return case(
        (Job.department_id.is_(None), "pending_assignment"),
        (~hr.correlate(Job).exists(), "missing_hr"),
        (~reviewers.correlate(Job).exists(), "missing_reviewer"),
        else_="ready",
    )


async def job_staffing(session, job_id):
    return await session.scalar(select(staffing_status()).select_from(Job).where(Job.id == job_id))
