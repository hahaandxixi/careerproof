from __future__ import annotations

import logging
import re
from collections import defaultdict

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.models.identity import User
from app.models.recruitment import JobRequirement
from app.repositories.jobs import JobRepository
from app.schemas.analysis import (
    JobRecommendationRequest,
    JobRecommendationResult,
    JobRecommendationView,
    RecommendationEvidence,
    RecommendationRequirement,
    ReportMaterial,
)
from app.services.matching_materials import analyze_recommendation_materials, resolve_materials
from app.services.recommendation_ai import order_jobs
from app.services.task_runner import run_isolated
from app.tools.code_analyzer import canonical_skill
from app.tools.evidence_levels import CANDIDATE_TYPES
from app.tools.matcher import MatchItemResult, RequirementInput

MAX_RECOMMENDATION_JOBS = 100
logger = logging.getLogger(__name__)


def material_rank(score: float, backed: list[MatchItemResult]) -> tuple[float, int, int]:
    """Break numerical ties by distinct skills with actual project evidence."""
    # Mathematically equal weighted averages can differ at the last binary
    # digit. Only normalize the sort key; never round or rewrite a report.
    skills = set()
    complete = set()
    for item in backed:
        skill = (canonical_skill(item.skill) or item.skill.strip()).casefold()
        if not skill:
            continue
        skills.add(skill)
        if item.verdict == "supported":
            complete.add(skill)
    return round(score, 10), len(complete), len(skills)


def _preferences(request, resume):
    def extract(labels):
        match = re.search(rf"(?:{labels})[：: ]+([^，。；、,;\n]{{2,24}})", resume)
        return match[1].strip() if match else ""
    return (request.desired_role.strip() or extract("求职意向|意向岗位|目标岗位"),
            request.desired_city.strip() or extract("意向城市|期望城市|工作城市"))


def _fit(job, role, city, major, skills):
    reasons = []
    if role and (
        role.casefold() in job.title.casefold() or job.title.casefold() in role.casefold()
    ):
        reasons.append("岗位符合意向")
    if city and city.removesuffix("市") == job.city.removesuffix("市"):
        reasons.append("地点符合意向")
    preference = len(reasons)
    if major and any(major[i:i+2] in job.title for i in range(len(major)-1)):
        reasons.append(f"账号专业「{major}」与岗位相关")
    if skills:
        reasons.append("材料涉及 " + "、".join(skills[:3]))
    return (preference, len(reasons) - preference), reasons


async def recommend_jobs(
    session: AsyncSession,
    request: JobRecommendationRequest,
    user: User,
) -> JobRecommendationResult:
    """Rank published jobs from one bounded scan of the student's saved materials."""
    materials = await resolve_materials(session, request, user, skip_unready_projects=True)
    # Same visibility predicate as job discovery: a sample hidden from the job list must
    # not reappear through recommendations.
    repository = JobRepository(session)
    jobs = await repository.recommendation_candidates()

    def empty_result(summary: str) -> JobRecommendationResult:
        views = [ReportMaterial.model_validate(item) for item in materials.snapshots]
        project_ids = {item.id for item in views if item.kind == "project"}
        return JobRecommendationResult(
            summary=summary,
            materials=views,
            skipped_project_count=len(request.project_version_ids) - len(project_ids),
        )

    if not jobs:
        return empty_result("当前没有已发布岗位，暂时无法生成职业推荐。")

    requirements = list(
        await session.scalars(
            select(JobRequirement)
            .where(JobRequirement.job_id.in_([job.id for job in jobs]))
            .order_by(JobRequirement.created_at, JobRequirement.id)
        )
    )
    if not requirements:
        return empty_result("当前已发布岗位尚未填写可分析要求，暂时无法生成职业推荐。")

    desired_role, desired_city = _preferences(request, materials.resume_text)
    major = materials.major
    by_job: dict = defaultdict(list)
    for requirement in requirements:
        by_job[requirement.job_id].append(requirement)
    distinct = {}
    for job in jobs:
        if not by_job[job.id]:
            continue
        signature = tuple(sorted((r.raw_text.strip(), r.skill_name or "", r.weight, r.is_required)
                                 for r in by_job[job.id]))
        key = (job.title.strip().casefold(), job.company_name.strip().casefold(), job.category,
               job.city.strip().casefold(), job.employment_type, signature)
        distinct.setdefault(key, job)

    def relevance(job):
        skills = [r.skill_name for r in by_job[job.id] if r.skill_name
                  and r.skill_name.casefold() in materials.resume_text.casefold()]
        return _fit(job, desired_role, desired_city, major, skills)[0], len(skills)

    # Limit expensive evidence analysis only after comparing all open roles.
    jobs = sorted(distinct.values(), key=relevance, reverse=True)[:MAX_RECOMMENDATION_JOBS]
    requirements = [r for job in jobs for r in by_job[job.id]]
    result, material_snapshots = await run_isolated(
        analyze_recommendation_materials,
        [
            RequirementInput(item.id, item.raw_text, item.skill_name, item.weight)
            for item in requirements
        ],
        materials,
        settings.storage_base_dir,
    )
    material_views = [ReportMaterial.model_validate(item) for item in material_snapshots]
    project_ids = {str(item.id) for item in material_views if item.kind == "project"}
    portfolio_ids = {
        str(item.id) for item in material_views
        if item.kind == "project" and item.material_role != "reference"
    }
    files_by_path = {
        file["path"]: file for file in materials.files
        if str(file["versionId"]) in portfolio_ids and file.get("materialRole") != "reference"
    }
    skipped_project_count = len(request.project_version_ids) - len(project_ids)
    if skipped_project_count:
        logger.warning(
            "Recommendations skipped %d unavailable project versions", skipped_project_count,
        )
    # A skipped version, third-party source or retrieval-only clue cannot substantiate
    # either a citation or a positive count. Leave such a row unassessed.
    analyzed = {}
    for item in result.items:
        source = item.evidence
        if item.verdict in {"supported", "partial"} and (
            source is None
            or source.provenance != "portfolio"
            or source.evidence_type in CANDIDATE_TYPES
            or source.file_path not in files_by_path
        ):
            continue
        analyzed[item.requirement_id] = item
    fit = {}
    ranked: list[tuple[tuple[float, int, int], JobRecommendationView]] = []
    for job in jobs:
        job_requirements = by_job.get(job.id, [])
        items = [analyzed[item.id] for item in job_requirements if item.id in analyzed]
        assessed = [item for item in items if item.verdict != "unsupported"]
        backed = [item for item in assessed if item.verdict in {"supported", "partial"}]
        supported_count = sum(item.verdict == "supported" for item in backed)
        partial_count = len(backed) - supported_count
        claimed = [item for item in assessed if item.verdict == "claimed_only"]
        total_weight = sum(item.weight for item in assessed)
        evidence_fit = (
            sum(item.rule_base_score * item.weight for item in assessed)
            / (0.65 * total_weight)
            * 100
            if total_weight
            else 0.0
        )
        rule_coverage = len(assessed) / len(job_requirements) if job_requirements else 0.0
        ranking_score = evidence_fit * (0.75 + 0.25 * rule_coverage)
        priority = (
            "high"
            if ranking_score >= 70 and supported_count >= 2
            else "medium"
            if ranking_score >= 30 and backed
            else "explore"
        )
        # Summarize one skill once. Keep distinct requirement IDs, evidence and weights above.
        matched_skills = list(dict.fromkeys(
            canonical_skill(item.skill) or item.skill for item in [*backed, *claimed]
        ))[:6]
        gaps = list(
            dict.fromkeys(
                (
                    f"{item.requirement_title.rstrip('。；：: ')}（简历中提到，可补充相关经历）"
                    if item.verdict == "claimed_only" else item.requirement_title
                )
                for item in sorted(assessed, key=lambda row: row.verdict == "partial")
                if item.verdict in {"gap", "claimed_only", "partial"}
            )
        )[:3]
        # The 12-row preview and 3 citations share one order. Counts cover the full job.
        preview = sorted(
            job_requirements,
            key=lambda requirement: (requirement.is_required, requirement.weight),
            reverse=True,
        )[:12]
        evidence = []
        evidence_truncated = False
        for requirement in preview:
            item = analyzed.get(requirement.id)
            if not item or item.verdict not in {"supported", "partial"}:
                continue
            if len(evidence) == 3:
                evidence_truncated = True
                break
            source = item.evidence
            file = files_by_path[source.file_path]
            evidence.append(
                RecommendationEvidence(
                    requirement_id=requirement.id,
                    citation_id=f"J{len(ranked) + 1}-E{len(evidence) + 1}",
                    project_file_id=file["id"],
                    project_version_id=file["versionId"],
                    skill=item.skill,
                    file_path=source.file_path,
                    line_start=source.line_start,
                    line_end=source.line_end,
                    strength=source.strength,
                    explanation=source.explanation,
                    snippet=source.snippet[:900],
                    content_hash=source.content_hash,
                )
            )
        fit[job.id], reasons = _fit(job, desired_role, desired_city, major, matched_skills)
        ranked.append(
            (
                material_rank(ranking_score, backed),
                JobRecommendationView(
                    match_reasons=reasons,
                    job_id=job.id,
                    job_title=job.title,
                    company_name=job.company_name,
                    category=job.category,
                    city=job.city,
                    employment_type=job.employment_type,
                    priority=priority,
                    assessed_count=len(assessed),
                    requirement_count=len(job_requirements),
                    supported_count=supported_count,
                    partial_count=partial_count,
                    claimed_count=len(claimed),
                    matched_skills=matched_skills,
                    gaps=gaps,
                    requirements=[
                        RecommendationRequirement(
                            requirement_id=requirement.id,
                            text=requirement.raw_text,
                            skill=requirement.skill_name,
                            weight=requirement.weight,
                            is_required=requirement.is_required,
                            rule_verdict=(
                                analyzed[requirement.id].verdict
                                if requirement.id in analyzed else "not_evaluated"
                            ),
                        )
                        for requirement in preview
                    ],
                    evidence=evidence,
                    requirements_truncated=len(job_requirements) > len(preview),
                    evidence_truncated=evidence_truncated,
                ),
            )
        )

    priority_order = {"high": 3, "medium": 2, "explore": 1}
    ranked.sort(
        key=lambda entry: (
            fit[entry[1].job_id][0],
            priority_order[entry[1].priority],
            fit[entry[1].job_id][1],
            entry[0],
            entry[1].claimed_count,
            entry[1].job_title,
        ),
        reverse=True,
    )
    trace = {}
    ordering = []
    if request.recommendation_ai_consent:
        ordering, trace = await order_jobs(
            session, user, jobs, by_job, materials.resume_text, major, desired_role, desired_city,
        )
    # A job can be closed, hidden or edited during analysis. Apply the limit
    # after rechecking so a stale top match cannot displace an eligible job.
    active = await repository.current_recommendation_ids(jobs)
    available = {job.job_id: job for _, job in ranked if job.job_id in active}
    recommendations = [
        available[key].model_copy(
            update={
                "match_reasons": [
                    *[
                        fact
                        for fact in available[key].match_reasons
                        if not fact.startswith("材料涉及")
                    ],
                    reason,
                ]
            }
        )
        for key, reason in ordering
        if key in available
    ][: request.limit]
    source = (
        "ai" if recommendations else "fallback" if request.recommendation_ai_consent else "local"
    )
    if not recommendations:
        recommendations = list(available.values())[: request.limit]
    evidence_jobs = sum(
        item.supported_count > 0 or bool(item.partial_count) for item in recommendations
    )
    summary = (
        f"已用所选材料检索 {len(active)} 个已发布岗位。前 {len(recommendations)} 个结果中，"
        f"{evidence_jobs} 个岗位找到了项目证据。排序参考求职意向、专业及材料与岗位的关联，"
        "不代表能力认证或录用概率。"
        if active else "分析期间岗位信息已变动，请重新获取推荐。"
    )
    return JobRecommendationResult(
        ranking_source=source,
        ranking_task_id=trace.get("taskId"),
        ranking_model=trace.get("model"),
        primary_direction=recommendations[0].category if recommendations else None,
        summary=summary,
        materials=material_views,
        skipped_project_count=skipped_project_count,
        recommendations=recommendations,
    )
