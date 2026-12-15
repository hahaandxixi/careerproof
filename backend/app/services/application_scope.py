"""Shared application access for queries, task rechecks, and downloads."""

from datetime import UTC, timedelta

from sqlalchemy import and_, or_, select, update

from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseMembership
from app.models.recruitment import Application, HiringRound, Job


def memberships(user_id, role):
    return select(EnterpriseMembership.enterprise_id).where(
        EnterpriseMembership.user_id == user_id,
        EnterpriseMembership.role == role,
        EnterpriseMembership.is_active.is_(True),
    )


def granted_to_hr(enterprise_id):
    return and_(
        Application.hr_enterprise_id.is_not(None), Application.hr_enterprise_id == enterprise_id
    )


def visible_applications(user_id):
    """Correlate with the job too, even when the caller only selects applications."""
    owner_jobs = (
        select(Job.id)
        .where(Job.enterprise_id.in_(memberships(user_id, MembershipRole.OWNER)))
        .correlate(None)
    )
    hr_jobs = (
        select(Job.id)
        .where(
            Job.enterprise_id.in_(memberships(user_id, MembershipRole.HR)),
            Job.enterprise_id == Application.hr_enterprise_id,
        )
        .correlate(Application)
    )
    return or_(Application.job_id.in_(owner_jobs), Application.job_id.in_(hr_jobs))


async def member_role(session, job, user):
    if (
        not job
        or not job.enterprise_id
        or not user
        or user.role != UserRole.ENTERPRISE
        or not user.is_active
    ):
        return None
    return await session.scalar(
        select(EnterpriseMembership.role).where(
            EnterpriseMembership.user_id == user.id,
            EnterpriseMembership.enterprise_id == job.enterprise_id,
            EnterpriseMembership.is_active.is_(True),
        )
    )


async def access_role(session, item, job, user):
    if not item or not item.consent_at or not item.report_snapshot or item.status == "withdrawn":
        return None
    role = await member_role(session, job, user)
    if role == MembershipRole.OWNER:
        return role
    if role == MembershipRole.HR and item.hr_enterprise_id == job.enterprise_id:
        return role
    return None


async def revoke_handoff(session, item):
    # Preserve completed assessments. Never make an unfinished draft live again
    # just because the same application is handed back to HR.
    item.hr_enterprise_id = None
    await session.execute(
        update(HiringRound)
        .where(
            HiringRound.application_id == item.id,
            HiringRound.status.in_(("pending", "draft")),
        )
        .values(status="cancelled", scores=None, assessed_by=None)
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
        )
        .join(Application, Application.id == HiringRound.application_id)
        .join(Job, Job.id == Application.job_id)
        .where(HiringRound.application_id.in_(ids), HiringRound.enterprise_id == Job.enterprise_id)
        .order_by(HiringRound.round_number)
    )
    for aid, number, starts_at, location, status in rows:
        result.setdefault(aid, []).append(
            {
                "roundNumber": number,
                "startsAt": "" if status == "cancelled" else iso_utc(starts_at),
                "endsAt": "" if status == "cancelled" else iso_utc(starts_at + timedelta(hours=1)),
                "location": "" if status == "cancelled" else location,
                "status": "pending" if status == "draft" else status,
            }
        )
    return result
