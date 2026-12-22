"""Use the same current stage for the roster, access checks and notice destinations."""

from typing import Literal

from sqlalchemy import case, select

from app.models.recruitment import Application, ApplicationEvent, HiringRound, Job
from app.models.scheduling import SchedulingRequest
from app.services.application_scope import TEAM_CONSENT
from app.services.recruitment_result import FINAL_RESULT_EVENT

RecruitmentStage = Literal["verify", "arrange", "interview", "rate", "feedback", "archived"]


def recruitment_stage(now):
    """Filter the authorized roster before pagination, including the access-only check."""
    def related(model, *conditions):
        return (
            select(model.id)
            .where(model.application_id == Application.id, *conditions)
            .correlate(Application, Job)
            .exists()
        )

    def has_round(*conditions):
        return related(HiringRound, HiringRound.enterprise_id == Job.enterprise_id, *conditions)

    pending = HiringRound.status.in_(("pending", "draft"))
    unscheduled = related(
        SchedulingRequest,
        SchedulingRequest.enterprise_id == Job.enterprise_id,
        SchedulingRequest.status.in_(("queued", "claimed", "needs_update", "reschedule")),
    )
    # An open second round takes precedence over an already completed first one.
    return case(
        (Application.hr_archived_at.is_not(None), "archived"),
        (unscheduled, "arrange"),
        (has_round(pending, HiringRound.starts_at > now), "interview"),
        (has_round(pending), "rate"),
        (has_round(HiringRound.status == "submitted"), "feedback"),
        (related(ApplicationEvent, ApplicationEvent.event_type == FINAL_RESULT_EVENT), "feedback"),
        (Application.review_decision.is_not(None), "feedback"),
        (related(
            SchedulingRequest,
            SchedulingRequest.enterprise_id == Job.enterprise_id,
            SchedulingRequest.status == "cancelled",
        ), "feedback"),
        (Application.consent_version.is_distinct_from(TEAM_CONSENT), "arrange"),
        else_="verify",
    )
