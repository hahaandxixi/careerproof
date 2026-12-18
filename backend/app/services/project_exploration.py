"""Read-only project discovery. No resume, task, saved plan or AI workflow."""

from collections import defaultdict
from dataclasses import replace
from pathlib import Path
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.exceptions import AppError
from app.models.enums import UserRole
from app.models.identity import StudentProfile, User
from app.models.portfolio import Project, ProjectFile, ProjectVersion
from app.models.recruitment import Job, JobRequirement
from app.repositories.jobs import JobRepository
from app.schemas.analysis import (
    JobRecommendationView,
    RecommendationEvidence,
    RecommendationRequirement,
    ReportMaterial,
)
from app.schemas.project_exploration import (
    ProjectPreviewRequest,
    ProjectPreviewResult,
    SkippedProject,
)
from app.services.matching.preview import MAX_REQUIREMENTS, match_preview_items
from app.services.matching_materials import MatchMaterials, analyze_recommendation_materials
from app.services.recommendations import MAX_RECOMMENDATION_JOBS, material_rank
from app.services.task_runner import run_isolated
from app.tools.code_analyzer import canonical_skill
from app.tools.evidence_levels import CANDIDATE_TYPES
from app.tools.matcher import MatchItemResult, MatchResult, RequirementInput


def _unavailable() -> AppError:
    return AppError(
        "没有可分析的个人项目，请选择已解析的本人代码或文档。", code=4095, status_code=409
    )


async def _projects(session: AsyncSession, ids: list[UUID], user: User):
    if user.role != UserRole.STUDENT:
        raise AppError("请使用求职者账号预览自己的项目", code=4037, status_code=403)
    owner = select(StudentProfile.id).where(StudentProfile.user_id == user.id).scalar_subquery()
    rows = await session.execute(
        select(ProjectVersion, Project.name)
        .join(Project, Project.id == ProjectVersion.project_id)
        .where(
            ProjectVersion.id.in_(ids), Project.student_id == owner, Project.is_archived.is_(False)
        )
    )
    versions = {v.id: (v, title) for v, title in rows}
    if set(ids) != versions.keys():
        raise AppError("项目版本不存在或无权访问", code=4043, status_code=404)

    skipped = {}
    ready = {}
    for vid in ids:
        v, title = versions[vid]
        if v.analysis_status != "completed":
            skipped[vid] = "项目尚未完成解析"
        elif v.material_role != "portfolio":
            skipped[vid] = "参考材料不计入个人证据"
        elif Path(v.original_filename or "").suffix.lower() in {
            ".png",
            ".jpg",
            ".jpeg",
            ".webp",
            ".bmp",
        }:
            skipped[vid] = "图片不能用于代码定位"
        else:
            ready[vid] = ReportMaterial(
                kind="project",
                id=vid,
                title=title,
                version_number=v.version_number,
                content_hash=v.content_hash,
                material_role="portfolio",
            )
    if not ready:
        raise _unavailable()

    records = await session.scalars(
        select(ProjectFile)
        .join(ProjectVersion, ProjectVersion.id == ProjectFile.project_version_id)
        .join(Project, Project.id == ProjectVersion.project_id)
        .where(
            ProjectFile.project_version_id.in_(ready.keys()),
            Project.student_id == owner,
            Project.is_archived.is_(False),
            ProjectVersion.analysis_status == "completed",
            ProjectVersion.material_role == "portfolio",
        )
        .order_by(ProjectFile.project_version_id, ProjectFile.relative_path)
        .limit(4001)
    )
    files = [
        dict(
            id=str(f.id),
            versionId=str(f.project_version_id),
            materialRole="portfolio",
            versionNumber=ready[f.project_version_id].version_number,
            sourceModality="text",
            path=f"{f.project_version_id}/{f.relative_path}",
            storageKey=f.storage_key,
            hash=f.content_hash,
            size=f.size_bytes,
        )
        for f in records
    ]
    if len(files) > 4000 or sum(f["size"] for f in files) > settings.max_extracted_bytes:
        raise AppError("选中材料过多，请减少项目数量后重试", code=4023, status_code=413)
    snapshots = [v.model_dump(mode="json", by_alias=True) for v in ready.values()]
    return MatchMaterials("", files, snapshots), skipped


def _sources(result: MatchResult, materials: MatchMaterials, usable: set[str]):
    # Only the primary, hash-verified source can give credit. Reuse the report
    # preview's credential filtering without staging an event or asking for AI.
    files = {f["path"]: f for f in materials.files if f["versionId"] in usable}
    candidates = []
    for item in result.items:
        source = item.evidence
        if not source or item.verdict not in {"supported", "partial"}:
            continue
        file = files.get(source.file_path)
        if (
            not file
            or source.provenance != "portfolio"
            or source.evidence_type in CANDIDATE_TYPES
            or source.content_hash != file["hash"]
            or source.line_start < 1
            or source.line_end < source.line_start
            or not source.snippet.strip()
        ):
            continue
        candidates.append(replace(item, evidence_list=[source]))
    sources = {}
    for start in range(0, len(candidates), MAX_REQUIREMENTS):
        batch = replace(result, items=candidates[start : start + MAX_REQUIREMENTS])
        for row in match_preview_items(batch, materials, None, consent=False):
            if row.evidence_list:
                sources[row.requirement_id] = row.evidence_list[0]
    return sources


def _recommendation(
    job: Job,
    rows: list[JobRequirement],
    items: dict[UUID, MatchItemResult],
    sources: dict,
) -> tuple[tuple[float, int, int], JobRecommendationView] | None:
    backed = [r for r in rows if r.id in sources]
    if not backed:
        return None
    assessed = [r for r in rows if r.id in sources or items[r.id].verdict == "gap"]
    full = sum(items[r.id].verdict == "supported" for r in backed)
    total = sum(r.weight for r in assessed)
    fit = sum(items[r.id].rule_base_score * r.weight for r in backed) / (0.65 * total)
    score = fit * (0.75 + 0.25 * len(assessed) / len(rows)) * 100
    priority = "high" if score >= 70 and full >= 2 else "medium" if score >= 30 else "explore"
    # Keep all counted evidence explainable even if a job has >12 requirements.
    ordered = sorted(rows, key=lambda r: (r.id in sources, r.is_required, r.weight), reverse=True)
    preview = ordered[:12]
    evidence = [
        RecommendationEvidence(
            requirement_id=r.id,
            citation_id=f"{job.id}-E{i + 1}",
            **sources[r.id].model_dump(exclude={"citation_id"}),
        )
        for i, r in enumerate(preview[:3])
        if r.id in sources
    ]
    return material_rank(score, [items[r.id] for r in backed]), JobRecommendationView(
        job_id=job.id,
        job_title=job.title,
        company_name=job.company_name,
        category=job.category,
        city=job.city,
        employment_type=job.employment_type,
        priority=priority,
        assessed_count=len(assessed),
        requirement_count=len(rows),
        supported_count=full,
        partial_count=len(backed) - full,
        claimed_count=0,
        matched_skills=list(dict.fromkeys(
            canonical_skill(r.skill_name) or r.skill_name for r in backed
        ))[:6],
        gaps=[r.raw_text for r in assessed if items[r.id].verdict in {"gap", "partial"}][:3],
        requirements=[
            RecommendationRequirement(
                requirement_id=r.id,
                text=r.raw_text,
                skill=r.skill_name,
                weight=r.weight,
                is_required=r.is_required,
                rule_verdict=items[r.id].verdict if r in assessed else "not_evaluated",
            )
            for r in preview
        ],
        evidence=evidence,
        requirements_truncated=len(rows) > 12,
        evidence_truncated=sum(r.id in sources for r in preview) > 3,
    )


async def preview_project_jobs(
    session: AsyncSession,
    request: ProjectPreviewRequest,
    user: User,
) -> ProjectPreviewResult:
    materials, skipped = await _projects(session, request.project_version_ids, user)
    repository = JobRepository(session)
    jobs = await repository.recommendation_candidates(MAX_RECOMMENDATION_JOBS)
    by_job = defaultdict(list)
    if jobs:
        rows = await session.scalars(
            select(JobRequirement)
            .where(JobRequirement.job_id.in_([job.id for job in jobs]))
            .order_by(JobRequirement.created_at, JobRequirement.id)
        )
        for row in rows:
            by_job[row.job_id].append(row)
    candidates = {}
    for job in jobs:
        signature = tuple(
            sorted(
                (r.raw_text.strip(), r.skill_name, r.weight, r.is_required) for r in by_job[job.id]
            )
        )
        identity = (
            job.title.strip().casefold(),
            job.company_name.strip().casefold(),
            job.category,
            job.city.strip().casefold(),
            job.employment_type,
            signature,
        )
        candidates.setdefault(identity, job)

    requirements = [
        RequirementInput(r.id, r.raw_text, r.skill_name, r.weight)
        for job in candidates.values()
        for r in by_job[job.id]
    ]
    result, snapshots = await run_isolated(
        analyze_recommendation_materials,
        requirements,
        materials,
        settings.storage_base_dir,
    )
    if result.grounding_error:
        raise AppError("无法核对项目原文，请检查材料后重试。", code=4096, status_code=409)
    # The analyzer also excludes SOURCE.txt-marked third-party versions,
    # irrespective of their upload label. Never carry them into a formal match.
    verified = {s.file.path.split("/", 1)[0] for s in result.retrieval_sources}
    readable = {s["id"] for s in snapshots}
    usable = verified & readable
    for snapshot in materials.snapshots:
        vid = snapshot["id"]
        if vid not in usable:
            skipped[UUID(vid)] = (
                "参考材料不计入个人证据" if vid in readable else "文件不可读或版本校验失败"
            )
    if not usable:
        raise _unavailable()
    sources = _sources(result, materials, usable)
    items = {item.requirement_id: item for item in result.items}
    ranked = []
    for job in candidates.values():
        entry = _recommendation(job, by_job[job.id], items, sources)
        if entry:
            ranked.append(entry)
    ranked.sort(key=lambda entry: entry[0], reverse=True)
    active = await repository.current_recommendation_ids(jobs)
    top = [job for _, job in ranked if job.job_id in active][:5]
    return ProjectPreviewResult(
        primary_direction=top[0].category if top else None,
        summary=(
            "按项目证据与岗位要求的贴合度排序，仅供选择方向。"
            if top
            else "所选版本暂未找到可定位的岗位依据。"
            if active
            else "分析期间岗位信息已变动，请重新查看。"
            if jobs
            else "目前没有可见的已发布岗位。"
        ),
        materials=[s for s in snapshots if s["id"] in usable],
        skipped_project_count=len(skipped),
        skipped_projects=[
            SkippedProject(project_version_id=vid, reason=skipped[vid])
            for vid in request.project_version_ids
            if vid in skipped
        ],
        scanned_count=len(active),
        candidate_count=sum(job.id in active for job in candidates.values()),
        result_count=len(top),
        recommendations=top,
    )
