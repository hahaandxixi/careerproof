"""Hand a reviewed case to one HR without creating a fictitious appointment."""

from datetime import UTC, datetime

from sqlalchemy import select, update

from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import MembershipRole
from app.models.identity import User
from app.models.recruitment import Application, Job
from app.models.scheduling import SchedulingRequest
from app.services.application_scope import TEAM_CONSENT, hr_roster_scope
from app.services.meeting_read import active_hr_ids, latest_claimable_round
from app.services.recruitment_stage import recruitment_stage
from app.services.workspace import lock_enterprise, require_workspace


async def opened_by_reviewer(session, item):
    return bool(await session.scalar(
        select(AuditLog.id).where(
            AuditLog.action == "review.open",
            AuditLog.actor_id == item.assigned_reviewer_id,
            AuditLog.resource_type == "application",
            AuditLog.resource_id == str(item.id),
        ).limit(1)
    ))


async def assign_feedback(session, item, job):
    """Keep the current owner. Otherwise prefer the job contact, then a sole HR."""
    members = await active_hr_ids(session, job.enterprise_id)
    if not members:
        raise AppError("请管理员先邀请 HR 加入，再转交结果。", code=4098, status_code=409)
    if item.assigned_hr_id not in members:
        item.assigned_hr_id = job.hr_id if job.hr_id in members else (
            members[0] if len(members) == 1 else None
        )
    item.hr_enterprise_id = job.enterprise_id if item.assigned_hr_id else None
    return [item.assigned_hr_id] if item.assigned_hr_id else members


async def claim_feedback(session, application_id, actor, version):
    enterprise_id, role = await require_workspace(session, actor)
    if role != MembershipRole.HR:
        raise AppError("仅本企业 HR 可认领反馈。", code=4033, status_code=403)
    await lock_enterprise(session, enterprise_id)
    row = (await session.execute(
        select(Application, Job)
        .join(Job, Job.id == Application.job_id)
        .where(
            Application.id == application_id, Job.enterprise_id == enterprise_id,
            Application.consent_version == TEAM_CONSENT, hr_roster_scope(actor.id),
            recruitment_stage(datetime.now(UTC)) == "feedback",
        )
        .with_for_update(of=Application)
        .execution_options(populate_existing=True)
    )).one_or_none()
    if not row or actor.id not in await active_hr_ids(session, enterprise_id):
        raise AppError("未找到可认领的反馈，请刷新列表。", code=4049, status_code=404)
    item, job = row
    if item.assigned_hr_id:
        name = await session.scalar(select(User.display_name).where(User.id == item.assigned_hr_id))
        owner = "你" if item.assigned_hr_id == actor.id else f"同事{name or ''}"
        raise AppError(f"该候选人已由{owner}认领，请刷新。", code=4098, status_code=409)
    claimed = await session.execute(
        update(Application)
        .where(
            Application.id == item.id, Application.version == version,
            Application.assigned_hr_id.is_(None), Application.hr_archived_at.is_(None),
            Application.status != "withdrawn",
        )
        .values(assigned_hr_id=actor.id, hr_enterprise_id=enterprise_id)
        .execution_options(synchronize_session="fetch")
    )
    if claimed.rowcount != 1:
        raise AppError("投递已更新，请刷新后核对负责人。", code=4098, status_code=409)
    # When a predecessor was deactivated, the last completed meeting may also
    # be waiting for a claim. Never change its original assessment authors.
    await session.execute(
        update(SchedulingRequest)
        .where(
            SchedulingRequest.application_id == item.id,
            SchedulingRequest.enterprise_id == enterprise_id,
            SchedulingRequest.assignee_hr_id.is_(None),
            SchedulingRequest.status == "completed", latest_claimable_round(),
        )
        .values(assignee_hr_id=actor.id, claimed_at=datetime.now(UTC))
    )
    return item, job
