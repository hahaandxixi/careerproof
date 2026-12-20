from typing import Literal
from uuid import UUID

from pydantic import ConfigDict, Field, field_validator, model_validator

from app.schemas.common import APIModel


class ApplicationCreate(APIModel):
    # A misspelled scope or a second alias must not silently grant full access.
    model_config = ConfigDict(extra="forbid")

    report_id: UUID
    share_consent: Literal[True]
    include_hr: bool = Field(default=False, strict=True)
    expected_review_revision: int = Field(ge=1, strict=True)
    shared_material_ids: list[UUID] = Field(
        default_factory=list,
        strict=True,
        min_length=1,
        description="本次授权的报告材料版本 ID，省略表示按原协议分享完整报告。",
    )

    @field_validator("share_consent", mode="before")
    @classmethod
    def strict_consent(cls, value):
        if value is not True:
            raise ValueError("请明确确认授权")
        return value

    @field_validator("shared_material_ids")
    @classmethod
    def distinct_material_ids(cls, ids: list[UUID]) -> list[UUID]:
        if len(ids) != len(set(ids)):
            raise ValueError("材料版本 ID 不能重复")
        return ids


class ScopedApplicationCreate(ApplicationCreate):
    """Require an explicit allowlist on the new endpoint, including for all materials."""

    shared_material_ids: list[UUID] = Field(min_length=1, strict=True)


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
