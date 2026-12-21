"""Freeze the reviewed report and its complete material manifest at submission."""

from app.core.exceptions import AppError
from app.schemas.analysis import MatchReportView


def shared_ids(snapshot: dict) -> list[str]:
    return [m["id"] for m in snapshot.get("materials", []) if m.get("id")]


def shared_resume(snapshot: dict) -> dict | None:
    resumes = [m for m in snapshot.get("materials", []) if m.get("kind") == "resume"]
    if len(resumes) == 1 and resumes[0].get("id") and resumes[0].get("contentHash"):
        return resumes[0]
    return None


def freeze_report(report: MatchReportView, basis: list[dict] | None) -> dict:
    materials = report.materials
    if (
        not materials
        or len({m.id for m in materials}) != len(materials)
        or sum(m.kind == "resume" for m in materials) > 1
        or any(
            m.kind not in {"resume", "project", "portfolio", "reference"}
            or m.version_number < 1 or not m.content_hash.strip()
            for m in materials
        )
    ):
        raise AppError("材料版本无法核对，请重新生成报告后再投递", status_code=409, code=4098)
    snapshot = report.model_dump(mode="json", by_alias=True)
    # The material version owns the reference designation, including for
    # evidence written before the per-citation provenance field existed.
    references = {str(m.id) for m in report.materials if m.material_role == "reference"}
    if references:
        for item in snapshot["items"]:
            for evidence in [item.get("evidence"), *item.get("evidenceList", [])]:
                if evidence and evidence.get("projectVersionId") in references:
                    evidence["provenance"] = "reference"
    if basis:
        snapshot["requirementBasis"] = [dict(row) for row in basis]
    return snapshot
