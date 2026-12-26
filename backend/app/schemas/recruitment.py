from typing import Annotated, Literal

from pydantic import AwareDatetime, ConfigDict, Field, StrictBool, field_validator, model_validator

from app.schemas.common import APIModel
from app.schemas.scheduling import HrLevel

Score = Annotated[int, Field(ge=0, le=100, strict=True)]


class WorkflowEdit(APIModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1, strict=True)


class RatingCommentRequest(WorkflowEdit):
    side: Literal["hr", "technical"]
    tags: list[Annotated[str, Field(min_length=1, max_length=12)]] = Field(
        min_length=1, max_length=8
    )
    external_ai_consent: StrictBool


class RoundReportEdit(WorkflowEdit):
    action: Literal["draft", "confirm"]
    comment: str = Field(default="", max_length=1800)
    external_ai_consent: StrictBool = False
    confirmed: StrictBool = False


class HandoffEdit(WorkflowEdit):
    transferred: StrictBool


class ReviewDecisionEdit(WorkflowEdit):
    kind: Literal["passed", "declined", "closed_without_interview"]
    confirmed: Literal[True]

    @field_validator("confirmed", mode="before")
    @classmethod
    def require_confirmation(cls, value):
        if value is not True:
            raise ValueError("请明确确认本次选择")
        return value


class FinalResultEdit(ReviewDecisionEdit):
    message: str = Field(default="", max_length=500, strict=True, pattern=r"^[^\x00]*$")


class ScheduleEdit(WorkflowEdit):
    starts_at: AwareDatetime
    location: str = Field(min_length=1, max_length=120)


class ScoreEdit(WorkflowEdit):
    # Pre-team clients used numeric cards. New HR evaluations never derive a score.
    scores: list[Score | None] | None = Field(default=None, min_length=4, max_length=4)
    levels: list[HrLevel | None] | None = Field(default=None, min_length=4, max_length=4)
    rating_note: str = Field(default="", max_length=1000)
    submit: StrictBool

    @model_validator(mode="after")
    def check_complete(self):
        if (self.scores is None) == (self.levels is None):
            raise ValueError("请提交四项评价")
        if self.submit and None in (self.levels or self.scores or []):
            raise ValueError("提交前请完成四项评分")
        return self
