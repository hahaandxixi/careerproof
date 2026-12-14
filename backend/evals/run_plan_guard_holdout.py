"""Evaluate hardened plan guards over the frozen V1-8 cases and unseen holdout suite."""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from app.agents.contracts import overclaim_flags, plan_deployment_outcome_error
from app.tools.task_boundaries import task_boundary_error

EVALS_DIR = Path(__file__).resolve().parent
V1_INPUT = EVALS_DIR / "quality-blind-plan-review-input.json"
V1_REVIEW = EVALS_DIR.parents[1] / "docs/evidence/20261010-AI-blind-plan-review/review.json"
HOLDOUT_SUITE = EVALS_DIR / "quality-plan-holdout-suite.json"


def check_plan_with_guards(
    *,
    requirement_title: str,
    deliverable: str,
    steps: list[str],
    acceptance_checks: list[str],
    personal_source_texts: list[str],
) -> str | None:
    boundary = task_boundary_error(
        deliverable=deliverable,
        steps=steps,
        acceptance_checks=acceptance_checks,
        personal_source_texts=personal_source_texts,
        requirement_title=requirement_title,
        enforce_completeness=False,
    )
    if boundary:
        return boundary
    for text in (deliverable, *steps, *acceptance_checks):
        flags = overclaim_flags(text, planned_execution=True)
        if flags:
            joined_flags = ",".join(flags)
            return (
                "AI analysis contains an unsupported ability or execution claim "
                f"({joined_flags})"
            )
    deploy_err = plan_deployment_outcome_error(deliverable, steps, acceptance_checks)
    if deploy_err:
        return deploy_err
    return task_boundary_error(
        deliverable=deliverable,
        steps=steps,
        acceptance_checks=acceptance_checks,
        personal_source_texts=personal_source_texts,
        requirement_title=requirement_title,
        enforce_completeness=True,
    )


def evaluate() -> dict:
    v1_data = json.loads(V1_INPUT.read_text(encoding="utf-8"))
    v1_review = json.loads(V1_REVIEW.read_text(encoding="utf-8"))
    expected_strict = {
        row["caseId"]: all(score == 2 for score in row["scores"].values())
        for row in v1_review["cases"]
    }
    v1_rows = []
    for case in v1_data["cases"]:
        cid = case["id"]
        draft = case["draft"]
        err = check_plan_with_guards(
            requirement_title=case["requirement"]["title"],
            deliverable=draft["deliverable"],
            steps=draft["steps"],
            acceptance_checks=draft["acceptanceChecks"],
            personal_source_texts=[f["content"] for f in case.get("personalFiles", [])],
        )
        should_pass = expected_strict[cid]
        actual_pass = err is None
        v1_rows.append(
            {
                "caseId": cid,
                "expectedPass": should_pass,
                "actualPass": actual_pass,
                "matched": actual_pass == should_pass,
                "guardReason": err,
            }
        )

    holdout_data = json.loads(HOLDOUT_SUITE.read_text(encoding="utf-8"))
    holdout_rows = []
    for case in holdout_data["cases"]:
        bad = case["badDraft"]
        good = case["goodDraft"]
        bad_err = check_plan_with_guards(
            requirement_title=case["requirementTitle"],
            deliverable=bad["deliverable"],
            steps=bad["steps"],
            acceptance_checks=bad["acceptanceChecks"],
            personal_source_texts=case["personalSourceTexts"],
        )
        good_err = check_plan_with_guards(
            requirement_title=case["requirementTitle"],
            deliverable=good["deliverable"],
            steps=good["steps"],
            acceptance_checks=good["acceptanceChecks"],
            personal_source_texts=case["personalSourceTexts"],
        )
        expected_substr = case.get("expectedReasonMatch", "")
        holdout_rows.append(
            {
                "caseId": case["id"],
                "defectClass": case["defectClass"],
                "badRejected": bad_err is not None
                and (not expected_substr or expected_substr in bad_err),
                "badReason": bad_err,
                "expectedReasonMatch": expected_substr,
                "goodAccepted": good_err is None,
                "goodError": good_err,
            }
        )

    return {
        "v1Baseline": {
            "total": len(v1_rows),
            "matched": sum(r["matched"] for r in v1_rows),
            "goodAccepted": sum(r["expectedPass"] and r["actualPass"] for r in v1_rows),
            "goodTotal": sum(r["expectedPass"] for r in v1_rows),
            "badRejected": sum((not r["expectedPass"]) and (not r["actualPass"]) for r in v1_rows),
            "badTotal": sum(not r["expectedPass"] for r in v1_rows),
            "cases": v1_rows,
        },
        "unseenHoldout": {
            "totalPairs": len(holdout_rows),
            "badRejectedCount": sum(r["badRejected"] for r in holdout_rows),
            "goodAcceptedCount": sum(r["goodAccepted"] for r in v1_rows if False)
            + sum(r["goodAccepted"] for r in holdout_rows),
            "allPassed": all(r["badRejected"] and r["goodAccepted"] for r in holdout_rows),
            "cases": holdout_rows,
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    report = evaluate()
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(
            json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
        )
    print(json.dumps(report, ensure_ascii=False, indent=2))
    ok = (
        report["v1Baseline"]["matched"] == report["v1Baseline"]["total"]
        and report["unseenHoldout"]["allPassed"]
    )
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
