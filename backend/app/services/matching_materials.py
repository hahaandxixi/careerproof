"""Resolve immutable material versions using the authenticated student's identity."""

import hashlib
from dataclasses import dataclass, replace
from pathlib import Path

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.config import settings
from app.core.exceptions import AppError
from app.models.enums import UserRole
from app.models.identity import StudentProfile, User
from app.models.portfolio import (
    Project,
    ProjectFile,
    ProjectVersion,
    Resume,
    ResumeSection,
    ResumeVersion,
)
from app.schemas.analysis import MaterialSelection
from app.tools.code_analyzer import FrozenRetrievalSource, ProjectFileSnapshot
from app.tools.evidence_context import enrich_evidence
from app.tools.matcher import MatchResult, RequirementInput, check_requirement, match_candidate
from app.tools.resume_parser import mask_resume_text, parse_resume
from app.tools.semantic_retrieval import (
    MAX_REQUIREMENTS,
    document_windows,
    load_local_model,
    retrieve_semantic_candidates,
    semantic_requirements,
)
from app.tools.semantic_retrieval import (
    VERSION as SEMANTIC_VERSION,
)
from app.tools.storage import LocalStorage


@dataclass
class MatchMaterials:
    resume_text: str
    files: list[dict]
    snapshots: list[dict]
    major: str | None = None


async def resolve_materials(
    session: AsyncSession, request: MaterialSelection, user: User,
    *, skip_unready_projects: bool = False,
) -> MatchMaterials:
    if user.role != UserRole.STUDENT:
        raise AppError("请使用学生账号分析自己的材料", code=4037, status_code=403)
    student = await session.scalar(select(StudentProfile).where(StudentProfile.user_id == user.id))
    if not student:
        raise AppError("学生资料不存在", code=4044, status_code=404)
    row = (
        await session.execute(
            select(ResumeVersion, Resume)
            .join(Resume, Resume.id == ResumeVersion.resume_id)
            .where(ResumeVersion.id == request.resume_version_id, Resume.student_id == student.id)
        )
    ).first()
    if not row:
        raise AppError("简历版本不存在或无权访问", code=4045, status_code=404)
    version, resume = row
    if version.parse_status != "completed":
        raise AppError("请先完成简历解析", code=4095, status_code=409)
    sections = await session.scalars(
        select(ResumeSection)
        .where(ResumeSection.resume_version_id == version.id)
        .order_by(ResumeSection.page_number, ResumeSection.created_at)
    )
    resume_text = "\n".join(section.content for section in sections)
    if not resume_text.strip():
        raise AppError("简历未提取到文字，请上传文字版或先进行OCR", code=4095, status_code=409)
    snapshots = [
        {
            "kind": "resume",
            "id": str(version.id),
            "title": resume.title,
            "versionNumber": version.version_number,
            "contentHash": version.content_hash,
        }
    ]
    project_version_ids = request.project_version_ids
    if len(set(project_version_ids)) != len(project_version_ids):
        raise AppError("请勿重复选择同一项目版本", code=4220, status_code=422)
    files = []
    if project_version_ids:
        rows = await session.execute(
            select(ProjectVersion, Project.name)
            .join(Project, Project.id == ProjectVersion.project_id)
            .where(ProjectVersion.id.in_(project_version_ids), Project.student_id == student.id)
        )
        versions = {version.id: (version, title) for version, title in rows}
        # Preserve the first error in selection order and validate before reading any files.
        ready_ids = []
        for version_id in project_version_ids:
            row = versions.get(version_id)
            if not row:
                raise AppError("项目版本不存在或无权访问", code=4043, status_code=404)
            project_version, title = row
            if project_version.analysis_status != "completed":
                if skip_unready_projects:
                    continue
                raise AppError("所选项目尚未完成解析", code=4095, status_code=409)
            ready_ids.append(version_id)
            snapshots.append(
                {
                    "kind": "project",
                    "id": str(version_id),
                    "title": title,
                    "versionNumber": project_version.version_number,
                    "contentHash": project_version.content_hash,
                    "materialRole": project_version.material_role,
                }
            )

        records = await session.execute(
            select(
                ProjectFile.project_version_id,
                ProjectFile.id,
                ProjectFile.relative_path,
                ProjectFile.storage_key,
                ProjectFile.content_hash,
                ProjectFile.size_bytes,
            )
            .join(ProjectVersion, ProjectVersion.id == ProjectFile.project_version_id)
            .join(Project, Project.id == ProjectVersion.project_id)
            .where(
                ProjectFile.project_version_id.in_(ready_ids),
                Project.student_id == student.id,
            )
            .order_by(ProjectFile.project_version_id, ProjectFile.relative_path)
        )
        files_by_version = {version_id: [] for version_id in ready_ids}
        for record in records:
            files_by_version[record.project_version_id].append(record)

        for version_id in ready_ids:
            project_version, _ = versions[version_id]
            suffix = Path(project_version.original_filename or "").suffix.lower()
            modality = "image" if suffix in {".png", ".jpg", ".jpeg", ".webp", ".bmp"} else "text"
            for record in files_by_version[version_id]:
                files.append(
                    {
                        "id": str(record.id),
                        "versionId": str(version_id),
                        "versionNumber": project_version.version_number,
                        "materialRole": project_version.material_role,
                        "sourceModality": modality,
                        "path": f"{version_id}/{record.relative_path}",
                        "storageKey": record.storage_key,
                        "hash": record.content_hash,
                        "size": record.size_bytes,
                    }
                )
    if len(files) > 4000 or sum(file["size"] for file in files) > settings.max_extracted_bytes:
        raise AppError("选中材料过多，请减少项目数量后重试", code=4023, status_code=413)
    if len(resume_text) > settings.max_document_characters:
        raise AppError("简历文字过多，请精简后重新上传", code=4023, status_code=413)
    return MatchMaterials(resume_text, files, snapshots, major=student.major)


def analyze_materials(
    requirements: list[RequirementInput],
    materials: MatchMaterials,
    base: Path,
    enable_semantic: bool = True,
) -> MatchResult:
    """Runs trusted static analysis in the killable worker; never runs uploaded code."""
    storage = LocalStorage(base)
    snapshots = [_read_project_file(storage, file) for file in materials.files]
    return _analyze_snapshots(requirements, materials, snapshots, enable_semantic)


def _read_project_file(
    storage: LocalStorage, file: dict, *, errors: str = "replace",
) -> ProjectFileSnapshot:
    content = storage.resolve(file["storageKey"]).read_bytes()
    if hashlib.sha256(content).hexdigest() != file["hash"]:
        raise AppError("项目文件与上传版本不一致，请重新上传", code=4096)
    return ProjectFileSnapshot(file["path"], content.decode("utf-8", errors=errors))


def analyze_recommendation_materials(
    requirements: list[RequirementInput], materials: MatchMaterials, base: Path,
) -> tuple[MatchResult, list[dict]]:
    storage = LocalStorage(base)
    version_by_path = {file["path"]: file["versionId"] for file in materials.files}
    with_files = set(version_by_path.values())
    skipped = {
        item["id"] for item in materials.snapshots
        if item["kind"] == "project" and item["id"] not in with_files
    }
    snapshots = []
    for file in materials.files:
        version_id = file["versionId"]
        if version_id in skipped:
            continue
        try:
            snapshots.append(_read_project_file(storage, file, errors="strict"))
        except (OSError, ValueError, AppError):
            # A version is one fixed input, including any source attribution files.
            skipped.add(version_id)
    usable = MatchMaterials(
        materials.resume_text,
        [file for file in materials.files if file["versionId"] not in skipped],
        [item for item in materials.snapshots if item["id"] not in skipped],
    )
    result = _analyze_snapshots(
        requirements, usable,
        [file for file in snapshots if version_by_path[file.path] not in skipped],
        enable_semantic=False,
    )
    return result, usable.snapshots


def _analyze_snapshots(
    requirements: list[RequirementInput], materials: MatchMaterials,
    snapshots: list[ProjectFileSnapshot], enable_semantic: bool,
) -> MatchResult:
    version_by_path = {file["path"]: str(file.get("versionId", "")) for file in materials.files}
    declared_reference_versions = {
        str(file.get("versionId", ""))
        for file in materials.files
        if file.get("materialRole") == "reference"
    }
    reference_versions = declared_reference_versions | {
        version_by_path[file.path]
        for file in snapshots
        if Path(file.path).name == "SOURCE.txt"
        and file.content.startswith("THIRD-PARTY PUBLIC SOURCE / SYNTHETIC TEST FIXTURE\n")
    }
    portfolio_snapshots = [
        file for file in snapshots if version_by_path[file.path] not in reference_versions
    ]
    image_versions = {
        str(file.get("versionId", "")) for file in materials.files
        if file.get("sourceModality") == "image"
    }
    portfolio_snapshots = [file for file in portfolio_snapshots
                           if version_by_path[file.path] not in image_versions]
    reference_snapshots = [
        file for file in snapshots if version_by_path[file.path] in reference_versions
    ]
    claims = parse_resume(mask_resume_text(materials.resume_text))
    semantic = None
    semantic_step = None
    rule_evidence = None
    # Slice the bounded documents once and hand the same windows to retrieval.
    document_slices = (
        document_windows(portfolio_snapshots)
        if enable_semantic and settings.semantic_retrieval_enabled
        else []
    )
    if document_slices:
        if len(requirements) > MAX_REQUIREMENTS:
            rule_evidence = {
                req.id: check_requirement(req, portfolio_snapshots) for req in requirements
            }
        selected = semantic_requirements(requirements, portfolio_snapshots, rule_evidence)
        searched = {req.id for req in selected}
        skipped = [str(req.id) for req in requirements if req.id not in searched]
        try:
            model = load_local_model(settings.semantic_model_cache_dir)
            semantic, window_count = retrieve_semantic_candidates(
                selected, portfolio_snapshots, model, windows=document_slices
            )
            semantic_step = {
                "name": "本地语义文档检索",
                "engine": SEMANTIC_VERSION,
                "status": "active",
                "windowCount": window_count,
                "candidateCount": sum(len(hits) for hits in semantic.values()),
                "semanticRequirementLimit": MAX_REQUIREMENTS,
                "searchedRequirementIds": [str(req.id) for req in selected],
                "skippedRequirementIds": skipped,
                "skipReason": "requirement_limit" if skipped else None,
                "changesRuleScore": False,
                "semanticEmbedding": True,
            }
        except Exception:
            # Model installation or inference cannot prevent the rule report.
            semantic_step = {
                "name": "本地语义文档检索",
                "engine": SEMANTIC_VERSION,
                "status": "unavailable",
                "candidateCount": 0,
                "semanticRequirementLimit": MAX_REQUIREMENTS,
                "searchedRequirementIds": [],
                "skippedRequirementIds": [str(req.id) for req in requirements],
                "skipReason": "unavailable",
                "changesRuleScore": False,
                "semanticEmbedding": False,
            }
    result = match_candidate(
        requirements,
        claims,
        portfolio_snapshots,
        semantic_candidates=semantic,
        reference_files=reference_snapshots,
        rule_evidence=rule_evidence,
    )
    if image_versions:
        result = replace(result, retrieval_steps=[*result.retrieval_steps, {
            "name": "区分图片描述与代码证据", "status": "visual_excluded_from_rating",
            "imageVersionCount": len(image_versions), "changesRuleScore": False,
        }])
    if reference_snapshots:
        result = replace(
            result,
            retrieval_steps=[
                *result.retrieval_steps,
                {
                    "name": "识别第三方参考材料",
                    "status": "excluded_from_personal_rating",
                    "referenceFileCount": len(reference_snapshots),
                    "changesRuleScore": True,
                },
            ],
        )
    if semantic_step is not None:
        result = replace(result, retrieval_steps=[*result.retrieval_steps, semantic_step])
    try:
        verified = enrich_evidence(result, snapshots)
        return replace(verified, retrieval_sources=tuple(
            FrozenRetrievalSource(file, hashlib.sha256(file.content.encode("utf-8")).hexdigest())
            for file in portfolio_snapshots
        ))
    except Exception:
        # Preserve the deterministic report if optional AI context retrieval
        # fails. Do not send unverified or truncated source to the model.
        return replace(
            result,
            grounding_error=True,
            retrieval_steps=[
                *result.retrieval_steps,
                {
                    "name": "补取并核对证据上下文",
                    "sourceExact": False,
                    "status": "failed",
                }
            ],
        )
