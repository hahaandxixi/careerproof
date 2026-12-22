"""Reassign live work in the same transaction as the role/assignment change."""

from datetime import timedelta

from sqlalchemy import and_, false, or_, select, update

from app.core.exceptions import AppError
from app.models.enums import MembershipRole
from app.models.recruitment import Application, ApplicationEvent, HiringRound, Job
from app.models.scheduling import SchedulingRequest as Meeting
from app.services.interview_assessments import discard_draft
from app.services.meeting_ops import _round, _utc, record_transition
from app.services.meeting_read import OPEN
from app.services.recruitment_result import FINAL_RESULT_EVENT


async def _check_interviewer(session, slot, reviewer_id):
    start = _utc(slot.starts_at)
    others = await session.scalars(
        select(HiringRound).where(
            HiringRound.enterprise_id == slot.enterprise_id,
            HiringRound.interviewer_id == reviewer_id,
            HiringRound.id != slot.id,
            HiringRound.status != "cancelled",
            HiringRound.starts_at < start + timedelta(minutes=slot.duration_min),
            HiringRound.starts_at > start - timedelta(minutes=180),
        )
    )
    if any(_utc(r.starts_at) + timedelta(minutes=r.duration_min) > start for r in others):
        raise AppError("新核验人的面试时间有冲突，请先改期或更换人员", code=4098, status_code=409)


async def assign_review(session, item, reviewer_id, actor):
    """The caller holds the company and application locks. Only this case moves."""
    item.assigned_reviewer_id = reviewer_id
    req = await session.scalar(
        select(Meeting)
        .where(Meeting.application_id == item.id, Meeting.status.in_(OPEN))
        .with_for_update()
    )
    if not req:
        item.version += 1
        return
    slot = await _round(session, req)
    if slot and slot.status in ("pending", "draft"):
        if reviewer_id:
            await _check_interviewer(session, slot, reviewer_id)
        slot.interviewer_id = reviewer_id
        if slot.assessments:
            discard_draft(slot, "technical")
        else:
            slot.scores, slot.assessed_by, slot.status = None, None, "pending"
    # The non-null historical interviewer is not a grant while the case is unclaimed.
    if reviewer_id:
        req.interviewer_id = reviewer_id
    action = "reviewer_assigned" if reviewer_id else "reviewer_removed"
    await record_transition(session, item, req, actor, action, req.status)


async def release_reviews(session, condition, actor, *, department_changed=False):
    # A department owns its recommendation, even after the original reviewer leaves.
    # Reassignment must not carry an unsent recommendation into a different team.
    pending = false()
    if department_changed:
        pending = and_(
            Application.review_decision.is_not(None),
            Application.status != "withdrawn",
            Application.hr_archived_at.is_(None),
            ~select(ApplicationEvent.id).where(
                ApplicationEvent.application_id == Application.id,
                ApplicationEvent.event_type == FINAL_RESULT_EVENT,
            ).exists(),
        )
    rows = await session.execute(
        select(Application, pending)
        .where(condition, or_(Application.assigned_reviewer_id.is_not(None), pending))
        .order_by(Application.id)
        .with_for_update()
    )
    for item, reset_decision in rows:
        if reset_decision:
            item.review_decision = None
        await assign_review(session, item, None, actor)


async def release_member_work(session, member, actor):
    """Rejoining a team must not restore access to past claims."""
    eid, uid = member.enterprise_id, member.user_id
    if member.role == MembershipRole.REVIEWER:
        await release_reviews(
            session,
            (Application.assigned_reviewer_id == uid)
            & Application.job_id.in_(select(Job.id).where(Job.enterprise_id == eid)),
            actor,
        )
    if member.role != MembershipRole.HR:
        return
    await session.execute(
        update(Job)
        .where(Job.enterprise_id == eid, Job.hr_id == uid)
        .values(hr_id=None, version=Job.version + 1)
    )
    pending = await session.scalars(
        select(Application)
        .where(
            Application.hr_enterprise_id == eid,
            Application.assigned_hr_id == uid,
            Application.status != "withdrawn",
        )
        .order_by(Application.id)
        .with_for_update()
    )
    for item in pending:
        assigned = (await session.scalars(
            select(Meeting)
            .where(
                Meeting.application_id == item.id,
                Meeting.enterprise_id == eid,
                Meeting.assignee_hr_id == uid,
                Meeting.status.in_((*OPEN, "completed")),
            )
            .order_by(Meeting.round_number, Meeting.created_at)
            .with_for_update()
        )).all()
        item.hr_enterprise_id, item.assigned_hr_id = None, None
        if not assigned:
            item.version += 1
        for meeting in assigned:
            if meeting.status != "completed":
                slot = await _round(session, meeting)
                if slot:
                    discard_draft(slot, "hr")
            previous = meeting.status
            # A successor may read completed rounds. Never erase prior reviewers or scores.
            if previous == "claimed":
                meeting.status = "queued"
            meeting.assignee_hr_id = meeting.claimed_at = None
            await record_transition(session, item, meeting, actor, "hr_removed", previous)
