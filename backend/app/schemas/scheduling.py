from __future__ import annotations

from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, ConfigDict, Field, StrictBool, field_validator, model_validator

from app.schemas.common import APIModel

Score = Annotated[int, Field(ge=0, le=100, strict=True)]
HrLevel = Literal["较差", "正常", "良好", "优秀"]


def _clean_slots(values: list[str]) -> list[str]:
    if len(values) > 20:
        raise ValueError("最多填写 20 个可选时段")
    result: list[str] = []
    for value in values:
        text = " ".join(value.split())
        if not text:
            raise ValueError("可选时段不能为空")
        if len(text) > 200:
            raise ValueError("可选时段内容过长")
        result.append(text)
    return result


def _clean_focus_ids(values: list[str]) -> list[str]:
    if len(values) > 50:
        raise ValueError("重点证据最多选择 50 项")
    result: list[str] = []
    for value in values:
        text = value.strip()
        if not text:
            raise ValueError("重点证据 ID 不能为空")
        if len(text) > 100:
            raise ValueError("重点证据 ID 过长")
        result.append(text)
    return result


class RequestForm(APIModel):
    model_config = ConfigDict(extra="forbid")

    version: int = Field(ge=1, strict=True)
    round_number: int = Field(ge=1, strict=True)
    hr_id: UUID | None = None
    format: Literal["video", "onsite", "phone"]
    duration_min: int = Field(ge=15, le=180, strict=True)
    preferred_slots: list[str] = Field(default_factory=list)
    focus_evidence_ids: list[str] = Field(default_factory=list)
    internal_note: str = Field(default="", max_length=4000)
    urgent: StrictBool = False

    @field_validator("preferred_slots")
    @classmethod
    def validate_slots(cls, value: list[str]) -> list[str]:
        return _clean_slots(value)

    @field_validator("focus_evidence_ids")
    @classmethod
    def validate_focus_ids(cls, value: list[str]) -> list[str]:
        return _clean_focus_ids(value)


class RequestAction(APIModel):
    model_config = ConfigDict(extra="forbid")

    version: int = Field(ge=1, strict=True)
    action: Literal[
        "claim",
        "release",
        "reassign",
        "ask_update",
        "update",
        "invite",
        "confirm",
        "reschedule",
        "decline",
        "cancel",
        "no_show",
        "finish_interview",
        "remind_score",
        "score",
    ]
    hr_id: UUID | None = None
    feedback: str | None = Field(default=None, max_length=4000)
    preferred_slots: list[str] | None = None
    starts_at: AwareDatetime | None = None
    location: str | None = Field(default=None, max_length=120)
    candidate_message: str | None = Field(default=None, max_length=2000)
    scores: list[Score | None] | None = Field(default=None, min_length=1, max_length=50)
    levels: list[HrLevel | None] | None = Field(default=None, min_length=4, max_length=4)
    rating_note: str = Field(default="", max_length=1000)
    submit: StrictBool = False

    @field_validator("preferred_slots")
    @classmethod
    def validate_slots(cls, value: list[str] | None) -> list[str] | None:
        return None if value is None else _clean_slots(value)

    @model_validator(mode="after")
    def validate_action_fields(self):
        if self.action == "finish_interview" and self.model_fields_set - {"action", "version"}:
            raise ValueError("完成面试和填写评分请分两步操作")
        if self.action == "remind_score" and self.model_fields_set - {"action", "version"}:
            raise ValueError("提醒评分时不能附带其他内容")
        if self.action == "reassign" and self.hr_id is None:
            raise ValueError("请选择要分配的 HR")
        if self.action == "invite":
            if self.starts_at is None:
                raise ValueError("请填写面试时间")
            if not self.location or not self.location.strip():
                raise ValueError("请填写面试地点")
        if self.action != "score" and self.levels is not None:
            raise ValueError("仅评分时可填写评价档位")
        if self.action == "score":
            if (self.scores is None) == (self.levels is None):
                raise ValueError("请只提交技术评分或 HR 评价其中一项")
            values = self.levels if self.levels is not None else self.scores
            if self.submit and None in values:
                raise ValueError("提交前请完成本轮各项评分")
        return self
