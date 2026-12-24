"""Shared application access for queries, task rechecks, and downloads."""

from datetime import UTC, timedelta

from sqlalchemy import Text, and_, cast, or_, select, update

from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseMembership
from app.models.recruitment import Application, HiringRound, Job
from app.models.scheduling import SchedulingRequest
from app.services.workspace import current_workspace
from app.tools.fixture_provenance import fixture_job_ids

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


def full_report_clause():
    """Exclude obsolete imported receipts before counting or listing candidates."""
    return Application.report_snapshot["partialShare"].as_boolean().is_not(True)


def after_screening(enterprise_id=Job.enterprise_id):
    # Missing status is not a pass. Older receipts need an actual handoff or meeting.
    status = Application.report_snapshot["screening"].as_string()
    return or_(
        status == "passed",
        and_(status.is_(None), or_(
            Application.hr_enterprise_id == enterprise_id,
            Application.review_decision.is_not(None),
            select(SchedulingRequest.id).where(
                SchedulingRequest.application_id == Application.id,
                SchedulingRequest.enterprise_id == enterprise_id,
            ).correlate(Application, Job).exists(),
        )),
    )


def hr_roster_scope(user_id):
    """Apply the same progress rules to the roster and counts within HR-managed jobs."""
    return and_(
        Job.id.not_in(fixture_job_ids()),
        Application.status != "withdrawn",
        Application.consent_at.is_not(None),
        full_report_clause(),
        after_screening(),
        Application.report_snapshot.is_not(None),
        # Imported empty snapshots may be stored as JSON null or an empty object.
        cast(Application.report_snapshot, Text).notin_(
            ("", "{}", "null", "[]", '""', "false", "0")
        ),
        or_(
            Application.consent_version == TEAM_CONSENT,
            and_(
                Application.hr_enterprise_id == Job.enterprise_id,
                or_(Application.assigned_hr_id.is_(None), Application.assigned_hr_id == user_id),
            ),
        ),
    )


def granted_to_hr(enterprise_id, user_id):
    """Team progress never implies permission to read a candidate or a score.

    Older handoffs have no claim step. They remain readable before the first
    appointment, which records the responsible HR under the application lock.
    """
    legacy_before_interview = and_(
        Application.consent_version.is_distinct_from(TEAM_CONSENT),
        Application.assigned_hr_id.is_(None),
        Application.hr_archived_at.is_(None),
        ~select(HiringRound.id).where(
            HiringRound.application_id == Application.id,
            HiringRound.enterprise_id == enterprise_id,
            HiringRound.status != "cancelled",
        ).correlate(Application, Job).exists(),
    )
    return and_(
        Application.hr_enterprise_id == enterprise_id,
        after_screening(enterprise_id),
        or_(Application.assigned_hr_id == user_id, legacy_before_interview),
    )


def masked_candidate(name):
    value = (name or "").strip()
    return value[:1] + "**" if len(value) > 1 else "候选人"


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
    return and_(
        full_report_clause(),
        or_(
            and_(Application.job_id.in_(review_jobs), Application.assigned_reviewer_id == user_id),
            Application.job_id.in_(hr_jobs),
        ),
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


def full_report(item):
    # Imported receipts must never grant more access than the original consent.
    return bool(item.report_snapshot) and not item.report_snapshot.get("partialShare")


async def access_role(session, item, job, user, *, expected_role=None):
    if not item or not item.consent_at or not full_report(item) or item.status == "withdrawn":
        return None
    if not job or item.job_id != job.id:
        return None
    role = await member_role(session, job, user, expected_role=expected_role)
    if role == MembershipRole.REVIEWER:
        return role if item.assigned_reviewer_id == user.id else None
    if role == MembershipRole.HR:
        allowed = await session.scalar(
            select(Application.id).where(
                Application.id == item.id, granted_to_hr(job.enterprise_id, user.id)
            )
        )
        return role if allowed else None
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
