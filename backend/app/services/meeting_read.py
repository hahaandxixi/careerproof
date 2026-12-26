"""Read projections for interview requests. Keep private notes out of candidate payloads."""

from datetime import UTC, datetime, timedelta
from statistics import median

from sqlalchemy import Text, and_, cast, or_, select
from sqlalchemy.orm import aliased

from app.core.exceptions import AppError
from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseDepartment, StudentProfile, User
from app.models.identity import EnterpriseMembership as Member
from app.models.recruitment import Application, ApplicationEvent, HiringRound, Job
from app.models.scheduling import SchedulingRequest as Meeting
from app.models.scheduling import SchedulingRequestEvent as Event
from app.services.application_scope import (
    TEAM_CONSENT,
    department_jobs,
    full_report_clause,
    iso_utc,
    masked_candidate,
)
from app.services.interview_assessments import rating_view
from app.services.recruitment_result import FINAL_RESULT_EVENT
from app.services.workspace import require_workspace
from app.tools.fixture_provenance import fixture_job_ids

OPEN = ("queued", "claimed", "needs_update", "invited", "confirmed", "reschedule")
PUBLIC = ("invited", "confirmed", "reschedule", "completed", "cancelled")


async def active_hr_ids(session, enterprise_id):
    return list(
        await session.scalars(
            select(Member.user_id)
            .join(User)
            .where(
                Member.enterprise_id == enterprise_id,
                Member.role == MembershipRole.HR,
                Member.is_active.is_(True),
                User.is_active.is_(True),
                User.role == UserRole.ENTERPRISE,
            )
            .order_by(Member.user_id)
        )
    )


def focus_labels(item, ids: list[str]) -> list[str]:
    labels = {
        str(row["requirementId"]): row.get("requirementTitle") or row.get("skill") or "岗位要求"
        for row in (item.report_snapshot.get("items") or [])
        if isinstance(row, dict) and row.get("requirementId")
    }
    if len(ids) != len(set(ids)) or any(point not in labels for point in ids):
        raise AppError("请从本次授权的材料中选择面试重点", status_code=422, code=4224)
    return [labels[point] for point in ids]


def _utc(value):
    return value if value.tzinfo else value.replace(tzinfo=UTC)


def _overdue(meeting, now):
    return meeting.status in ("queued", "claimed", "needs_update", "reschedule") and now - _utc(
        meeting.updated_at
    ) >= timedelta(hours=24)


def latest_claimable_round():
    # Deactivation can release several rounds. Only the latest active or
    # completed request may transfer the application and its history.
    other = aliased(Meeting)
    return ~select(other.id).where(
        other.application_id == Meeting.application_id,
        other.enterprise_id == Meeting.enterprise_id,
        other.status.in_((*OPEN, "completed")),
        other.round_number > Meeting.round_number,
    ).correlate(Meeting).exists()


async def _scope(session, user):
    common = [
        Meeting.enterprise_id == Job.enterprise_id,
        Meeting.status != "revoked",
        Application.status != "withdrawn",
        Application.consent_at.is_not(None),
        full_report_clause(),
        Application.report_snapshot.is_not(None),
        cast(Application.report_snapshot, Text).notin_(("", "{}", "null", "[]", "false", '""')),
        Job.id.not_in(fixture_job_ids()),
    ]
    if user.role == UserRole.STUDENT:
        return [
            *common,
            StudentProfile.user_id == user.id,
            Meeting.invited_at.is_not(None),
            Meeting.status.in_(PUBLIC),
        ]
    eid, role = await require_workspace(session, user)
    if role == MembershipRole.HR:
        access = or_(
            and_(
                Meeting.assignee_hr_id.is_(None), Application.assigned_hr_id.is_(None),
                Meeting.status.in_((*OPEN, "completed")), latest_claimable_round(),
            ),
            and_(
                Meeting.assignee_hr_id == user.id,
                Application.assigned_hr_id == user.id,
                Application.hr_enterprise_id == eid,
            ),
        )
    elif role == MembershipRole.REVIEWER:
        access = and_(department_jobs(user.id), Application.assigned_reviewer_id == user.id)
    else:
        raise AppError("当前身份不能查看约面记录", status_code=403, code=4033)
    return [*common, Job.enterprise_id == eid, access]


def _base(*columns):
    return (
        select(*columns)
        .select_from(Meeting)
        .join(Application, Application.id == Meeting.application_id)
        .join(Job, Job.id == Application.job_id)
        .join(StudentProfile, StudentProfile.id == Application.student_id)
    )


async def list_requests(session, user, application_id=None, *, request_id=None):
    filters = await _scope(session, user)
    if application_id:
        filters.append(Application.id == application_id)
    if request_id:
        filters.append(Meeting.id == request_id)
    student = user.role == UserRole.STUDENT
    is_hr = not student and (await require_workspace(session, user))[1] == MembershipRole.HR
    manager, interviewer = aliased(User), aliased(User)
    query = (
        _base(
            Meeting,
            Application,
            Job,
            HiringRound,
            User.display_name,
            interviewer.display_name,
            manager.display_name,
            EnterpriseDepartment.name,
        )
        .outerjoin(EnterpriseDepartment, (EnterpriseDepartment.id == Job.department_id)
                   & (EnterpriseDepartment.enterprise_id == Job.enterprise_id))
        .join(User, StudentProfile.user_id == User.id)
        .join(
            interviewer,
            interviewer.id == Meeting.interviewer_id,
        )
        .outerjoin(manager, manager.id == Meeting.assignee_hr_id)
        .outerjoin(
            HiringRound,
            and_(
                HiringRound.application_id == Meeting.application_id,
                HiringRound.enterprise_id == Meeting.enterprise_id,
                HiringRound.round_number == Meeting.round_number,
            ),
        )
        .where(*filters)
        .order_by(Meeting.updated_at.desc(), Meeting.id)
    )
    rows = (await session.execute(query)).all()
    # Only a candidate's own proposed time may cross the enterprise boundary.
    # Never echo staff availability, notes, actor IDs or raw audit data.
    changed_ids = [r[0].id for r in rows if r[0].status in {"reschedule", "cancelled"}]
    changes = {}
    if changed_ids:
        changes = {
            request: (action, suggested_at)
            for request, action, suggested_at in await session.execute(
                select(Event.request_id, Event.action, Event.details["suggestedAt"].as_string())
                .where(
                    Event.request_id.in_(changed_ids),
                    Event.action.in_(("reschedule", "decline", "cancel", "no_show")),
                )
                .order_by(Event.details["version"].as_integer())
            )
        }
    now = datetime.now(UTC)
    result = []
    for req, app, job, slot, name, examiner, hr, department in rows:
        # A cancelled request may share the round number with a later attempt.
        show_slot = (
            slot and req.invited_at and req.status != "cancelled" and slot.status != "cancelled"
        )
        public = {
            "id": str(req.id),
            "applicationId": str(app.id),
            "jobId": str(job.id),
            "jobTitle": job.title,
            "version": app.version,
            "roundNumber": req.round_number,
            "status": req.status,
            "format": req.format,
            "durationMin": req.duration_min,
            "startsAt": iso_utc(slot.starts_at) if show_slot else None,
            "location": slot.location if show_slot else None,
            "createdAt": iso_utc(req.invited_at if student else req.created_at),
            "invitedAt": iso_utc(req.invited_at) if req.invited_at else None,
            "confirmedAt": iso_utc(req.confirmed_at) if req.confirmed_at else None,
            "candidateMessage": req.candidate_message or "",
        }
        action, suggested_at = changes.get(req.id, (None, None))
        if req.status == "cancelled" and action in {"decline", "cancel", "no_show"}:
            public["cancellationReason"] = action
        if req.status == "reschedule" and suggested_at:
            public["suggestedAt"] = suggested_at
        if not student:
            unclaimed = is_hr and not req.assignee_hr_id
            team_queue = unclaimed and app.consent_version == TEAM_CONSENT
            if unclaimed and request_id:
                continue
            if team_queue:
                public["teamReview"] = True
            if unclaimed:
                public.pop("suggestedAt", None)
                name = masked_candidate(name) if team_queue else "待认领候选人"
                # Preserve masked handoffs without treating finished rounds as scheduling work.
                if req.status == "completed":
                    public["historyClaim"] = True
                public.update(
                    status="queued",
                    applicationId=str(app.id) if team_queue else "",
                    location=None,
                    startsAt=None,
                    candidateMessage="",
                    invitedAt=None,
                    confirmedAt=None,
                )
            public.update(
                candidateName=name,
                interviewerId="" if unclaimed else str(req.interviewer_id),
                interviewerName="" if unclaimed else examiner,
                departmentName=None if unclaimed else department,
                assigneeHrId=str(req.assignee_hr_id) if req.assignee_hr_id else None,
                assigneeName=hr,
                preferredSlots=[] if unclaimed else req.preferred_slots,
                urgent=req.urgent,
                feedback="" if unclaimed else req.feedback or "",
                focusEvidenceIds=[] if unclaimed else req.focus_evidence_ids,
                focusLabels=[] if unclaimed else focus_labels(app, req.focus_evidence_ids),
                internalNote="" if unclaimed else req.internal_note,
                claimedAt=iso_utc(req.claimed_at) if req.claimed_at else None,
                overdue=_overdue(req, now),
                ratings=rating_view(app, slot, user.id) if show_slot and not unclaimed else None,
                scores=slot.scores if show_slot and not unclaimed and (
                    not is_hr or app.consent_version != TEAM_CONSENT or slot.status == "submitted"
                ) else None,
            )
            own_card = (public["ratings"] or {}).get("hr" if is_hr else "technical", {})
            if own_card.get("reminderAvailableAt"):
                public["reminderAvailableAt"] = own_card["reminderAvailableAt"]
        result.append(public)
    return result


async def get_request(session, user, request_id):
    items = await list_requests(session, user, request_id=request_id)
    if not items:
        raise AppError("约面请求不存在或已失效", status_code=404, code=4049)
    return items[0]


async def request_stats(session, user):
    _, role = await require_workspace(session, user)
    if role != MembershipRole.HR:
        raise AppError("请切换到 HR 身份", status_code=403, code=4033)
    conditions = await _scope(session, user)
    active = and_(
        Application.hr_archived_at.is_(None),
        Meeting.status.in_(OPEN),
        ~select(ApplicationEvent.id).where(
            ApplicationEvent.application_id == Application.id,
            ApplicationEvent.event_type == FINAL_RESULT_EVENT,
        ).exists(),
    )
    rows = (
        await session.execute(
            _base(
                Meeting.id,
                Meeting.status,
                Meeting.created_at,
                Meeting.updated_at,
                Meeting.claimed_at,
                Meeting.invited_at,
                Meeting.confirmed_at,
                Meeting.assignee_hr_id,
                active.label("active"),
            ).where(*conditions)
        )
    ).all()
    returned = set(
        await session.scalars(
            select(Event.request_id).where(
                Event.action.in_(("ask_update", "reschedule")),
                Event.request_id.in_(_base(Meeting.id).where(*conditions)),
            )
        )
    )
    now = datetime.now(UTC)

    def elapsed(field):
        times = [
            max(0.0, (_utc(getattr(r, field)) - _utc(r.created_at)).total_seconds() / 60)
            for r in rows
            if getattr(r, field)
        ]
        return round(median(times), 1) if times else None

    confirmed = [r for r in rows if r.status in ("confirmed", "completed")]
    # _scope only admits the latest unclaimed round or the current HR's own work.
    queued = sum(r.active and r.assignee_hr_id is None for r in rows)
    return {
        "total": len(rows),
        "queued": queued,
        "pendingSchedule": queued + sum(
            r.active and r.assignee_hr_id == user.id and r.status in ("claimed", "reschedule")
            for r in rows
        ),
        "overdue": sum(r.active and _overdue(r, now) for r in rows),
        "medianClaimMinutes": elapsed("claimed_at"),
        "medianInviteMinutes": elapsed("invited_at"),
        "confirmed": len(confirmed),
        "firstPass": sum(r.id not in returned for r in confirmed),
    }
