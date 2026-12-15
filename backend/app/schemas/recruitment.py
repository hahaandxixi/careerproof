from typing import Annotated, Literal

from pydantic import AwareDatetime, ConfigDict, Field, StrictBool, field_validator, model_validator

from app.schemas.common import APIModel

Score = Annotated[int, Field(ge=0, le=100, strict=True)]


class WorkflowEdit(APIModel):
    model_config = ConfigDict(extra="forbid")
    version: int = Field(ge=1, strict=True)


class HandoffEdit(WorkflowEdit):
    transferred: StrictBool


class FinalResultEdit(WorkflowEdit):
    kind: Literal["passed", "declined", "closed_without_interview"]
    confirmed: Literal[True]

    @field_validator("confirmed", mode="before")
    @classmethod
    def require_confirmation(cls, value):
        if value is not True:
            raise ValueError("请明确确认本次招聘结果")
        return value


class ScheduleEdit(WorkflowEdit):
    starts_at: AwareDatetime
    location: str = Field(min_length=1, max_length=120)


class ScoreEdit(WorkflowEdit):
    scores: list[Score | None] = Field(min_length=4, max_length=4)
    submit: StrictBool

    @model_validator(mode="after")
    def check_complete(self):
        if self.submit and None in self.scores:
            raise ValueError("提交前请完成四项评分")
        return self
