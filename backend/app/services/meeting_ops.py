"""Interview records, audit and notices share the request transaction."""

from datetime import UTC, datetime, timedelta

from sqlalchemy import or_, select

from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import UserRole
from app.models.identity import Enterprise, StudentProfile
from app.models.notification import Notification
from app.models.recruitment import Application, ApplicationEvent, HiringRound, Job
from app.models.scheduling import SchedulingRequest as Meeting
from app.models.scheduling import SchedulingRequestEvent
from app.services.application_scope import TEAM_CONSENT, iso_utc
from app.services.interview_assessments import (
    finish_interview,
    has_finished_interview,
    save_card,
    uses_two_cards,
)
from app.services.meeting_read import OPEN, active_hr_ids


def _check(value, message):
    if not value:
        raise AppError(message, status_code=409, code=4098)


def _utc(value):
    return value if value.tzinfo else value.replace(tzinfo=UTC)


async def _round(session, req):
    return await session.scalar(
        select(HiringRound)
        .where(
            HiringRound.application_id == req.application_id,
            HiringRound.round_number == req.round_number,
        )
        .with_for_update()
    )


async def reserve_slot(session, item, job, req, starts_at, location):
    _check(starts_at and starts_at.tzinfo and location and location.strip(), "请填写面试时间和地点")
    start = starts_at.astimezone(UTC)
    _check(start > datetime.now(UTC), "面试时间须晚于现在")
    # Same lock order as historical schedules. Candidate availability is checked
    # across organizations without exposing the other employer's identity.
    await session.scalar(
        select(Enterprise.id).where(Enterprise.id == job.enterprise_id).with_for_update()
    )
    await session.scalar(
        select(StudentProfile.id).where(StudentProfile.id == item.student_id).with_for_update()
    )
    current = await _round(session, req)
    if current:
        _check(
            current.enterprise_id == job.enterprise_id and current.status != "submitted"
            and not has_finished_interview(current),
            "本轮已确认面试完成或归属不符，不能改约",
        )
    end = start + timedelta(minutes=req.duration_min)
    conditions = [
        HiringRound.starts_at < end,
        HiringRound.starts_at > start - timedelta(minutes=180),
        HiringRound.status != "cancelled",
        Application.status != "withdrawn",
        Job.enterprise_id == HiringRound.enterprise_id,
        or_(Application.student_id == item.student_id, Job.enterprise_id == job.enterprise_id),
    ]
    if current:
        conditions.append(HiringRound.id != current.id)
    rows = await session.execute(
        select(HiringRound, Application.student_id)
        .join(Application, Application.id == HiringRound.application_id)
        .join(Job, Job.id == Application.job_id)
        .where(*conditions)
    )
    for other, candidate in rows:
        if _utc(other.starts_at) + timedelta(minutes=other.duration_min) <= start:
            continue
        _check(candidate != item.student_id, "候选人该时段已有安排，请换一个时间")
        _check(other.interviewer_id != req.interviewer_id, "面试官该时段已有安排")
        _check(other.location.casefold() != location.strip().casefold(), "该场地在此时段已有面试")
    previous = (
        await session.scalar(
            select(HiringRound).where(
                HiringRound.application_id == item.id,
                HiringRound.round_number == req.round_number - 1,
            )
        )
        if req.round_number > 1
        else None
    )
    if req.round_number > 1:
        _check(
            previous
            and previous.status == "submitted"
            and previous.enterprise_id == job.enterprise_id
            and _utc(previous.starts_at) + timedelta(minutes=previous.duration_min) <= start,
            "上一轮面试尚未结束或未评分",
        )
    if not current:
        current = HiringRound(
            application_id=item.id, enterprise_id=job.enterprise_id, round_number=req.round_number
        )
        session.add(current)
    else:
        session.add(
            SchedulingRequestEvent(
                request_id=req.id,
                actor_id=req.assignee_hr_id,
                action="previous_slot",
                details={
                    "startsAt": iso_utc(current.starts_at),
                    "location": current.location,
                    "durationMin": current.duration_min,
                    "format": current.format,
                },
            )
        )
    current.starts_at, current.location = start, location.strip()
    current.status, current.scores, current.assessed_by = "pending", None, None
    current.assessments = None
    current.duration_min, current.format = req.duration_min, req.format
    current.interviewer_id = req.interviewer_id
    return current


async def change_slot(session, req, action, now, *, student):
    """Check the live invitation under the same lock used for scoring."""
    slot = await _round(session, req)
    _check(
        slot and req.invited_at and slot.status in ("pending", "draft")
        and slot.enterprise_id == req.enterprise_id
        and slot.interviewer_id == req.interviewer_id,
        "面试安排已更新，请刷新后核对",
    )
    _check(not has_finished_interview(slot), "本轮已确认面试完成，不能更改面试安排")
    if student:
        _check(_utc(slot.starts_at) > now, "已到面试时间，不能再回复原邀请")
    if action == "no_show":
        _check(_utc(slot.starts_at) <= now, "面试尚未开始，不能标记未出席")
    if action != "confirm":
        slot.assessments = None
        slot.status, slot.scores, slot.assessed_by = "cancelled", None, None
    return _utc(slot.starts_at)


def candidate_time(slots, now, previous_start):
    try:
        value = datetime.fromisoformat(slots[0]) if slots and len(slots) == 1 else None
    except ValueError:
        value = None
    if not value or not value.tzinfo or value <= now or value == previous_start:
        raise AppError("请另选一个晚于现在的建议时间", status_code=422, code=4224)
    return iso_utc(value)


async def _rating_round(session, item, req, actor, *, hr):
    slot = await _round(session, req)
    _check(
        slot
        and slot.enterprise_id == req.enterprise_id
        and slot.application_id == item.id
        and (hr or slot.interviewer_id == actor.id)
        and slot.status in ("pending", "draft"),
        "只有本轮面试官可以评分",
    )
    _check(_utc(slot.starts_at) <= datetime.now(UTC), "面试尚未开始")
    return slot


async def finish_own_interview(session, item, req, actor, *, hr):
    slot = await _rating_round(session, item, req, actor, hr=hr)
    _check(uses_two_cards(item, slot), "这轮历史面试请沿用原评分方式")
    finish_interview(slot, actor.id, "hr" if hr else "technical")


async def submit_scores(session, item, req, actor, scores, submit, *, hr, note):
    slot = await _rating_round(session, item, req, actor, hr=hr)
    if uses_two_cards(item, slot):
        save_card(item, slot, actor.id, "hr" if hr else "technical", scores, note, submit)
        return slot.status == "submitted"
    _check(not hr, "历史面试由原面试官评分")
    _check(
        scores
        and len(scores) == 4
        and all(
            (value is None and not submit) or (type(value) is int and 0 <= value <= 100)
            for value in scores
        ),
        "请填写四项有效评分",
    )
    slot.status, slot.scores = ("submitted" if submit else "draft"), scores
    slot.assessed_by = actor.id
    return submit


async def _notice(session, item, actor, kind, text, recipients):
    event = ApplicationEvent(
        application_id=item.id,
        actor_id=actor.id,
        event_type=f"{kind}:{item.version}",
        detail=text,
    )
    session.add(event)
    await session.flush()
    for uid in set(recipients) - {None, actor.id}:
        session.add(Notification(event_id=event.id, recipient_id=uid))


async def record_transition(session, item, req, actor, action, previous_status):
    item.version += 1
    req.version = (req.version or 0) + 1
    await session.flush()
    details = {
        "from": previous_status,
        "to": req.status,
        "version": item.version,
        "round": req.round_number,
        "assignee": str(req.assignee_hr_id or ""),
    }
    candidate_change = action == "reschedule" and actor.role == UserRole.STUDENT
    event_details = details
    if candidate_change and item.consent_version == TEAM_CONSENT:
        event_details = {**details, "suggestedAt": req.preferred_slots[0]}
    session.add(
        SchedulingRequestEvent(
            request_id=req.id, actor_id=actor.id, action=action, details=event_details
        )
    )
    session.add(
        AuditLog(
            actor_id=actor.id,
            action="interview." + action,
            resource_type="interview_request",
            resource_id=str(req.id),
            details=details,
        )
    )
    if action in {"finish_interview", "score"} and req.status != "completed":
        await session.flush()
        return
    recipients = {req.interviewer_id, req.assignee_hr_id}
    feedback_queue = (
        item.consent_version == TEAM_CONSENT and req.status == "cancelled"
        and req.assignee_hr_id is None and item.assigned_hr_id is None
    )
    if not req.assignee_hr_id and (req.status in (*OPEN, "completed") or feedback_queue):
        recipients.update(await active_hr_ids(session, req.enterprise_id))
    kind = "team_" + req.status
    if feedback_queue:
        # A released invitation has no owner. Notify the claim queue without
        # disclosing whether the candidate declined or was marked absent.
        kind = "team_feedback"
    elif action in {"decline", "no_show"}:
        kind = "team_" + action
    elif candidate_change:
        kind = "team_time_change"
    await _notice(session, item, actor, kind, "企业内部约面进度已更新", recipients)
    if req.invited_at and actor.role == UserRole.ENTERPRISE and action in {
        "invite", "cancel", "reschedule", "no_show",
    }:
        student = await session.get(StudentProfile, item.student_id)
        label = {
            "invite": "面试邀请已发送",
            "cancel": "本轮面试已取消",
            "reschedule": "原面试时间已暂停，请等待新的邀请",
            "no_show": "企业已将本轮面试标记为未出席",
        }[action]
        await _notice(session, item, actor, "scheduled", label, {student.user_id})
    await session.flush()


async def revoke_requests(session, item, actor):
    active = await session.scalars(
        select(Meeting)
        .where(
            Meeting.application_id == item.id,
            Meeting.status.in_(OPEN),
        )
        .with_for_update()
    )
    for req in active:
        previous, req.status = req.status, "revoked"
        await record_transition(session, item, req, actor, "withdraw", previous)
