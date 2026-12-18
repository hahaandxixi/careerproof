"""On-demand opt-in explanation tasks for an owned, frozen match report."""

from __future__ import annotations

from typing import Literal
from uuid import UUID

from pydantic import ConfigDict, StrictBool, field_validator
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError
from app.models.analysis import AnalysisTask
from app.models.enums import UserRole
from app.models.identity import User
from app.schemas.analysis import MatchCreate, TaskAccepted
from app.schemas.common import APIModel
from app.services.analysis import AnalysisService
from app.services.matching.snapshot import require_explanation_provider

SNAPSHOT_FIELDS = ("job", "materials", "visualClaims")


class ReportExplanationRequest(APIModel):
    """Strict opt-in body; callers cannot supply job or material identifiers."""

    model_config = ConfigDict(extra="forbid")

    external_ai_consent: Literal[True]
    use_previous_report: StrictBool = False

    @field_validator("external_ai_consent", mode="before")
    @classmethod
    def explicit_consent(cls, value):
        if value is not True:
            raise ValueError("External AI consent must be explicitly true")
        return value


def _conflict(message: str) -> AppError:
    return AppError(message, code=4096, status_code=409)


class ReportExplanationService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def create(
        self,
        report_id: UUID,
        payload: ReportExplanationRequest,
        user: User,
    ) -> TaskAccepted:
        if user.role is not UserRole.STUDENT:
            raise AppError("请使用学生账号生成本人报告解释", code=4037, status_code=403)
        # Lock order matches growth-task creation (User -> Report -> Job); locking
        # the report first would invert that order and could deadlock.
        locked_user = await self.session.scalar(
            select(User.id).where(User.id == user.id).with_for_update()
        )
        if locked_user is None:
            raise AppError("账号不可用", code=4032, status_code=403)

        analysis = AnalysisService(self.session)
        report = await analysis.get_locked_report(report_id, user, product=True)
        source_task = await self.session.scalar(
            select(AnalysisTask)
            .where(AnalysisTask.id == report.analysis_task_id)
            .execution_options(populate_existing=True)
        )
        if (
            source_task is None
            or source_task.created_by != user.id
            or source_task.task_type != "job_match"
        ):
            raise _conflict("原报告分析任务不存在或不可复用")
        source = source_task.input_snapshot
        if not isinstance(source, dict) or not source:
            raise _conflict("原报告缺少固定分析依据，无法生成解释")
        if str(report.job_id) != str(source.get("jobId", "")):
            raise _conflict("原报告岗位与固定分析依据不一致")
        if any(key not in source for key in SNAPSHOT_FIELDS):
            raise _conflict("原报告缺少固定分析依据，无法生成解释")
        project_ids = source.get("projectVersionIds")
        if not isinstance(project_ids, list):
            raise _conflict("原报告缺少固定材料选择，无法生成解释")
        try:
            request = MatchCreate(
                job_id=UUID(str(source["jobId"])),
                resume_version_id=UUID(str(source["resumeVersionId"])),
                project_version_ids=[UUID(str(value)) for value in project_ids],
                external_ai_consent=payload.external_ai_consent,
                use_previous_report=payload.use_previous_report,
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise _conflict("原报告固定输入缺失或已损坏，无法生成解释") from exc

        require_explanation_provider()
        try:
            accepted = await analysis.create_match_task(
                request, user, commit=False, explanation_source=report
            )
            task = await self.session.scalar(
                select(AnalysisTask)
                .where(AnalysisTask.id == accepted.task_id)
                .execution_options(populate_existing=True)
            )
            if task is None or task.created_by != user.id or task.task_type != "job_match":
                raise _conflict("解释任务不存在或无权访问")
            snapshot = task.input_snapshot or {}
            # Never patch the new task to the source; reject drift before save.
            if any(snapshot.get(key) != source.get(key) for key in SNAPSHOT_FIELDS):
                raise _conflict("岗位要求、材料版本或视觉观察已变化，请重新生成完整报告")
            await self.session.commit()
        except Exception:
            await self.session.rollback()
            raise
        return accepted
