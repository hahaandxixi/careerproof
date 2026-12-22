"""A single explicit hiring outcome, independent of any earlier application reply."""

from datetime import UTC, datetime

from sqlalchemy import select

from app.models.recruitment import ApplicationEvent
from app.services.application_scope import iso_utc
from app.services.interview_assessments import both_submitted, complete_levels

FINAL_RESULT_EVENT = "final_result"
FINAL_RESULT_LABELS = {
    "passed": "面试通过",
    "declined": "面试未通过",
    "closed_without_interview": "未面试结束",
}
INTERVIEW_RESULTS = ("passed", "declined")


def _completed_status(row):
    """Only the persisted round is authoritative. Empty and zero scores differ."""
    status = getattr(row, "status", None)
    if status not in ("cancelled", "submitted") or not hasattr(row, "scores"):
        return None
    scores = row.scores
    if status == "cancelled":
        return status if scores is None else None
    if getattr(row, "assessments", None):
        if set(row.assessments) == {"hrOnly"}:
            review = row.assessments["hrOnly"]
            return status if scores is None and complete_levels(review.get("levels")) else None
        return status if scores is None and both_submitted(row.assessments) else None
    if not isinstance(scores, list) or len(scores) != 4:
        return None
    if any(type(score) is not int or not 0 <= score <= 100 for score in scores):
        return None
    return status


def result_options(rounds):
    if not isinstance(rounds, list):
        return ()
    statuses = [_completed_status(row) for row in rounds]
    if None in statuses:
        return ()
    if "submitted" in statuses:
        return INTERVIEW_RESULTS
    return ("closed_without_interview",)


def submitted_rounds_started(rounds, now: datetime) -> bool:
    """SQLite returns naive UTC. A submitted score alone does not establish a start."""
    if now.utcoffset() is None:
        return False
    for row in rounds:
        if row.status != "submitted":
            continue
        start = row.starts_at
        if not isinstance(start, datetime):
            return False
        if start.tzinfo is None:
            start = start.replace(tzinfo=UTC)
        if start.utcoffset() is None or start > now:
            return False
    return True


def confirmed_result_kind(rounds, kind, confirmed):
    if confirmed is not True or not isinstance(kind, str) or kind not in FINAL_RESULT_LABELS:
        raise ValueError("请明确确认本次招聘结果")
    options = result_options(rounds)
    if not options:
        raise ValueError("请先核对面试记录，完成所有待提交的评分")
    if kind not in options:
        if kind == "closed_without_interview":
            raise ValueError("仅在没有面试轮次或全部轮次已取消时，才能确认未面试结束")
        raise ValueError("面试通过或未通过均需至少一轮完整的正式评分")
    return kind


def final_result_view(events, message=None):
    for event in events:
        if event.event_type == FINAL_RESULT_EVENT and event.detail in FINAL_RESULT_LABELS:
            return {
                "kind": event.detail, "at": iso_utc(event.created_at),
                **({"message": message} if message else {}),
            }
    return None


async def has_final_result(session, application_id):
    return (
        await session.scalar(
            select(ApplicationEvent.id).where(
                ApplicationEvent.application_id == application_id,
                ApplicationEvent.event_type == FINAL_RESULT_EVENT,
            )
        )
        is not None
    )
