"""Department queue. Only the assigned reviewer sees the authorized display name."""

from uuid import UUID

from fastapi import APIRouter, Depends, Query
from pydantic import ConfigDict, Field
from sqlalchemy import Text, and_, case, cast, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.api.dependencies import get_current_user
from app.api.v1.workspace import no_store
from app.core.database import get_session
from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseDepartment as Department
from app.models.identity import EnterpriseMembership as Member
from app.models.identity import StudentProfile, User
from app.models.recruitment import Application, ApplicationEvent, Job, JobRequirement
from app.schemas.common import APIModel, ApiResponse, success
from app.services.application_scope import department_jobs, full_report_clause, iso_utc
from app.services.meeting_team import assign_review
from app.services.recruitment_result import FINAL_RESULT_EVENT
from app.services.resume_screening import analysis_state, expire_screening
from app.services.workspace import lock_enterprise, require_workspace
from app.tools.fixture_provenance import fixture_job_ids, retired_demo_job_ids
from app.tools.requirement_versions import compare_requirements

router = APIRouter(prefix="/workspace/reviews", dependencies=[Depends(no_store)])


class Claim(APIModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1, strict=True)


class Transfer(Claim):
    reviewer_id: UUID


def _conflict():
    return AppError("这份投递已被处理，请刷新待办", code=4098, status_code=409)


async def _department(session, user):
    eid, role = await require_workspace(session, user)
    if role != MembershipRole.REVIEWER:
        raise AppError("请使用用人部门身份", code=4033, status_code=403)
    return eid


def _tickets(eid, uid, *columns):
    return (
        select(*columns)
        .select_from(Application)
        .join(Job, Application.job_id == Job.id)
        .join(Department, Department.id == Job.department_id)
        .where(
            Department.enterprise_id == eid,
            Job.enterprise_id == eid,
            department_jobs(uid),
            Job.id.not_in(fixture_job_ids()),
            Job.id.not_in(retired_demo_job_ids()),
            Application.consent_at.is_not(None),
            full_report_clause(),
            Application.status != "withdrawn",
            Application.hr_archived_at.is_(None),
        )
    )


def _ticket(aid, jid, title, name, created, version, assignee, candidate=None, completed=False):
    return {
        "applicationId": str(aid), "jobId": str(jid), "jobTitle": title,
        "departmentName": name, "submittedAt": iso_utc(created), "version": version,
        "state": "mine" if assignee else "available",
        **({"completed": True} if completed else {}),
        **({"candidateName": candidate} if assignee and candidate else {}),
    }


@router.get("", response_model=ApiResponse[list[dict]])
async def reviews(
    job_id: UUID | None = Query(default=None, alias="jobId"),
    user: User = Depends(get_current_user), session: AsyncSession = Depends(get_session),
):
    eid = await _department(session, user)
    # Claiming is the identity boundary. The department-wide queue stays anonymous.
    shared = and_(
        Application.assigned_reviewer_id == user.id,
        Application.report_snapshot.is_not(None),
        cast(Application.report_snapshot, Text).notin_(
            ("", "{}", "null", "[]", '""', "false", "0")
        ),
    )
    name = (
        select(User.display_name)
        .join(StudentProfile, StudentProfile.user_id == User.id)
        .where(StudentProfile.id == Application.student_id)
        .correlate(Application)
        .scalar_subquery()
    )
    candidate = case((shared, name))
    # Both scores may be in while the reviewer still owes a recommendation.
    # A cancelled interview can instead be closed by HR without a recommendation.
    completed = or_(
        Application.review_decision.is_not(None),
        select(ApplicationEvent.id).where(
            ApplicationEvent.application_id == Application.id,
            ApplicationEvent.event_type == FINAL_RESULT_EVENT,
        ).exists(),
    )
    direct = and_(shared, Application.report_snapshot["directResume"].as_boolean().is_(True))
    tickets = _tickets(
        eid, user.id, Application.id, Job.id, Job.title, Department.name, Application.created_at,
        Application.version, Application.assigned_reviewer_id, candidate, completed,
        case((direct, Application.report_snapshot["analysisAt"].as_string())),
        case((direct, Application.report_snapshot["analysisState"].as_string())),
        case((direct, Application.report_snapshot["overallScore"].as_integer())),
        case((direct, Application.report_snapshot["requirementBasis"])),
    )
    if job_id is not None:
        # Only this reviewer's own assignments participate in the detail rail.
        tickets = tickets.where(Job.id == job_id, Application.assigned_reviewer_id == user.id)
    else:
        tickets = tickets.where(or_(
            and_(Application.assigned_reviewer_id.is_(None), ~completed),
            Application.assigned_reviewer_id == user.id,
        ))
    rows = (
        await session.execute(tickets.order_by(Application.created_at.desc(), Application.id))
    ).all()
    stale = [row[0] for row in rows if row[-3] in {"pending", "running"}
             and analysis_state({"analysisAt": row[-4], "analysisState": row[-3]}) == "failed"]
    if stale:
        # Recheck both scope and current task under lock before persisting a timeout.
        for item in await session.scalars(select(Application).where(
            Application.id.in_(stale), Application.assigned_reviewer_id == user.id,
        ).order_by(Application.id).with_for_update()):
            await expire_screening(session, item)
        await session.commit()
        rows = (
            await session.execute(tickets.order_by(Application.created_at.desc(), Application.id))
        ).all()
    ranked_jobs = {row[1] for row in rows if row[-3] == "completed"}
    criteria = {}
    if ranked_jobs:
        for r in await session.scalars(
            select(JobRequirement).where(JobRequirement.job_id.in_(ranked_jobs))
        ):
            criteria.setdefault(r.job_id, []).append({
                "id": str(r.id), "title": r.raw_text, "skill": r.skill_name,
                "weight": r.weight, "isRequired": r.is_required,
            })
    results = []
    for *base, started, state, score, basis in rows:
        ticket = _ticket(*base)
        if state and not ticket.get("completed"):
            ticket["analysisState"] = analysis_state(
                {"analysisAt": started, "analysisState": state}
            )
            if state == "completed" and score is not None:
                if compare_requirements(basis, criteria.get(base[1], []))["status"] == "same":
                    ticket["coverage"] = score
                else:
                    ticket["analysisState"] = "changed"
        results.append(ticket)
    return success(results)


async def _move(session, user, aid, payload):
    eid = await _department(session, user)
    await lock_enterprise(session, eid)
    row = (await session.execute(
        _tickets(eid, user.id, Application, Job, Department.name)
        .where(Application.id == aid).with_for_update(of=Application)
    )).first()
    if not row or not row[0].report_snapshot:
        raise AppError("投递不存在或无权访问", code=4049, status_code=404)
    item, job, department = row
    transfer = isinstance(payload, Transfer)
    previous = user.id if transfer else None
    if transfer and item.assigned_reviewer_id != user.id:
        raise AppError("只能转交自己负责的投递", code=4049, status_code=404)
    if item.version != payload.version or item.assigned_reviewer_id != previous:
        raise _conflict()
    reviewer = payload.reviewer_id if transfer else user.id
    if transfer and (reviewer == user.id or not await session.scalar(
        select(Member.id).join(User, User.id == Member.user_id).where(
            Member.enterprise_id == eid, Member.department_id == job.department_id,
            Member.user_id == reviewer, Member.role == MembershipRole.REVIEWER,
            Member.is_active, User.is_active, User.role == UserRole.ENTERPRISE,
        )
    )):
        raise AppError("请选择本部门的其他在职同事", code=4098, status_code=409)
    changed = await session.execute(update(Application).where(
        Application.id == aid, Application.version == payload.version,
        Application.assigned_reviewer_id == previous, Application.status != "withdrawn",
    ).values(assigned_reviewer_id=reviewer))
    if changed.rowcount != 1:
        raise _conflict()
    await assign_review(session, item, reviewer, user)
    session.add(AuditLog(
        actor_id=user.id, action="review.transfer" if transfer else "review.claim",
        resource_type="application", resource_id=str(aid),
        details={"departmentId": str(job.department_id), "reviewerId": str(reviewer)},
    ))
    result = {"transferred": True} if transfer else _ticket(
        aid, job.id, job.title, department, item.created_at, item.version, reviewer,
    )
    await session.commit()
    return success(result)


@router.post("/{application_id}/claim", response_model=ApiResponse[dict])
async def claim(
    application_id: UUID, payload: Claim, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return await _move(session, user, application_id, payload)


@router.post("/{application_id}/transfer", response_model=ApiResponse[dict])
async def transfer(
    application_id: UUID, payload: Transfer, user: User = Depends(get_current_user),
    session: AsyncSession = Depends(get_session),
):
    return await _move(session, user, application_id, payload)
