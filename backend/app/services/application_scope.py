"""Shared application access for queries, task rechecks, and downloads."""

from datetime import UTC, timedelta

from sqlalchemy import and_, func, or_, select, update

from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseMembership
from app.models.recruitment import Application, HiringRound, Job
from app.services.workspace import current_workspace

# Only the form that explicitly names HR may grant access before handoff.
TEAM_CONSENT = "application-team-v3"


def memberships(user_id, role):
    active = current_workspace(user_id)
    stmt = select(EnterpriseMembership.enterprise_id).where(
        EnterpriseMembership.user_id == user_id,
        EnterpriseMembership.role == role,
        EnterpriseMembership.is_active.is_(True),
    )
    if active:
        stmt = stmt.where(EnterpriseMembership.enterprise_id == active[0], role == active[1])
    return stmt


def department_jobs(user_id):
    """Department membership grants access to job metadata, never its full roster."""
    return and_(
        Job.enterprise_id.in_(memberships(user_id, MembershipRole.REVIEWER)),
        Job.department_id.in_(
            select(EnterpriseMembership.department_id)
            .where(
                EnterpriseMembership.user_id == user_id,
                EnterpriseMembership.enterprise_id == Job.enterprise_id,
                EnterpriseMembership.role == MembershipRole.REVIEWER,
                EnterpriseMembership.is_active.is_(True),
            )
            .correlate(Job)
        ),
    )


def sole_hr(enterprise_id):
    """Historic companies may need an owner to resolve several active HR seats."""
    return (
        select(EnterpriseMembership.enterprise_id)
        .where(
            EnterpriseMembership.enterprise_id == enterprise_id,
            EnterpriseMembership.role == MembershipRole.HR,
            EnterpriseMembership.is_active.is_(True),
        )
        .group_by(EnterpriseMembership.enterprise_id)
        .having(func.count() == 1)
        .correlate(Job)
        .exists()
    )


def team_hr_allowed(enterprise_id):
    return or_(Application.consent_version.is_distinct_from(TEAM_CONSENT), sole_hr(enterprise_id))


def granted_to_hr(enterprise_id, user_id):
    return and_(
        team_hr_allowed(enterprise_id),
        or_(
            Application.consent_version == TEAM_CONSENT,
            and_(
                Application.hr_enterprise_id == enterprise_id,
                or_(Application.assigned_hr_id.is_(None), Application.assigned_hr_id == user_id),
            ),
        ),
    )


def visible_applications(user_id):
    """Correlate with the job too, even when the caller only selects applications."""
    review_jobs = select(Job.id).where(department_jobs(user_id)).correlate(None)
    hr_jobs = (
        select(Job.id)
        .where(
            Job.enterprise_id.in_(memberships(user_id, MembershipRole.HR)),
            granted_to_hr(Job.enterprise_id, user_id),
        )
        .correlate(Application)
    )
    return or_(
        and_(Application.job_id.in_(review_jobs), Application.assigned_reviewer_id == user_id),
        Application.job_id.in_(hr_jobs),
    )


async def member_role(session, job, user, *, expected_role=None):
    if (
        not job
        or not job.enterprise_id
        or not user
        or user.role != UserRole.ENTERPRISE
        or not user.is_active
    ):
        return None
    active = current_workspace(user.id)
    if active and active[0] != job.enterprise_id:
        return None
    if expected_role is not None and active and active[1] != expected_role:
        return None
    stmt = select(EnterpriseMembership.role).where(
        EnterpriseMembership.user_id == user.id,
        EnterpriseMembership.enterprise_id == job.enterprise_id,
        EnterpriseMembership.is_active.is_(True),
        EnterpriseMembership.role.in_([MembershipRole.HR, MembershipRole.REVIEWER]),
    )
    if expected_role is not None:
        stmt = stmt.where(EnterpriseMembership.role == expected_role)
    elif active:
        stmt = stmt.where(EnterpriseMembership.role == active[1])
    stmt = stmt.where(
        or_(
            EnterpriseMembership.role == MembershipRole.HR,
            and_(
                job.department_id is not None,
                EnterpriseMembership.department_id == job.department_id,
            ),
        )
    )
    roles = list(await session.scalars(stmt))
    if len(roles) != 1:
        return None
    return roles[0]


async def access_role(session, item, job, user, *, expected_role=None):
    if not item or not item.consent_at or not item.report_snapshot or item.status == "withdrawn":
        return None
    if not job or item.job_id != job.id:
        return None
    role = await member_role(session, job, user, expected_role=expected_role)
    if role == MembershipRole.REVIEWER:
        return role if item.assigned_reviewer_id == user.id else None
    if role == MembershipRole.HR:
        if item.consent_version == TEAM_CONSENT:
            return role if await session.scalar(select(sole_hr(job.enterprise_id))) else None
        if item.hr_enterprise_id == job.enterprise_id and item.assigned_hr_id in (None, user.id):
            return role
    return None


async def revoke_handoff(session, item):
    # Preserve completed assessments. Never make an unfinished draft live again
    # just because the same application is handed back to HR.
    item.hr_enterprise_id = None
    item.assigned_hr_id = None
    await session.execute(
        update(HiringRound)
        .where(
            HiringRound.application_id == item.id,
            HiringRound.status.in_(("pending", "draft")),
        )
        .values(status="cancelled", scores=None, assessed_by=None, assessments=None)
    )


def iso_utc(when):
    return (when if when.tzinfo else when.replace(tzinfo=UTC)).astimezone(UTC).isoformat()


async def appointment_map(session, ids):
    result = {}
    if not ids:
        return result
    # Public projection never loads scores, assessor identities or draft data.
    rows = await session.execute(
        select(
            HiringRound.application_id,
            HiringRound.round_number,
            HiringRound.starts_at,
            HiringRound.location,
            HiringRound.status,
            HiringRound.duration_min,
        )
        .join(Application, Application.id == HiringRound.application_id)
        .join(Job, Job.id == Application.job_id)
        .where(HiringRound.application_id.in_(ids), HiringRound.enterprise_id == Job.enterprise_id)
        .order_by(HiringRound.round_number)
    )
    for aid, number, starts_at, location, status, duration in rows:
        result.setdefault(aid, []).append(
            {
                "roundNumber": number,
                "startsAt": "" if status == "cancelled" else iso_utc(starts_at),
                "endsAt": (
                    ""
                    if status == "cancelled"
                    else iso_utc(starts_at + timedelta(minutes=duration))
                ),
                "location": "" if status == "cancelled" else location,
                "status": "pending" if status == "draft" else status,
            }
        )
    return result
