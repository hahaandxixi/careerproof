"""Frozen matching-snapshot validation and the report cache identity.

`_authorize_matching_snapshot` re-proves, immediately before a physical model
send and again before publication, that the task still runs for its owner and
that every frozen material version is unchanged. It keeps the original lock
order — User -> AnalysisTask -> materials — and never performs network I/O.

`analysis_cache_key` is pure: it binds the job, materials, provider/model and
every rule version into the report reuse identity.
"""

from __future__ import annotations

import hashlib
import json
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.provider import EVIDENCE_PROMPT_VERSION
from app.core.config import settings
from app.core.exceptions import AppError
from app.models.analysis import AnalysisTask
from app.models.enums import TaskStatus, UserRole
from app.models.identity import StudentProfile, User
from app.models.portfolio import Project, ProjectVersion, Resume, ResumeVersion
from app.tools.evidence_levels import VERSION as EVIDENCE_LEVEL_VERSION
from app.tools.matcher import FORMULA_VERSION
from app.tools.semantic_retrieval import VERSION as SEMANTIC_VERSION
from app.tools.semantic_retrieval import model_available


async def _materials_still_frozen(
    session: AsyncSession, owner_id: UUID, frozen_materials: list
) -> bool:
    """Every frozen material version must still exist, still belong to the
    owner, and still carry its frozen version number and content hash."""
    if not frozen_materials:
        return False
    for material in frozen_materials:
        try:
            version_id = UUID(str(material.get("id")))
        except (TypeError, ValueError, AttributeError):
            return False
        scope = (
            select(ResumeVersion.id)
            .join(Resume, Resume.id == ResumeVersion.resume_id)
            .join(StudentProfile, StudentProfile.id == Resume.student_id)
            .where(
                ResumeVersion.id == version_id,
                ResumeVersion.version_number == material.get("versionNumber"),
                ResumeVersion.content_hash == material.get("contentHash"),
                ResumeVersion.parse_status == "completed",
                StudentProfile.user_id == owner_id,
            )
            if material.get("kind") == "resume"
            else select(ProjectVersion.id)
            .join(Project, Project.id == ProjectVersion.project_id)
            .join(StudentProfile, StudentProfile.id == Project.student_id)
            .where(
                ProjectVersion.id == version_id,
                ProjectVersion.version_number == material.get("versionNumber"),
                ProjectVersion.content_hash == material.get("contentHash"),
                ProjectVersion.analysis_status == "completed",
                StudentProfile.user_id == owner_id,
            )
        )
        if material.get("kind") not in {"resume", "project"}:
            return False
        # Stable for this short transaction; released before any HTTP.
        if await session.scalar(scope.with_for_update(key_share=True)) is None:
            return False
    return True


async def _authorize_matching_snapshot(
    session: AsyncSession,
    task_id: UUID,
    owner_id: UUID,
    run_token: UUID,
    frozen_snapshot: dict,
) -> None:
    # User -> Task -> materials, both before sending and before publication.
    # Neither transaction contains network calls.
    owner = await session.scalar(
        select(User).where(User.id == owner_id).with_for_update(key_share=True)
        .execution_options(populate_existing=True)
    )
    if not owner or not owner.is_active or owner.role != UserRole.STUDENT:
        raise AppError("账号不可用", code=4032, status_code=403)
    task_row = await session.scalar(
        select(AnalysisTask).where(AnalysisTask.id == task_id)
        .with_for_update(key_share=True).execution_options(populate_existing=True)
    )
    if (not task_row or task_row.created_by != owner_id
            or task_row.task_type != "job_match" or task_row.status != TaskStatus.RUNNING
            or task_row.run_token != run_token):
        raise AppError("任务执行授权已失效", code=4096, status_code=409)
    current = task_row.input_snapshot or {}
    if any(current.get(key) != frozen_snapshot.get(key) for key in (
        "job", "materials", "externalAiConsent", "jobId", "candidateId",
        "resumeVersionId", "projectVersionIds", "usePreviousReport", "previousReportId",
        "explanationSourceReportId", "visualClaims",
    )):
        raise AppError("任务固定输入已被替换，禁止发送或保存AI结果", code=4096, status_code=409)
    if not await _materials_still_frozen(
        session, owner_id, frozen_snapshot.get("materials") or [],
    ):
        raise AppError("任务固定材料版本已失效", code=4096, status_code=409)


def require_explanation_provider() -> None:
    """The report dialog authorizes only DeepSeek, including after queuing."""
    if (
        not settings.ai_external_enabled
        or settings.ai_provider != "deepseek"
        or not settings.deepseek_api_key
        or not settings.deepseek_api_key.get_secret_value().strip()
    ):
        raise AppError(
            "AI 解读暂不可用。没有发送材料，你可以继续查看原报告。",
            code=5032, status_code=503,
        )


def _configured_ai_identity() -> tuple[str, str | None]:
    if not settings.ai_external_enabled or settings.ai_provider == "mock":
        return "rules", None
    model = (
        settings.deepseek_model
        if settings.ai_provider == "deepseek"
        else settings.zhipu_model
        if settings.ai_provider == "zhipu"
        else settings.bailian_model
    )
    return settings.ai_provider, model


def analysis_cache_key(
    snapshot: dict,
    *,
    formula_version: str | None = None,
    evidence_level_version: str | None = None,
) -> str:
    """Report reuse identity for one fixed job/material/provider combination.

    The rule versions are parameters instead of module globals so the legacy
    `app.services.analysis` module keeps its own patchable constants and the
    key still changes whenever a detector or rule version changes.
    """
    provider, model = _configured_ai_identity()
    payload = {
        "job": snapshot.get("job"),
        "materials": snapshot.get("materials"),
        "provider": provider,
        "model": model,
        "promptVersion": EVIDENCE_PROMPT_VERSION,
        "formulaVersion": FORMULA_VERSION if formula_version is None else formula_version,
        "evidenceLevelVersion": (
            EVIDENCE_LEVEL_VERSION if evidence_level_version is None else evidence_level_version
        ),
        "externalAiConsent": snapshot.get("externalAiConsent", False),
        "usePreviousReport": snapshot.get("usePreviousReport", False),
        "previousReportId": snapshot.get("previousReportId"),
        "visualClaims": snapshot.get("visualClaims", []),
        "cacheVersion": "report-context-v11-bounded-test-narrative",
        "semanticEngine": (
            SEMANTIC_VERSION
            if settings.semantic_retrieval_enabled
            and model_available(settings.semantic_model_cache_dir)
            else None
        ),
    }
    if snapshot.get("explanationSourceReportId"):
        payload["explanationSourceReportId"] = snapshot["explanationSourceReportId"]
    serialized = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()
