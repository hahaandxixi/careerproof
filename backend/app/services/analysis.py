from __future__ import annotations

import asyncio
import json
import logging
from contextlib import suppress
from dataclasses import asdict, replace
from datetime import UTC, datetime, timedelta, timezone
from decimal import Decimal
from uuid import UUID

from sqlalchemy import and_, func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer

from app.agents.evidence_workflow import citation_for_source, run_evidence_workflow
from app.agents.provider import EVIDENCE_PROMPT_VERSION
from app.core.config import settings
from app.core.database import async_session_factory
from app.core.exceptions import AppError
from app.models.analysis import (
    AgentStep,
    AiUsageLog,
    AnalysisTask,
    EvidenceSource,
    MatchItem,
    MatchReport,
    SkillEvidence,
)
from app.models.enums import ConfirmationStatus, TaskStatus, UserRole, VerificationStatus
from app.models.evidence_growth import EvidenceGrowthTask
from app.models.identity import User
from app.models.recruitment import Job, JobRequirement, Skill
from app.repositories.analysis import AnalysisRepository
from app.schemas.analysis import (
    AgentStepView,
    AnalysisTaskView,
    EvidenceReviewUpdate,
    MatchCreate,
    MatchItemView,
    MatchReportHistorySummary,
    MatchReportVerdictCounts,
    MatchReportView,
    SkillPanoramaItem,
    SkillPanoramaReport,
    TaskAccepted,
)
from app.schemas.common import PaginatedData
from app.services.action_plan import build_action_plan
from app.services.ai_budget import SharedBudgetService
from app.services.matching.ledger import (
    USAGE_LEDGER_TIMEOUT_SECONDS,  # noqa: F401
    _DurableMatchingLedger,
    _log_ledger_outcome,  # noqa: F401
    _matching_observer_factory,
    _settle_durable_receipts,
)
from app.services.matching.preview import (
    PREVIEW_EVENT,
    discard_match_preview,
    read_match_preview,
    stage_match_preview,
)
from app.services.matching.snapshot import (
    _authorize_matching_snapshot,
    _configured_ai_identity,  # noqa: F401
    _materials_still_frozen,  # noqa: F401
    analysis_cache_key,
)
from app.services.matching_materials import analyze_materials, resolve_materials
from app.services.report_presentation import project_report_item, project_report_summary
from app.services.task_lifecycle import (
    claim_task,
    finish_task,
    heartbeat_task,
    reset_failed_task,
    update_task_progress,
)
from app.services.task_runner import run_isolated
from app.tools.code_analyzer import canonical_skill
from app.tools.evidence_levels import CANDIDATE_TYPES
from app.tools.evidence_levels import VERSION as EVIDENCE_LEVEL_VERSION
from app.tools.fixture_provenance import fixture_job_ids, retired_demo_job_ids
from app.tools.matcher import FORMULA_VERSION, RequirementInput
from app.tools.rule_narrative import build_rule_narrative
from app.tools.semantic_retrieval import VERSION as SEMANTIC_VERSION
from app.tools.semantic_retrieval import model_available

logger = logging.getLogger(__name__)


def _analysis_cache_key(snapshot: dict) -> str:
    """Report reuse identity for one fixed job/material/provider combination.

    The computation lives in :mod:`app.services.matching.snapshot`. The rule
    versions stay module attributes here, so callers that patch
    ``analysis.FORMULA_VERSION`` or ``analysis.EVIDENCE_LEVEL_VERSION`` still
    invalidate the reuse cache exactly as before.
    """
    return analysis_cache_key(
        snapshot,
        formula_version=FORMULA_VERSION,
        evidence_level_version=EVIDENCE_LEVEL_VERSION,
    )


def _safe_count(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        return None
    return value


def _build_retrieval_summary(
    retrieval_steps: list[dict] | None,
    *,
    semantic_enabled: bool | None = None,
    model_installed: bool | None = None,
    grounding_error: bool = False,
) -> dict:
    steps = [dict(step) for step in (retrieval_steps or []) if isinstance(step, dict)]
    semantic_step = next(
        (step for step in steps if step.get("engine") == SEMANTIC_VERSION),
        None,
    )
    lexical_step = next(
        (step for step in steps if step.get("engine") == "hybrid-lexical-v1"),
        None,
    )
    if grounding_error:
        mode = "grounding_failed"
    elif semantic_step is not None:
        if (
            semantic_step.get("status") == "active"
            and semantic_step.get("semanticEmbedding") is True
        ):
            mode = "detector_lexical_semantic"
        else:
            mode = "lexical_fallback"
    elif semantic_enabled is False:
        mode = "lexical_disabled"
    elif semantic_enabled is True and model_installed is True:
        mode = "detector_lexical_semantic_ready"
    elif semantic_enabled is True and model_installed is False:
        mode = "lexical_fallback"
    else:
        mode = "lexical_only"
    window_count = _safe_count(semantic_step.get("windowCount", 0)) if semantic_step else 0
    candidate_count = _safe_count(semantic_step.get("candidateCount", 0)) if semantic_step else 0
    lexical_count = _safe_count(lexical_step.get("candidateCount", 0)) if lexical_step else 0
    return {
        "mode": mode,
        "semanticEnabled": semantic_enabled if isinstance(semantic_enabled, bool) else None,
        "modelAvailable": model_installed if isinstance(model_installed, bool) else None,
        "engine": SEMANTIC_VERSION if semantic_step is not None else None,
        "windowCount": window_count,
        "candidateCount": candidate_count,
        "lexicalCandidateCount": lexical_count,
        "steps": steps,
    }


def _normalize_retrieval_summary(metadata: dict) -> dict:
    stored = metadata.get("retrievalSummary")
    steps = metadata.get("retrievalSteps")
    if not isinstance(stored, dict):
        return _build_retrieval_summary(
            steps if isinstance(steps, list) else None,
            grounding_error=metadata.get("evidenceContextVersion") is None
            and isinstance(steps, list)
            and any(isinstance(s, dict) and s.get("status") == "failed" for s in steps),
        )
    allowed_modes = {
        "detector_lexical_semantic",
        "detector_lexical_semantic_ready",
        "lexical_fallback",
        "lexical_disabled",
        "lexical_only",
        "grounding_failed",
    }
    mode = stored.get("mode") if stored.get("mode") in allowed_modes else "lexical_only"
    return {
        "mode": mode,
        "semanticEnabled": (
            stored.get("semanticEnabled")
            if isinstance(stored.get("semanticEnabled"), bool)
            else None
        ),
        "modelAvailable": (
            stored.get("modelAvailable")
            if isinstance(stored.get("modelAvailable"), bool)
            else None
        ),
        "engine": stored.get("engine") if isinstance(stored.get("engine"), str) else None,
        "windowCount": _safe_count(stored.get("windowCount")),
        "candidateCount": _safe_count(stored.get("candidateCount")),
        "lexicalCandidateCount": _safe_count(stored.get("lexicalCandidateCount")),
        "steps": [
            dict(s)
            for s in (stored.get("steps") or [])
            if isinstance(s, dict)
        ] if isinstance(stored.get("steps"), list) else [],
    }


def _derive_guard_audit(metadata: dict, allowed_requirement_ids: set[str] | None = None) -> dict:
    stored = metadata.get("guardAudit")
    if isinstance(stored, dict):
        safe_rows = []
        for row in stored.get("interceptions") or []:
            if not isinstance(row, dict):
                continue
            req_id = row.get("requirementId")
            safe_req_id = (
                req_id
                if isinstance(req_id, str)
                and (allowed_requirement_ids is None or req_id in allowed_requirement_ids)
                else None
            )
            raw_reason_code = row.get("reasonCode")
            reason_code = (
                raw_reason_code if isinstance(raw_reason_code, str) else "schema_or_scope"
            )
            action = row.get("action") if isinstance(row.get("action"), str) else "repaired"
            # Strip any legacy free-text fields (rejectedExcerpt / raw reason).
            safe_rows.append(
                {
                    "requirementId": safe_req_id,
                    **(
                        {"phase": row["phase"]}
                        if row.get("phase") in ("analysis", "repair")
                        else {}
                    ),
                    "reasonCode": reason_code,
                    "action": action,
                }
            )
        status = stored.get("status") if isinstance(stored.get("status"), str) else "not_run"
        repaired = bool(stored.get("repaired", False))
        return {
            "status": status,
            "repaired": repaired,
            "interceptionCount": len(safe_rows),
            "interceptions": safe_rows,
        }
    mode = metadata.get("mode")
    repaired = bool(metadata.get("repairUsed", False))
    fallback_used = bool(metadata.get("fallbackUsed", False))
    status = (
        "repaired"
        if mode == "ai_evidence" and repaired
        else "passed"
        if mode == "ai_evidence"
        else "fallback"
        if fallback_used
        else "not_run"
    )
    return {
        "status": status,
        "repaired": repaired,
        "interceptionCount": 0,
        "interceptions": [],
    }


def _retrieval_step_detail(retrieval: dict) -> str:
    if retrieval.get("status") == "visual_excluded_from_rating":
        return "图片及OCR文字不进入代码实践评级；视觉描述单独保存，需对照原图核对"
    if retrieval.get("status") == "excluded_from_personal_rating":
        return (
            f"识别{retrieval.get('referenceFileCount', 0)}个第三方参考文件；"
            "可用于检索与学习建议，不计入个人实践评级"
        )
    if retrieval.get("engine") == SEMANTIC_VERSION:
        return (
            f"本地模型检索{retrieval.get('windowCount', 0)}段项目文档，"
            f"返回{retrieval.get('candidateCount', 0)}条低强度线索；不改变规则分数"
            if retrieval.get("status") == "active"
            else "本地语义模型不可用，已保留词法检索与规则报告"
        )
    if retrieval.get("engine") == "hybrid-lexical-v1":
        return (
            f"规则检测后补充{retrieval.get('candidateCount', 0)}条低强度候选原文；"
            "候选不改变规则分数，需经引用校验与模型判断"
        )
    if retrieval.get("sourceExact"):
        return (
            f"一次补取，{retrieval.get('expandedCount', 0)}条多行原文；"
            f"{retrieval.get('limitedCount', 0)}条仍为局部上下文；未执行上传代码"
        )
    return "上下文核验失败，已保留规则报告"


async def _daily_ai_budget(session: AsyncSession, user_id: UUID) -> tuple[bool, str | None, dict]:
    # Serialize external calls for the same account so concurrent tasks cannot
    # both pass the same daily budget snapshot before either usage row is saved.
    # Serialize this user's model budget without blocking notification FK checks
    # for the same recipient while a provider request is in flight.
    await session.scalar(select(User.id).where(User.id == user_id).with_for_update(key_share=True))
    local_now = datetime.now(timezone(timedelta(hours=8)))
    start_utc = local_now.replace(hour=0, minute=0, second=0, microsecond=0).astimezone(UTC)
    row = (
        await session.execute(
            select(
                # One ledger row per real model request since B-08; a task with
                # several requests still counts as exactly one report.
                func.count(func.distinct(AiUsageLog.analysis_task_id)),
                func.coalesce(func.sum(AiUsageLog.input_tokens), 0),
                func.coalesce(func.sum(AiUsageLog.output_tokens), 0),
            )
            .join(AnalysisTask, AnalysisTask.id == AiUsageLog.analysis_task_id)
            .where(
                AnalysisTask.created_by == user_id,
                AiUsageLog.created_at >= start_utc,
            )
        )
    ).one()
    report_count, input_tokens, output_tokens = map(int, row)
    stats = {
        "reportCount": report_count,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
    }
    if report_count >= settings.ai_daily_report_limit:
        return False, "daily_report_limit", stats
    if (
        input_tokens + settings.ai_per_report_input_token_limit
        > settings.ai_daily_input_token_limit
    ):
        return False, "daily_input_token_limit", stats
    if (
        output_tokens + settings.ai_per_report_output_token_limit
        > settings.ai_daily_output_token_limit
    ):
        return False, "daily_output_token_limit", stats
    return True, None, stats


def _log_interrupted_booking(booking: asyncio.Task) -> None:
    if not booking.cancelled() and booking.exception():
        # Category only: database errors can embed statement parameters.
        logger.warning(
            "ai_usage.interrupted_booking_failed",
            extra={"db_error": type(booking.exception()).__name__},
        )


async def record_interrupted_usage(
    *,
    created_by: UUID,
    task_type: str,
    provider_name: str | None,
    model: str | None,
    usage: object | None,
    snapshot: dict | None = None,
    current_step: str = "请求已取消",
) -> None:
    """Best-effort usage ledger row for a cancelled synchronous AI call.

    A cancelled request is unwound while its own session is still open, but that
    session may hold a cancelled connection. The booking therefore runs in a
    shielded task on an independent session: the provider has already been paid
    for these tokens, so losing the row would under-count the daily budget.

    Nothing is written when the provider reported no tokens, and no booking
    failure may mask the cancellation the caller is re-raising.
    """
    if usage is None:
        return
    if not (usage.input_tokens or usage.output_tokens or usage.cache_hit_tokens):
        return

    async def _book() -> None:
        async with async_session_factory() as session:
            task = AnalysisTask(
                created_by=created_by,
                task_type=task_type,
                status=TaskStatus.FAILED,
                progress=100,
                current_step=current_step,
                completed_at=datetime.now(UTC),
                input_snapshot={
                    **(snapshot or {}),
                    "interrupted": "request_cancelled",
                    "usage": usage.model_dump(),
                },
            )
            session.add(task)
            await session.flush()
            session.add(
                AiUsageLog(
                    analysis_task_id=task.id,
                    model=model or "unknown",
                    input_tokens=usage.input_tokens,
                    output_tokens=usage.output_tokens,
                    cache_hit_tokens=usage.cache_hit_tokens,
                    latency_ms=usage.latency_ms,
                    unit_price_snapshot={"provider": provider_name, "priceVerified": False},
                )
            )
            await session.commit()

    booking = asyncio.create_task(_book())
    try:
        await asyncio.shield(booking)
    except asyncio.CancelledError:
        # A second cancellation arrived while booking. Leave the shielded write
        # running and re-raise: the caller's cancellation must never be swallowed.
        booking.add_done_callback(_log_interrupted_booking)
        raise
    except Exception as exc:  # booking is auxiliary; never replace the original error
        logger.warning(
            "ai_usage.interrupted_booking_failed", extra={"db_error": type(exc).__name__},
        )


async def _shared_budget_display(session: AsyncSession, user_id: UUID) -> dict:
    """Advisory snapshot; atomic physical-request admission makes the decision."""
    budget = SharedBudgetService()
    capacity = await budget.capacity(session, user_id, day=budget.today())
    return {"reportCount": len(capacity.task_ids), "inputTokens": capacity.inputs,
            "outputTokens": capacity.outputs, "admissionMode": "shared_daily_v1",
            "tokenBasis": "capacity_actual_plus_unknown_bounds",
            "knownInputTokens": capacity.known_inputs, "knownOutputTokens": capacity.known_outputs,
            "heldInputBound": capacity.held_inputs, "heldOutputBound": capacity.held_outputs,
            "adjustedInputCapacity": capacity.adjusted_inputs,
            "adjustedOutputCapacity": capacity.adjusted_outputs,
            "unknownReservationCount": capacity.unknown_count}


class AnalysisService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session
        self.analysis = AnalysisRepository(session)

    async def create_match_task(
        self, request: MatchCreate, current_user: User, *, commit: bool = True
    ) -> TaskAccepted:
        await self.session.scalar(select(User).where(User.id == current_user.id).with_for_update())
        materials = await resolve_materials(self.session, request, current_user)
        job = await self.session.scalar(
            select(Job).where(Job.id == request.job_id, Job.status == "published").with_for_update()
        )
        if not job:
            raise AppError("岗位不存在或尚未发布", code=4040, status_code=404)
        requirements = list(
            await self.session.scalars(
                select(JobRequirement)
                .where(JobRequirement.job_id == job.id)
                .order_by(JobRequirement.created_at)
            )
        )
        if not requirements:
            raise AppError("岗位尚未设置能力要求", code=4090, status_code=409)
        pending = list(
            await self.session.scalars(
                select(AnalysisTask).where(
                    AnalysisTask.created_by == current_user.id,
                    AnalysisTask.status.in_([TaskStatus.PENDING, TaskStatus.RUNNING]),
                )
            )
        )
        for existing in pending:
            if existing.task_type == "job_match" and all(
                existing.input_snapshot.get(key) == value
                for key, value in request.model_dump(mode="json", by_alias=True).items()
            ):
                return TaskAccepted(task_id=existing.id, status=existing.status)
        if len(pending) >= 3:
            raise AppError("正在处理的任务较多，请等待完成后再提交", code=4290, status_code=429)
        snapshot = request.model_dump(mode="json", by_alias=True)
        snapshot.update(
            {
                "candidateId": str(current_user.id),
                "candidateName": current_user.display_name,
                "job": {
                    "title": job.title,
                    "category": job.category,
                    "requirements": [
                        {
                            "id": str(r.id),
                            "title": r.raw_text,
                            "skill": r.skill_name,
                            "weight": r.weight,
                            "isRequired": r.is_required,
                        }
                        for r in requirements
                    ],
                },
                "materials": materials.snapshots,
            }
        )
        if request.external_ai_consent and request.use_previous_report:
            from app.services.report_history import select_history_report_id

            snapshot["previousReportId"] = await select_history_report_id(
                self.session, current_user.id, job.id
            )
        from app.services.visual_evidence import visual_attachments

        snapshot["visualClaims"] = await visual_attachments(
            self.session, request.project_version_ids, current_user
        )
        cache_key = _analysis_cache_key(snapshot)
        snapshot["analysisCacheKey"] = cache_key
        cached_rows = await self.session.execute(
            select(AnalysisTask, MatchReport)
            .join(MatchReport, MatchReport.analysis_task_id == AnalysisTask.id)
            .where(
                AnalysisTask.created_by == current_user.id,
                AnalysisTask.status == TaskStatus.COMPLETED,
            )
            .order_by(MatchReport.created_at.desc())
            .limit(20)
        )
        for cached_task, cached_report in cached_rows.all():
            metadata = cached_report.analysis_metadata or {}
            if (
                metadata.get("analysisCacheKey") == cache_key
                and metadata.get("mode") == "ai_evidence"
                and not metadata.get("fallbackUsed")
            ):
                return TaskAccepted(task_id=cached_task.id, status=cached_task.status)
        task = AnalysisTask(
            created_by=current_user.id,
            task_type="job_match",
            input_snapshot=snapshot,
            status=TaskStatus.PENDING,
            progress=0,
            current_step="等待分析真实材料",
        )
        self.session.add(task)
        if commit:
            await self.session.commit()
        else:
            await self.session.flush()
        return TaskAccepted(task_id=task.id, status=task.status)

    async def retry_match(self, task_id: UUID, user: User) -> TaskAccepted:
        # Growth attaches/analyzes under the same user lock. Do not let the
        # generic retry endpoint bypass its explicit reselect-and-save workflow.
        await self.session.scalar(select(User.id).where(User.id == user.id).with_for_update())
        original = await self.session.scalar(
            select(AnalysisTask)
            .where(AnalysisTask.id == task_id, AnalysisTask.created_by == user.id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )
        if not original:
            raise AppError("分析任务不存在或无权访问", code=4041, status_code=404)
        growth = await self.session.scalar(
            select(EvidenceGrowthTask.id).where(EvidenceGrowthTask.analysis_task_id == task_id)
        )
        if original.input_snapshot.get("growthRequiresReselect") or growth:
            raise AppError(
                "补证分析失败记录需保留；请回到补证任务重新核对并保存材料与目标岗位后发起分析",
                code=4099, status_code=409,
            )
        task = await reset_failed_task(self.session, task_id, user)
        if task.task_type != "job_match" or not task.input_snapshot:
            raise AppError("旧任务未保存输入，请重新发起匹配", code=4094, status_code=409)
        await resolve_materials(self.session, MatchCreate.model_validate(task.input_snapshot), user)
        await self.session.commit()
        return TaskAccepted(task_id=task.id, status=task.status)

    async def _authorized_task(self, task_id: UUID, user: User) -> AnalysisTask:
        task = await self.analysis.get_task(task_id)
        if not task or (task.created_by != user.id and user.role is not UserRole.ADMIN):
            raise AppError("分析任务不存在或无权访问", code=4041, status_code=404)
        if task.task_type == "application_verification":
            from app.services.application_verification import ensure_verification_task_access

            await ensure_verification_task_access(self.session, task, user)
        return task

    async def get_task(self, task_id: UUID, user: User) -> AnalysisTaskView:
        task = await self._authorized_task(task_id, user)
        steps = await self.analysis.steps(task_id)
        report = await self.analysis.report_by_task(task_id)
        return AnalysisTaskView(
            id=task.id,
            task_type=task.task_type,
            status=task.status,
            progress=task.progress,
            current_step=task.current_step,
            error_message=task.error_message,
            total_cost_rmb=str(task.total_cost_rmb),
            created_at=task.created_at,
            started_at=task.started_at,
            completed_at=task.completed_at,
            report_id=report.id if report else None,
            result_id=task_result_id(task),
            match_preview=read_match_preview(task, steps, user.id),
            steps=[
                AgentStepView(
                    step=s.step_number,
                    event_type=s.event_type,
                    name=s.name,
                    detail=s.detail,
                    payload=s.payload,
                )
                for s in steps if s.event_type != PREVIEW_EVENT
            ],
        )

    summary = staticmethod(project_report_summary)

    async def _report_page(
        self, user: User, page: int, page_size: int,
        *, q: str | None = None, job_id: UUID | None = None, scope: str = "product",
        view: str = "reports", candidate_id: str | None = None,
        exclude_verification: bool = False,
    ):
        # The count and the page slice share the same ownership predicate, and a
        # caller is clamped to the last available page instead of an empty page.
        # Rank the full owned history first, so a search/page never makes an old
        # report appear to be the latest or leaks another student's report count.
        # A legacy task can own a snapshot whose candidate identity differs.
        # Keep that record available to its existing audit/direct authorization,
        # but never feed it into this student's personal report/skill history.
        ownership = [AnalysisTask.created_by == user.id]
        if exclude_verification:
            # Verification requires an independent access check and is not a personal skill.
            ownership.append(AnalysisTask.task_type != "application_verification")
        if scope != "all":
            ownership.append(MatchReport.candidate_ref == str(user.id))
        if candidate_id is not None:
            ownership.append(MatchReport.candidate_ref == candidate_id)
        version_group = (MatchReport.job_id, MatchReport.candidate_ref)
        newest_first = (MatchReport.created_at.desc(), MatchReport.id.desc())
        history = (
            select(
                MatchReport.id.label("report_id"),
                func.count().over(partition_by=version_group).label("job_count"),
                func.row_number().over(
                    partition_by=version_group, order_by=newest_first,
                ).label("version_order"),
                func.row_number().over(
                    partition_by=MatchReport.job_id,
                    order_by=(
                        (MatchReport.candidate_ref == str(user.id)).desc(),
                        *newest_first,
                    ),
                ).label("job_order"),
            )
            .join(AnalysisTask, AnalysisTask.id == MatchReport.analysis_task_id)
            .where(*ownership)
            .cte("owned_report_history")
        )
        conditions = []
        if scope == "all":
            fixture_ids = set(await self.session.scalars(fixture_job_ids()))
        else:
            fixture_ids = set()
            conditions.append(MatchReport.job_id.not_in(fixture_job_ids()))
            conditions.append(MatchReport.job_id.not_in(retired_demo_job_ids()))
        if q and q.strip():
            conditions.append(MatchReport.job_snapshot["title"].as_string().icontains(
                q.strip(), autoescape=True,
            ))
        if job_id is not None:
            conditions.append(MatchReport.job_id == job_id)
        if view == "jobs":
            conditions.append(history.c.job_order == 1)
        total = await self.session.scalar(
            select(func.count())
            .select_from(MatchReport)
            .join(history, history.c.report_id == MatchReport.id)
            .where(*conditions)
        )
        page = min(page, max(1, (total + page_size - 1) // page_size))
        rows = (
            await self.session.execute(
                select(MatchReport, history.c.job_count, history.c.version_order)
                .join(history, history.c.report_id == MatchReport.id)
                .where(*conditions)
                .order_by(MatchReport.created_at.desc(), MatchReport.id.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
                # The list projection reads the identity, job snapshot, materials and
                # summary only. Gap payloads are large JSON lists used by the report
                # detail path, so they are fetched there instead of for every row.
                .options(defer(MatchReport.gaps), defer(MatchReport.claimed_only))
            )
        ).all()
        return rows, total, page, fixture_ids

    async def list_reports(
        self, user: User, page: int = 1, page_size: int = 20,
        *, q: str | None = None, job_id: UUID | None = None, scope: str = "product",
        view: str = "reports", candidate_id: str | None = None,
    ):
        rows, total, page, fixture_ids = await self._report_page(
            user, page, page_size, q=q, job_id=job_id, scope=scope,
            view=view, candidate_id=candidate_id,
        )
        verdict_counts = await self._verdict_counts([row.id for row, _count, _order in rows])
        return PaginatedData(
            items=[MatchReportHistorySummary(
                **self.summary(row).model_dump(),
                materials=row.materials_snapshot,
                record_provenance="test_fixture" if row.job_id in fixture_ids else None,
                job_report_count=count,
                is_latest_for_job=order == 1,
                verdict_counts=verdict_counts.get(row.id),
            ) for row, count, order in rows],
            total=total,
            page=page,
            page_size=page_size,
        )

    async def skill_panorama(
        self, user: User, page: int, page_size: int,
    ) -> PaginatedData[SkillPanoramaReport]:
        if user.role is not UserRole.STUDENT:
            raise AppError("仅求职者可查看技能全景", code=4030, status_code=403)
        rows, total, page, _ = await self._report_page(
            user, page, page_size, exclude_verification=True,
        )
        reports = {
            report.id: SkillPanoramaReport(
                **self.summary(report).model_dump(),
                materials=report.materials_snapshot,
                job_report_count=count,
                is_latest_for_job=order == 1,
                review_revision=report.version,
                items=[],
            ) for report, count, order in rows
        }
        if reports:
            # Keep the review revision and confirmations in one read. Select just the
            # saved skill and title, never the source text or the live job definition.
            items = await self.session.execute(
                select(
                    MatchReport.id, MatchReport.version, MatchItem.requirement_id,
                    MatchItem.evidence_snapshot["requirementTitle"].as_string(),
                    MatchItem.evidence_snapshot["skill"].as_string(),
                    MatchItem.verdict, SkillEvidence.confirmation_status,
                )
                .outerjoin(MatchItem, MatchItem.report_id == MatchReport.id)
                .outerjoin(SkillEvidence, and_(
                    SkillEvidence.id == MatchItem.evidence_id,
                    SkillEvidence.analysis_task_id == MatchReport.analysis_task_id,
                ))
                .where(MatchReport.id.in_(reports.keys()))
                .order_by(MatchReport.id, MatchItem.created_at)
            )
            for report_id, revision, requirement_id, title, skill, verdict, status in items:
                report = reports[report_id]
                report.review_revision = revision
                if requirement_id is not None:
                    report.items.append(SkillPanoramaItem(
                        requirement_id=requirement_id, requirement_title=title or "",
                        skill=skill or "", verdict=verdict, confirmation_status=status,
                    ))
        return PaginatedData(
            items=list(reports.values()), total=total, page=page, page_size=page_size,
        )

    async def _verdict_counts(
        self, report_ids: list[UUID],
    ) -> dict[UUID, MatchReportVerdictCounts]:
        """Verdict tallies for a whole page in one ``GROUP BY``.

        One query regardless of page size: a per-report count would turn a page
        of 20 reports into 21 round trips on the list hot path.
        """
        if not report_ids:
            return {}
        rows = await self.session.execute(
            select(MatchItem.report_id, MatchItem.verdict, func.count())
            .where(MatchItem.report_id.in_(report_ids))
            .group_by(MatchItem.report_id, MatchItem.verdict)
        )
        tallies: dict[UUID, dict[str, int]] = {}
        for report_id, verdict, count in rows.all():
            tallies.setdefault(report_id, {})[verdict] = int(count)
        return {
            report_id: MatchReportVerdictCounts(
                supported=counts.get("supported", 0),
                partial=counts.get("partial", 0),
                claimed_only=counts.get("claimed_only", 0),
                gap=counts.get("gap", 0),
                unsupported=counts.get("unsupported", 0),
                total=sum(counts.values()),
            )
            for report_id, counts in tallies.items()
        }

    async def get_locked_report(
        self, report_id: UUID, user: User, *, write=False, product=False,
    ) -> MatchReport:
        # Scope authorization before locking; only the report is a lock target.
        # Shared reads keep report comparisons from acquiring opposite exclusive
        # locks, while review writes exclude readers through their transaction.
        query = (
            select(MatchReport)
            .join(AnalysisTask, AnalysisTask.id == MatchReport.analysis_task_id)
            .where(MatchReport.id == report_id)
        )
        if user.role is not UserRole.ADMIN:
            query = query.where(AnalysisTask.created_by == user.id)
        if product:
            query = query.where(MatchReport.job_id.not_in(fixture_job_ids()))
            if user.role is UserRole.STUDENT:
                query = query.where(MatchReport.candidate_ref == str(user.id))
        report = await self.session.scalar(
            query.with_for_update(read=not write, of=MatchReport)
            .execution_options(populate_existing=True)
        )
        if not report:
            raise AppError("匹配报告不存在或无权访问", code=4042, status_code=404)
        await self._authorized_task(report.analysis_task_id, user)
        return report

    async def get_report(
        self, report_id: UUID, user: User, *, product=False,
    ) -> MatchReportView:
        # Do not commit here: a consent caller must hold this shared lock until
        # its fixed snapshot and Application are committed together.
        report = await self.get_locked_report(report_id, user, product=product)
        items = await self.analysis.report_items(report.id)
        evidence_ids = [item.evidence_id for item in items if item.evidence_id]
        evidence_by_id = {
            row.id: row
            for row in await self.session.scalars(
                select(SkillEvidence).where(SkillEvidence.id.in_(evidence_ids))
                .execution_options(populate_existing=True)
            )
        }
        item_views = [
            project_report_item(item, evidence_by_id.get(item.evidence_id)) for item in items
        ]
        metadata = report.analysis_metadata or {}
        return MatchReportView(
            **self.summary(report).model_dump(),
            review_revision=report.version,
            materials=report.materials_snapshot,
            gaps=report.gaps,
            claimed_only=report.claimed_only,
            items=item_views,
            ai_usage=metadata.get("usage"),
            ai_tool_calls=metadata.get("modelToolCalls") or [],
            ai_process={
                key: value if isinstance(value, str) else None
                for key in (
                    "planningSkippedReason", "skippedReason", "fallbackReason", "failureStage",
                )
                for value in [metadata.get(key)]
            },
            retrieval_summary=_normalize_retrieval_summary(metadata),
            guard_audit=_derive_guard_audit(
                metadata,
                allowed_requirement_ids={str(item.requirement_id) for item in items},
            ),
            action_plan=build_action_plan(item_views),
            visual_claims=metadata.get("visualClaims", []),
        )

    async def review_evidence(
        self,
        report_id: UUID,
        requirement_id: UUID,
        payload: EvidenceReviewUpdate,
        user: User,
    ) -> MatchItemView:
        report = await self.get_locked_report(report_id, user, write=True)
        item = await self.session.scalar(
            select(MatchItem).where(
                MatchItem.report_id == report_id,
                MatchItem.requirement_id == requirement_id,
            )
        )
        if not item:
            raise AppError("报告要求项不存在", code=4047, status_code=404)
        if not item.evidence_id:
            raise AppError("该要求项没有可复核的材料证据", code=4096, status_code=409)
        evidence = await self.session.scalar(
            select(SkillEvidence).where(SkillEvidence.id == item.evidence_id)
            .execution_options(populate_existing=True)
        )
        if not evidence or evidence.analysis_task_id != report.analysis_task_id:
            raise AppError("证据记录不存在", code=4048, status_code=404)
        if payload.status == ConfirmationStatus.PENDING:
            evidence.confirmed_by = None
            evidence.confirmed_at = None
        else:
            evidence.confirmed_by = user.id
            evidence.confirmed_at = datetime.now(UTC)
        evidence.confirmation_status = payload.status
        evidence.reviewer_note = payload.note or None
        report.version += 1
        result = project_report_item(item, evidence)
        await self.session.commit()
        return result


async def _skill_id(session: AsyncSession, name: str) -> UUID:
    name = canonical_skill(name) or name
    insert = pg_insert if session.get_bind().dialect.name == "postgresql" else sqlite_insert
    await session.execute(
        insert(Skill).values(name=name).on_conflict_do_nothing(index_elements=["name"])
    )
    return await session.scalar(select(Skill.id).where(Skill.name == name))


async def execute_match_task(task_id: UUID) -> None:
    async with async_session_factory() as session:
        token = await claim_task(session, task_id, step="读取已上传的材料版本")
        if not token:
            return
        heartbeat = asyncio.create_task(heartbeat_task(task_id, token, async_session_factory))
        ledger = _DurableMatchingLedger()
        try:
            task = await session.get(AnalysisTask, task_id)
            snapshot = task.input_snapshot
            user = await session.get(User, task.created_by)
            if not user or not user.is_active:
                raise AppError("账号不可用", code=4032)
            materials = await resolve_materials(session, MatchCreate.model_validate(snapshot), user)
            requirements = [
                RequirementInput(UUID(r["id"]), r["title"], r["skill"], r["weight"])
                for r in snapshot["job"]["requirements"]
            ]
            if not await update_task_progress(
                session,
                task_id,
                token,
                progress=25,
                step="正在读取材料并检索候选证据",
            ):
                return
            result = await run_isolated(
                analyze_materials, requirements, materials, settings.storage_base_dir
            )
            await _authorize_matching_snapshot(session, task_id, task.created_by, token, snapshot)
            await stage_match_preview(session, task, result, materials)
            if not await update_task_progress(
                session,
                task_id,
                token,
                progress=55,
                step="规则证据已生成，正在准备受控模型输入",
            ):
                return

            model_progress_value = 55

            async def model_progress(message: str) -> None:
                nonlocal model_progress_value
                requested_progress = (
                    62
                    if message.startswith("等待")
                    else 76
                    if "定向修正" in message
                    else 70
                    if "有限重试" in message
                    else 66
                )
                model_progress_value = max(model_progress_value, requested_progress)
                await update_task_progress(
                    session,
                    task_id,
                    token,
                    progress=model_progress_value,
                    step=message,
                )

            external_allowed = True
            external_skip_reason = None
            budget_stats = {"reportCount": 0, "inputTokens": 0, "outputTokens": 0}
            if settings.ai_external_enabled and settings.ai_provider != "mock":
                if not snapshot.get("externalAiConsent", False):
                    external_allowed = False
                    external_skip_reason = "consent_not_granted"
                else:
                    budget_stats = await _shared_budget_display(session, task.created_by)
            from app.services.report_history import prepare_history_tool

            history_loader = None
            if (external_allowed and snapshot.get("externalAiConsent", False)
                    and snapshot.get("usePreviousReport", False)):
                history_loader = await prepare_history_tool(
                    session,
                    task,
                    snapshot["job"]["requirements"],
                    session_factory=async_session_factory,
                )
            # The budget check locks the creator row inside this session.
            # Release the main session and its authorization transaction before
            # any external HTTP: the model call must never run while this
            # worker holds a borrowed database transaction open.
            await session.commit()
            observer_factory = _matching_observer_factory(
                async_session_factory, task_id, task.created_by, token, snapshot, ledger
            )
            workflow = await run_evidence_workflow(
                result,
                progress=model_progress,
                external_allowed=external_allowed,
                external_skip_reason=external_skip_reason,
                **({"history_loader": history_loader} if history_loader else {}),
                durable_observer_factory=observer_factory,
            )
            durable_summary = None
            if ledger.installed:
                try:
                    await _settle_durable_receipts(ledger)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    logger.exception(
                        "Durable receipt settlement failed for task %s; "
                        "known usage may stay unbooked for reconciliation",
                        task_id,
                    )
                durable_summary = await ledger.active_service.summary()
            if workflow.retrieval_result is not None:
                result = workflow.retrieval_result
            if workflow.analysis:
                result = replace(result, summary=workflow.analysis.summary)
            await _authorize_matching_snapshot(session, task_id, task.created_by, token, snapshot)
            await stage_match_preview(session, task, result, materials, workflow)
            if not await update_task_progress(
                session,
                task_id,
                token,
                progress=85,
                step=(
                    "模型引用已校验，正在保存报告"
                    if workflow.analysis
                    else (
                        "本报告 AI 输入用量不足，正在保存规则报告"
                        if workflow.fallback_reason == "input_token_limit"
                        else "本报告 AI 输出用量不足，正在保存规则报告"
                        if workflow.fallback_reason == "output_token_limit"
                        else "外部模型不可用，正在保存规则报告"
                        if workflow.fallback_used
                        else "正在保存规则报告"
                    )
                ),
            ):
                return
            ai_by_requirement = (
                {item.requirement_id: item for item in workflow.analysis.items}
                if workflow.analysis
                else {}
            )
            context_by_requirement = {
                context.requirement_id: context for context in workflow.contexts
            }
            usage_record = (
                workflow.analysis.usage if workflow.analysis else workflow.attempted_usage
            )
            usage = usage_record.model_dump() if usage_record else None
            if durable_summary is not None:
                # Durable receipts replace in-memory sums for display. With no
                # trusted receipt there is no usage view at all — never a
                # fabricated zero total for an ambiguous physical request.
                usage = (
                    {
                        "input_tokens": durable_summary["inputTokens"],
                        "output_tokens": durable_summary["outputTokens"],
                        "cache_hit_tokens": durable_summary["cacheHitTokens"],
                        "latency_ms": durable_summary["latencyMs"],
                    }
                    if durable_summary["trustedReceiptCount"]
                    else None
                )
            analysis_metadata = {
                "mode": "ai_evidence" if workflow.analysis else "rules",
                "provider": workflow.provider if workflow.provider != "rules" else None,
                "model": workflow.model,
                "fallbackUsed": workflow.fallback_used,
                "fallbackReason": workflow.fallback_reason,
                "skippedReason": workflow.skipped_reason,
                "failureStage": workflow.failure_stage,
                "failureType": workflow.failure_type,
                "inputBudgetStop": workflow.input_budget_stop,
                "inputPreflights": list(workflow.input_preflights),
                "repairUsed": workflow.repaired,
                "requestCount": workflow.request_count,
                "planningSkippedReason": workflow.planning_skipped_reason,
                "jsonRepairCount": workflow.json_repair_count,
                "modelRequirementCount": workflow.model_requirement_count,
                "providerFinishReason": workflow.provider_finish_reason,
                "citationValidation": "passed" if workflow.analysis else "not_run",
                "guardAudit": {
                    "status": (
                        "repaired"
                        if workflow.analysis
                        and (workflow.repaired or workflow.guard_interceptions)
                        else "passed"
                        if workflow.analysis
                        else "blocked_fallback"
                        if workflow.fallback_used and workflow.guard_interceptions
                        else "fallback"
                        if workflow.fallback_used
                        else "not_run"
                    ),
                    "repaired": bool(workflow.repaired),
                    "interceptionCount": len(workflow.guard_interceptions),
                    "interceptions": list(workflow.guard_interceptions),
                },
                "usage": usage,
                "evidenceContextVersion": (
                    None if result.grounding_error else "source-context-v8-actionable-evidence-gaps"
                ),
                "retrievalSteps": result.retrieval_steps,
                "retrievalSummary": _build_retrieval_summary(
                    result.retrieval_steps,
                    semantic_enabled=settings.semantic_retrieval_enabled,
                    model_installed=model_available(settings.semantic_model_cache_dir),
                    grounding_error=result.grounding_error,
                ),
                "modelToolCalls": list(workflow.tool_calls),
                "promptVersion": EVIDENCE_PROMPT_VERSION,
                "analysisCacheKey": snapshot.get("analysisCacheKey"),
                "dailyBudgetBeforeRun": budget_stats,
                "visualClaims": snapshot.get("visualClaims", []),
                "privacy": {
                    "externalAiConsent": bool(snapshot.get("externalAiConsent", False)),
                    "directIdentifierRedaction": "email-phone-id-name-label-v2-python-annotations",
                    "candidateIdentitySent": False,
                    "rawFilesSent": False,
                },
            }
            if durable_summary is not None:
                # Durable accounting mode: report usage facts come from the
                # persisted attempt summary, and the legacy aggregate write
                # below stays off so the ledger stays the single source.
                analysis_metadata["usageKnown"] = durable_summary["usageKnown"]
                analysis_metadata["usageBooked"] = durable_summary["usageBooked"]
                analysis_metadata["attemptSummary"] = durable_summary
                # Logical workflow calls include rejected admission and omit
                # physical retries. Durable reports count persisted send intents;
                # an intent without a receipt remains ambiguous, never known zero.
                analysis_metadata["requestCount"] = durable_summary["intentCount"]
                # Fees are already settled independently. Fresh authorization
                # can prevent publication without erasing a physical receipt.
                await _authorize_matching_snapshot(
                    session, task_id, task.created_by, token, snapshot,
                )
            if not await finish_task(session, task_id, token, step="材料支持度报告已生成"):
                await session.rollback()
                return
            await discard_match_preview(session, task_id)
            report = MatchReport(
                analysis_task_id=task_id,
                job_id=UUID(snapshot["jobId"]),
                candidate_ref=snapshot["candidateId"],
                candidate_name=snapshot["candidateName"],
                job_snapshot=snapshot["job"],
                materials_snapshot=materials.snapshots,
                analysis_metadata=analysis_metadata,
                overall_score=result.overall_score,
                summary=result.summary,
                gaps=result.gaps,
                claimed_only=result.claimed_only,
            )
            session.add(report)
            await session.flush()
            if usage_record and durable_summary is None:
                # Legacy accounting path only. Durable mode books each trusted
                # physical request through its attempt service instead.
                session.add(
                    AiUsageLog(
                        analysis_task_id=task_id,
                        model=workflow.model or "unknown",
                        input_tokens=usage_record.input_tokens,
                        output_tokens=usage_record.output_tokens,
                        cache_hit_tokens=usage_record.cache_hit_tokens,
                        unit_price_snapshot={
                            "provider": workflow.provider,
                            "costCalculated": False,
                        },
                        cost_rmb=Decimal("0"),
                        latency_ms=usage_record.latency_ms,
                    )
                )
            file_map = {file["path"]: file for file in materials.files}
            # Acquire shared skill keys in a stable order across concurrent reports.
            skill_ids = {}
            for name in sorted(
                {
                    canonical_skill(item.skill) or item.skill
                    for item in result.items
                    if item.evidence_list
                }
            ):
                skill_ids[name] = await _skill_id(session, name)
            for item in result.items:
                requirement_key = str(item.requirement_id)
                ai_item = ai_by_requirement.get(requirement_key)
                context = context_by_requirement.get(requirement_key)
                evidence_list = []
                strongest_id = None
                for index, evidence in enumerate(item.evidence_list[:12]):
                    file = file_map[evidence.file_path]
                    source = EvidenceSource(
                        project_file_id=UUID(file["id"]),
                        content_hash=file["hash"],
                        locator={"lineStart": evidence.line_start, "lineEnd": evidence.line_end},
                        excerpt=evidence.snippet,
                        source_version=file["versionNumber"],
                    )
                    session.add(source)
                    await session.flush()
                    record = SkillEvidence(
                        analysis_task_id=task_id,
                        skill_id=skill_ids[canonical_skill(item.skill) or item.skill],
                        evidence_source_id=source.id,
                        confidence=(
                            item.rule_base_score
                            if evidence.provenance == "portfolio"
                            and evidence.evidence_type not in CANDIDATE_TYPES
                            else 0
                        ),
                        verification_status=VerificationStatus.INFERRED,
                    )
                    session.add(record)
                    await session.flush()
                    if (
                        index == 0
                        and item.evidence is not None
                        and evidence.provenance == "portfolio"
                    ):
                        strongest_id = record.id
                    evidence_list.append(
                        {
                            **asdict(evidence),
                            "citation_id": citation_for_source(context, evidence),
                            "content_hash": file["hash"],
                            "project_file_id": file["id"],
                            "project_version_id": file["versionId"],
                            "source_id": str(source.id),
                        }
                    )
                narrative = (
                    build_rule_narrative(evidence_list, result.retrieval_sources)
                    if not ai_item and not result.grounding_error else None
                )
                if narrative and item.verdict == "partial":
                    # Keep the unmet condition visible alongside source observations.
                    narrative["reason"] = (item.explanation + " " + narrative["reason"])[:2200]
                session.add(
                    MatchItem(
                        report_id=report.id,
                        requirement_id=item.requirement_id,
                        evidence_id=strongest_id,
                        ai_confidence=ai_item.confidence if ai_item else None,
                        rule_base_score=item.rule_base_score,
                        weight=item.weight,
                        final_score=item.final_score,
                        verdict=item.verdict,
                        explanation=narrative["reason"] if narrative else item.explanation,
                        formula_version=item.formula_version,
                        evidence_snapshot={
                            "ruleClassificationVersion": EVIDENCE_LEVEL_VERSION,
                            "requirementTitle": item.requirement_title,
                            "skill": item.skill,
                            "claimed": item.claimed,
                            "claimText": item.claim_text,
                            "evidence": evidence_list[0] if strongest_id else None,
                            "evidenceList": evidence_list,
                            "ruleNarrative": narrative,
                            "ai": {
                                "status": (
                                    "validated"
                                    if ai_item
                                    else "fallback"
                                    if workflow.fallback_used
                                    else "not_used"
                                ),
                                "explanation": ai_item.explanation if ai_item else None,
                                "citationIds": ai_item.citation_ids if ai_item else [],
                                "informationGap": (ai_item.information_gap if ai_item else None),
                                "suggestion": ai_item.suggestion if ai_item else None,
                                "taskPlan": (
                                    {
                                        "deliverable": ai_item.task_plan.deliverable,
                                        "steps": ai_item.task_plan.steps,
                                        "acceptanceChecks": ai_item.task_plan.acceptance_checks,
                                    }
                                    if ai_item and ai_item.task_plan else None
                                ),
                                "rating": (
                                    ai_item.rating.model_dump()
                                    if ai_item and ai_item.rating
                                    else None
                                ),
                                "ratingRubric": context.rating_rubric if context else None,
                                "fileSourceCoverage": [
                                    coverage.model_dump()
                                    for coverage in context.file_source_coverage
                                ] if context else [],
                                "functionSourceCoverage": [
                                    coverage.model_dump()
                                    for coverage in context.function_source_coverage
                                ] if context else [],
                            },
                        },
                    )
                )
            evidence_count = sum(len(item.evidence_list) for item in result.items)
            # An unknown durable request displays no total instead of a fake zero.
            absent_usage = None if durable_summary is not None else 0
            step_rows = [
                (
                    "核对材料版本",
                    f"读取{len(materials.snapshots)}份所选材料，报告固定到所选版本",
                    {"materialCount": len(materials.snapshots)},
                ),
                (
                    "检索候选证据",
                    f"静态检查{len(materials.files)}个文件，找到{evidence_count}条候选证据",
                    {
                        "fileCount": len(materials.files),
                        "evidenceCount": evidence_count,
                        "contextRetrieval": result.retrieval_steps,
                    },
                ),
                (
                    "计算材料支持度",
                    f"使用{FORMULA_VERSION}规则；未支持的能力不参与评分",
                    {"engine": "rules", "formulaVersion": FORMULA_VERSION},
                ),
                (
                    "模型证据分析",
                    (
                        f"{workflow.model}完成{len(ai_by_requirement)}项解释"
                        if workflow.analysis
                        else (
                            "没有可用的模型证据上下文，已跳过外部分析；"
                            "不代表材料中完全没有相关实现"
                        )
                        if workflow.skipped_reason == "no_evidence"
                        else "已达到当天 AI 用量上限，已保留本地规则报告"
                        if workflow.skipped_reason
                        in {
                            "daily_report_limit",
                            "daily_input_token_limit",
                            "daily_output_token_limit",
                        }
                        else "未获得外部 AI 授权，已保留本地规则报告"
                        if workflow.skipped_reason == "consent_not_granted"
                        else "模型服务繁忙，已保留本地规则报告"
                        if workflow.fallback_reason == "provider_busy"
                        else "本报告 AI 输入用量不足，已保留本地规则报告"
                        if workflow.fallback_reason == "input_token_limit"
                        else "本报告 AI 输出用量不足，已保留本地规则报告"
                        if workflow.fallback_reason == "output_token_limit"
                        else "外部模型不可用，已回退本地规则"
                        if workflow.fallback_used
                        else "外部模型未启用"
                    ),
                    {
                        "provider": workflow.provider,
                        "promptVersion": EVIDENCE_PROMPT_VERSION,
                        "model": workflow.model,
                        "fallbackUsed": workflow.fallback_used,
                        "fallbackReason": workflow.fallback_reason,
                        "failureStage": workflow.failure_stage,
                        "failureType": workflow.failure_type,
                        "inputBudgetStop": workflow.input_budget_stop,
                        "inputPreflights": list(workflow.input_preflights),
                        "skippedReason": workflow.skipped_reason,
                        "repairUsed": workflow.repaired,
                        "requestCount": analysis_metadata["requestCount"],
                        "planningSkippedReason": workflow.planning_skipped_reason,
                        "jsonRepairCount": workflow.json_repair_count,
                        "modelRequirementCount": workflow.model_requirement_count,
                        "providerFinishReason": workflow.provider_finish_reason,
                        "modelToolCalls": list(workflow.tool_calls),
                        "inputTokens": usage["input_tokens"] if usage else absent_usage,
                        "outputTokens": usage["output_tokens"] if usage else absent_usage,
                        "latencyMs": usage["latency_ms"] if usage else absent_usage,
                    },
                ),
                (
                    "校验模型引用",
                    (
                        "要求编号与引用编号全部通过白名单校验"
                        if workflow.analysis
                        else "未采信模型输出，规则证据保持不变"
                    ),
                    {
                        "validation": analysis_metadata["citationValidation"],
                        "acceptedCitationCount": sum(
                            len(item.citation_ids) for item in ai_by_requirement.values()
                        ),
                    },
                ),
                (
                    "保存可追溯报告",
                    "保存材料版本、文件行号、证据哈希、模型解释与降级状态",
                    {"mode": analysis_metadata["mode"]},
                ),
            ]
            for retrieval in reversed(result.retrieval_steps):
                step_rows.insert(
                    2,
                    (
                        retrieval["name"],
                        _retrieval_step_detail(retrieval),
                        retrieval,
                    ),
                )
            for number, (name, detail, payload) in enumerate(step_rows, 1):
                session.add(
                    AgentStep(
                        analysis_task_id=task_id,
                        step_number=number,
                        event_type="tool.completed",
                        name=name,
                        detail=detail,
                        payload=payload,
                    )
                )
            await session.commit()
        except asyncio.CancelledError:
            # Cancellation still settles what the durable receipts already saw.
            # If teardown races the bounded booking, it keeps running detached
            # and its outcome is logged by the done callback.
            await session.rollback()
            if ledger.installed:
                try:
                    with suppress(asyncio.CancelledError):
                        await _settle_durable_receipts(ledger)
                except Exception:
                    logger.exception(
                        "Durable receipt settlement failed after cancellation for task %s; "
                        "preserving cancellation and recoverable receipt facts",
                        task_id,
                    )
            raise
        except Exception as exc:
            await session.rollback()
            logger.exception("Match task failed: %s", task_id)
            if ledger.installed:
                try:
                    await _settle_durable_receipts(ledger)
                except Exception:
                    logger.exception(
                        "Durable receipt settlement failed for failed task %s; "
                        "known usage may stay unbooked for reconciliation",
                        task_id,
                    )
            message = (
                exc.message if isinstance(exc, AppError) else "分析失败，请稍后重试或重新上传材料"
            )
            if await finish_task(
                session,
                task_id,
                token,
                status=TaskStatus.FAILED,
                step="分析失败",
                error_message=message,
            ):
                await discard_match_preview(session, task_id)
                await session.commit()
            else:
                await session.rollback()
        finally:
            heartbeat.cancel()
            with suppress(asyncio.CancelledError):
                await heartbeat


def task_result_id(task: AnalysisTask) -> UUID | None:
    """Business result handle a finished task exposes to its client.

    Async flows (career plans) finish an envelope task whose snapshot points at
    the persisted result, so the client can call the ordinary detail endpoint
    after ``task.completed`` instead of scanning history. A malformed stored
    value must degrade to "no result" rather than break the task view.
    """
    raw = (task.input_snapshot or {}).get("resultId")
    if not raw:
        return None
    try:
        return UUID(str(raw))
    except (TypeError, ValueError):
        return None


def format_sse_event(
    event_type: str,
    data: dict,
    *,
    event_id: int | None = None,
    retry_ms: int | None = None,
) -> str:
    """Render one Server-Sent-Event frame.

    ``id`` and ``retry`` trail the ``data`` line on purpose: field order inside a
    frame is irrelevant to SSE clients (EventSource applies its id/retry buffers
    when the frame is dispatched), and keeping ``event``/``data`` first keeps
    existing log readers and chunk parsers stable.
    """
    lines = [f"event: {event_type}", f"data: {json.dumps(data, ensure_ascii=False)}"]
    if event_id is not None:
        lines.append(f"id: {event_id}")
    if retry_ms is not None:
        lines.append(f"retry: {retry_ms}")
    return "\n".join(lines) + "\n\n"
