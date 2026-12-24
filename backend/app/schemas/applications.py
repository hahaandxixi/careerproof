from typing import Literal
from uuid import UUID

from pydantic import ConfigDict, Field, StrictBool, field_validator, model_validator

from app.schemas.analysis import MaterialSelection
from app.schemas.common import APIModel


class ResumeSubmission(MaterialSelection):
    model_config = ConfigDict(extra="forbid")

    job_id: UUID
    requirement_ids: list[UUID] = Field(min_length=1)
    confirmed_material_ids: list[UUID] = Field(min_length=1, max_length=11)
    share_consent: StrictBool
    external_ai_consent: StrictBool = False

    @field_validator("share_consent")
    @classmethod
    def require_share(cls, value):
        if not value:
            raise ValueError("请先确认本次投递授权")
        return value


class ApplicationCreate(APIModel):
    # A misspelled scope or a second alias must not silently grant full access.
    model_config = ConfigDict(extra="forbid")

    report_id: UUID
    share_consent: Literal[True]
    include_hr: Literal[True]
    confirmed_material_ids: list[UUID] = Field(min_length=1)
    expected_review_revision: int = Field(ge=1, strict=True)
    @field_validator("share_consent", "include_hr", mode="before")
    @classmethod
    def strict_consent(cls, value):
        if value is not True:
            raise ValueError("请明确确认授权")
        return value


class ReplyReference(APIModel):
    requirement_id: UUID
    citation_ids: list[str] = Field(default_factory=list, max_length=6)

    @model_validator(mode="after")
    def distinct_citations(self):
        if len(self.citation_ids) != len(set(self.citation_ids)):
            raise ValueError("Duplicate citation IDs")
        return self


class ApplicationReply(APIModel):
    kind: Literal["interview", "continue", "declined"]
    text: str = Field(min_length=1, max_length=2000)
    references: list[ReplyReference] = Field(default_factory=list, max_length=50)
