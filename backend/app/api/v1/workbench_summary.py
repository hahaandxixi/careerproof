"""Read-only student overview. Use the saved report, never the current job."""

import json
import re
from itertools import zip_longest
from uuid import UUID

from pydantic import Field, ValidationError
from sqlalchemy import and_, case, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError
from app.models.analysis import AnalysisTask, MatchItem, MatchReport, SkillEvidence
from app.models.enums import ConfirmationStatus, UserRole
from app.models.identity import User
from app.schemas.analysis import MatchItemView, ReportMaterial
from app.schemas.common import APIModel
from app.services.report_presentation import project_report_item
from app.tools.fixture_provenance import fixture_job_ids, retired_demo_job_ids


class WorkbenchTarget(APIModel):
    report_id: UUID
    job_id: UUID
    job_title: str
    requirement_id: UUID


class WorkbenchGap(WorkbenchTarget):
    title: str
    skill: str
    hint: str
    related: list[WorkbenchTarget] = Field(default_factory=list)


class WorkbenchSummary(APIModel):
    report_count: int
    job_count: int
    gap_count: int
    preview: list[WorkbenchGap]


def _hint(item: MatchItemView, context: str | None, fallback: bool | None) -> str:
    # Same adoption checks as validatedGrowthAdvice. Never send snippets or
    # unadopted advice to the overview to make this decision in the browser.
    citations = item.ai_citation_ids
    allowed = {e.citation_id for e in item.evidence_list if e.citation_id}
    if (
        not fallback and re.match(r"^source-context-v(?:[2-9]|\d{2,})(?:-|$)", context or "")
        and item.ai_status == "validated" and not item.ai_suggestion_redundant
        and item.ai_suggestion and len(item.ai_suggestion.encode("utf-16-le")) <= 2000
        and len(set(citations)) == len(citations) and set(citations) <= allowed
        and (item.verdict != "partial" or not item.evidence_list or citations)
    ):
        return item.ai_information_gap or item.evidence_level_gap or "请核对本要求未证实的部分。"
    return item.evidence_level_gap


def _shared_gap_key(item: MatchItemView, materials: list, hint: str) -> tuple | None:
    """Compare only this student's saved inputs. Incomplete old sources stay separate."""
    try:
        pinned = [ReportMaterial.model_validate(value) for value in materials]
    except ValidationError:
        return None
    sources = item.evidence_list or ([item.evidence] if item.evidence else [])
    projects = {value.id for value in pinned if value.kind == "project"}
    if not sources or not item.requirement_title or not item.skill or any(
        src.project_version_id not in projects or not src.project_file_id or not src.content_hash
        or src.line_start < 1 or src.line_end < src.line_start for src in sources
    ):
        return None
    versions = frozenset(
        (v.kind, v.id, v.version_number, v.content_hash, v.material_role) for v in pinned
    )
    # Citation and source ids can be local to one analysis. Compare the pinned file and lines.
    references = frozenset(
        (src.project_version_id, src.project_file_id, src.file_path, src.line_start,
         src.line_end, src.content_hash, src.provenance) for src in sources
    )
    # Only normalize the introductory verb before the same named skill.
    title = " ".join(item.requirement_title.split())
    if title.startswith("使用 " + item.skill):
        title = title.removeprefix("使")
    return (
        versions, references, item.skill, title, item.verdict,
        json.dumps(item.rating_criteria, sort_keys=True), hint, item.ai_suggestion,
        item.ai_information_gap, item.evidence_level_gap,
        item.ai_task_plan.model_dump_json() if item.ai_task_plan else None,
    )


def _summary_query(user_id: UUID):
    # Match list_reports(scope="product", view="jobs") before counting gaps.
    history = (
        select(
            MatchReport.id, MatchReport.created_at, AnalysisTask.task_type,
            func.count().over(partition_by=MatchReport.job_id).label("versions"),
            func.row_number().over(
                partition_by=MatchReport.job_id,
                order_by=(MatchReport.created_at.desc(), MatchReport.id.desc()),
            ).label("position"),
        )
        .join(AnalysisTask, AnalysisTask.id == MatchReport.analysis_task_id)
        .where(
            AnalysisTask.created_by == user_id, MatchReport.candidate_ref == str(user_id),
            MatchReport.job_id.not_in(fixture_job_ids()),
            MatchReport.job_id.not_in(retired_demo_job_ids()),
        ).cte("history")
    )
    # Keep the original verdict total. Only the preview excludes reviewed items.
    eligible = and_(
        # Verification has its own access check and is never a personal preview.
        history.c.task_type != "application_verification",
        or_(
            SkillEvidence.confirmation_status.is_(None),
            SkillEvidence.confirmation_status.not_in(
                (ConfirmationStatus.REJECTED, ConfirmationStatus.CORRECTED)
            ),
        ),
    )
    gaps = (
        select(
            MatchItem.report_id, MatchItem.id,
            case((eligible, MatchItem.id)).label("eligible_id"),
        )
        .join(history, history.c.id == MatchItem.report_id)
        .outerjoin(SkillEvidence, SkillEvidence.id == MatchItem.evidence_id)
        .where(history.c.position == 1, MatchItem.verdict.in_(("partial", "gap", "claimed_only")))
        .cte("gaps")
    )
    # A third eligible job can fill the second slot if both top reminders coincide.
    # Keep this bounded and calculate totals before the preview limit.
    chosen = (
        select(
            history.c.id, history.c.created_at,
            func.sum(history.c.versions).over().label("reports"),
            func.count().over().label("jobs"),
            func.sum(func.count(gaps.c.id)).over().label("gap_count"),
        )
        .outerjoin(gaps, gaps.c.report_id == history.c.id)
        .where(history.c.position == 1)
        .group_by(history.c.id, history.c.created_at, history.c.versions)
        .order_by(
            (func.count(gaps.c.eligible_id) > 0).desc(),
            history.c.created_at.desc(), history.c.id.desc(),
        ).limit(3).cte("chosen")
    )
    return (
        select(
            chosen.c.reports, chosen.c.jobs, chosen.c.gap_count,
            MatchReport.job_id, MatchReport.job_snapshot["title"].as_string(),
            MatchReport.analysis_metadata["evidenceContextVersion"].as_string(),
            MatchReport.analysis_metadata["fallbackUsed"].as_boolean(),
            MatchReport.materials_snapshot, MatchItem, SkillEvidence,
        )
        .select_from(chosen).join(MatchReport, MatchReport.id == chosen.c.id)
        .outerjoin(gaps, and_(gaps.c.report_id == chosen.c.id, gaps.c.eligible_id.is_not(None)))
        .outerjoin(MatchItem, MatchItem.id == gaps.c.eligible_id)
        .outerjoin(SkillEvidence, SkillEvidence.id == MatchItem.evidence_id)
        .order_by(chosen.c.created_at.desc(), chosen.c.id.desc(), MatchItem.created_at)
    )


async def workbench_summary(session: AsyncSession, user: User) -> WorkbenchSummary:
    if user.role is not UserRole.STUDENT:
        raise AppError("仅求职者可查看工作台", code=4030, status_code=403)
    rows = await session.execute(_summary_query(user.id))
    reports = jobs = count = 0
    candidates: dict[UUID, list[tuple[int, int, WorkbenchGap, tuple | None]]] = {}
    for row in rows:
        reports, jobs, count, job, title, context, fallback, materials, item, evidence = row
        if item is None:
            continue
        view = project_report_item(item, evidence)
        gap = WorkbenchGap(
            report_id=item.report_id, job_id=job,
            job_title=title if title is not None else "历史岗位",
            requirement_id=view.requirement_id, title=view.requirement_title,
            skill=view.skill, hint=_hint(view, context, fallback),
        )
        key = _shared_gap_key(view, materials, gap.hint)
        priority = (-view.weight, view.evidence_level or 0, gap, key)
        candidates.setdefault(item.report_id, []).append(priority)
    # Round-robin keeps different jobs first. Only combine identical needs across jobs.
    for items in candidates.values():
        items.sort(key=lambda entry: entry[:2])
    preview: list[WorkbenchGap] = []
    shared: dict[tuple, WorkbenchGap] = {}
    for batch in zip_longest(*candidates.values()):
        for entry in batch:
            if entry is None:
                continue
            _, _, gap, key = entry
            existing = shared.get(key) if key else None
            if existing and existing.job_id != gap.job_id and all(
                other.job_id != gap.job_id for other in existing.related
            ):
                existing.related.append(WorkbenchTarget(
                    report_id=gap.report_id, job_id=gap.job_id, job_title=gap.job_title,
                    requirement_id=gap.requirement_id,
                ))
            elif len(preview) < 2:
                preview.append(gap)
                if key:
                    shared.setdefault(key, gap)
    return WorkbenchSummary(report_count=reports, job_count=jobs, gap_count=count, preview=preview)
