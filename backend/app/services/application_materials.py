"""Freeze only the resume and versions cited by the reviewed report."""

from app.core.exceptions import AppError
from app.schemas.analysis import MatchReportView


def shared_ids(snapshot: dict) -> list[str]:
    return [m["id"] for m in snapshot.get("materials", []) if m.get("id")]


def shared_resume(snapshot: dict) -> dict | None:
    resumes = [m for m in snapshot.get("materials", []) if m.get("kind") == "resume"]
    if len(resumes) == 1 and resumes[0].get("id") and resumes[0].get("contentHash"):
        return resumes[0]
    return None


def verify_manifest(snapshot, confirmed_ids):
    expected = shared_ids(snapshot)
    confirmed = [str(key) for key in confirmed_ids]
    if (
        not expected
        or len(confirmed) != len(set(confirmed))
        or sorted(expected) != sorted(confirmed)
    ):
        raise AppError("投递材料与确认的版本不一致，请重新核对", status_code=409, code=4098)


def freeze_report(report: MatchReportView, basis: list[dict] | None) -> dict:
    citations = [
        source for row in report.items for source in [row.evidence, *row.evidence_list] if source
    ]
    cited = {source.project_version_id for source in citations}
    materials = [m for m in report.materials if m.kind == "resume" or m.id in cited]
    if cited - {m.id for m in materials if m.kind != "resume"}:
        raise AppError("报告引用的作品版本无法核对，请重新匹配", status_code=409, code=4098)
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
    snapshot["materials"] = [m.model_dump(mode="json", by_alias=True) for m in materials]
    if len(materials) != len(report.materials):
        # Personal retrieval traces may refer to other files that were never cited.
        for key in ("aiToolCalls", "aiProcess", "retrievalSummary", "guardAudit", "aiUsage"):
            snapshot.pop(key, None)
        snapshot["visualClaims"] = [row for row in snapshot.get("visualClaims", [])
                                    if row["projectVersionId"] in {str(key) for key in cited}]
        for row in snapshot["items"]:
            for key in ("fileSourceCoverage", "functionSourceCoverage"):
                row[key] = []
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
