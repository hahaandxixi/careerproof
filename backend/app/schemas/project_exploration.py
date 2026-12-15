from uuid import UUID

from pydantic import ConfigDict, Field, field_validator

from app.schemas.analysis import JobRecommendationResult
from app.schemas.common import APIModel


class ProjectPreviewRequest(APIModel):
    model_config = ConfigDict(extra="forbid")
    project_version_ids: list[UUID] = Field(min_length=1, max_length=10)

    @field_validator("project_version_ids")
    @classmethod
    def unique_versions(cls, versions: list[UUID]) -> list[UUID]:
        if len(set(versions)) != len(versions):
            raise ValueError("请勿重复选择同一项目版本")
        return versions


class SkippedProject(APIModel):
    project_version_id: UUID
    reason: str


class ProjectPreviewResult(JobRecommendationResult):
    scanned_count: int = Field(ge=0, le=100)
    candidate_count: int = Field(ge=0, le=100)
    result_count: int = Field(ge=0, le=5)
    skipped_projects: list[SkippedProject]
