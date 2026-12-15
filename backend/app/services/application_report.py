"""Read the comparison fields from the report saved at submission time."""

import hashlib
import json

from app.tools.requirement_versions import compare_requirements


def fixed_requirements(snapshot: dict) -> list[dict] | None:
    saved_requirements = snapshot.get("requirementBasis")
    if saved_requirements is None:
        saved_requirements = snapshot.get("items")
    return saved_requirements


def project_application_report(snapshot: dict) -> dict:
    saved_requirements = fixed_requirements(snapshot)
    dimensions = [
        {
            "requirementId": i["requirementId"],
            "title": i.get("requirementTitle") or i.get("skill") or "岗位要求",
            "skill": i.get("skill", ""),
            "score": i.get("finalScore"),
            "verdict": i.get("verdict"),
            "weight": i.get("weight", 1),
            "evidenceLevel": i.get("evidenceLevel"),
            "evidenceLevelSource": i.get("evidenceLevelSource"),
            "evidenceLevelVersion": i.get("evidenceLevelVersion"),
            "formulaVersion": i.get("formulaVersion"),
        }
        for i in snapshot.get("items", [])
    ]
    basis_complete = (
        compare_requirements(saved_requirements, saved_requirements or [])["status"] == "same"
    )
    # Equal requirement IDs can have edited text/weight or a different scoring version.
    basis = {
        "required": sorted(
            (
                str(r.get("id", r.get("requirementId", ""))),
                r.get("isRequired", r.get("is_required")),
            )
            for r in (saved_requirements or [])
        ),
        "context": snapshot.get("evidenceContextVersion"),
        "criteria": sorted(
            [
                {
                    k: d.get(k)
                    for k in (
                        "requirementId",
                        "title",
                        "skill",
                        "weight",
                        "evidenceLevelVersion",
                        "formulaVersion",
                    )
                }
                for d in dimensions
            ],
            key=lambda d: d["requirementId"],
        ),
    }
    comparison_basis = hashlib.sha256(
        json.dumps(basis, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()
    return {
        "dimensions": dimensions,
        "fixedRequirementBasisComplete": basis_complete,
        "comparisonBasis": comparison_basis,
    }
