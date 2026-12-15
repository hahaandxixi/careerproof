"""Freeze only the material versions authorized for this application."""

import re
from uuid import UUID

from app.core.exceptions import AppError
from app.schemas.analysis import MatchReportView
from app.tools.requirement_versions import requirement_fields

PARTIAL_CONSENT = "application-materials-v2"
_REPORT_FIELDS = (
    "id", "jobId", "jobTitle", "jobCategory", "candidateId", "candidateName",
    "createdAt", "reviewRevision",
)
_MATERIAL_FIELDS = ("id", "kind", "title", "versionNumber", "materialRole", "contentHash")
_ITEM_FIELDS = ("requirementId", "requirementTitle", "skill", "weight")
_EVIDENCE_FIELDS = ("projectVersionId", "filePath", "lineStart", "lineEnd", "snippet")


def shared_ids(snapshot: dict) -> list[str]:
    return [m["id"] for m in snapshot.get("materials", []) if m.get("id")]


def shared_resume(snapshot: dict) -> dict | None:
    resumes = [m for m in snapshot.get("materials", []) if m.get("kind") == "resume"]
    if len(resumes) == 1 and resumes[0].get("id") and resumes[0].get("contentHash"):
        return resumes[0]
    return None


def validate_selection(report: MatchReportView, ids: list[UUID]) -> set[str] | None:
    # ApplicationCreate accepts an empty default only when the key was omitted.
    if not ids:
        return None
    selected = {str(mid) for mid in ids}
    available = {str(m.id) for m in report.materials}
    if (
        len(available) != len(report.materials)
        or sum(m.kind == "resume" for m in report.materials) > 1
        or any(m.kind not in {"resume", "project"} for m in report.materials)
        or len(selected) != len(ids)
        or not selected.issubset(available)
    ):
        raise AppError("请重新核对本次报告的材料版本", code=4224, status_code=422)
    return selected


def ensure_same_selection(snapshot: dict, selected: set[str] | None) -> None:
    if selected is None:
        same = not snapshot.get("partialShare")
    else:
        saved = shared_ids(snapshot)
        same = len(saved) == len(selected) and set(saved) == selected
    if not same:
        raise AppError(
            "该岗位已有不同材料范围的投递，请先撤回原授权再重新投递",
            code=4098,
            status_code=409,
        )


def _evidence(entry: dict, projects: dict, hidden: set[str]) -> dict | None:
    project = projects.get(entry.get("projectVersionId"))
    if not project:
        return None
    # Current paths start with the project version UUID. Older relative paths
    # can only be used with an explicit owner, never by matching a filename.
    path = entry["filePath"].replace("\\", "/")
    prefix, _, _ = path.partition("/")
    if re.fullmatch(r"[0-9A-Fa-f-]{36}", prefix) and prefix.lower() != project["id"]:
        return None
    if any(mid in path.lower() or mid in entry["snippet"].lower() for mid in hidden):
        return None
    result = {key: entry[key] for key in _EVIDENCE_FIELDS}
    citation = entry.get("citationId") or ""
    result["citationId"] = citation if re.fullmatch(r"R\d+-E\d+", citation) else None
    result["provenance"] = (
        "reference" if "reference" in (project.get("materialRole"), entry.get("provenance"))
        else "portfolio"
    )
    return result


def _item(item: dict, projects: dict, hidden: set[str]) -> dict | None:
    evidence = [
        kept for entry in item.get("evidenceList", [])
        if (kept := _evidence(entry, projects, hidden)) is not None
    ]
    single = _evidence(item["evidence"], projects, hidden) if item.get("evidence") else None
    if single and single not in evidence:
        evidence.insert(0, single)
    if not evidence:
        return None
    return {
        **{key: item[key] for key in _ITEM_FIELDS},
        "verdict": "unrecorded",
        "finalScore": None,
        "evidence": single,
        "evidenceList": evidence,
    }


def _fixed_requirement(row: dict) -> dict:
    fields = requirement_fields(row)
    return {
        "id": fields["id"], "title": fields["要求内容"], "skill": fields["技能"],
        "weight": fields["权重"], "isRequired": fields["是否必需"],
    }


def freeze_report(report: MatchReportView, basis: list[dict] | None, selected: set[str] | None):
    snapshot = report.model_dump(mode="json", by_alias=True)
    if selected is None or selected == set(shared_ids(snapshot)):
        if basis:
            snapshot["requirementBasis"] = [dict(row) for row in basis]
        return snapshot

    # Build a fresh allowlist projection. Scores, judgments, model output, review
    # notes and coverage may derive from multiple materials, including hidden ones.
    materials = [
        {key: row[key] for key in _MATERIAL_FIELDS}
        for row in snapshot["materials"] if row["id"] in selected
    ]
    projects = {m["id"]: m for m in materials if m["kind"] == "project"}
    hidden = set(shared_ids(snapshot)) - selected
    result = {
        **{key: snapshot[key] for key in _REPORT_FIELDS},
        "partialShare": True,
        "overallScore": None,
        "summary": "仅展示授权材料及可确认归属的片段，完整报告结论和评分未共享。",
        "materials": materials,
        "items": [
            kept for item in snapshot["items"]
            if (kept := _item(item, projects, hidden)) is not None
        ],
    }
    if basis:
        result["requirementBasis"] = [_fixed_requirement(row) for row in basis]
    return result
