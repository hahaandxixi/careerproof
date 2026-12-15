"""Generate V2 AI evidence & task_plan drafts via real production workflow for blind review."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
from uuid import NAMESPACE_URL, uuid5

from app.agents.evidence_workflow import run_evidence_workflow
from app.agents.provider import EVIDENCE_PROMPT_VERSION, DeepSeekProvider
from app.core.config import settings
from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.evidence_context import enrich_evidence
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.resume_parser import mask_resume_text, parse_resume
from app.tools.semantic_retrieval import (
    load_local_model,
    model_available,
    retrieve_semantic_candidates,
)

EVALS_DIR = Path(__file__).resolve().parent
V1_INPUT = EVALS_DIR / "quality-blind-plan-review-input.json"


def _read_env_file(env_path: Path | None) -> dict[str, str]:
    values: dict[str, str] = {}
    if env_path is None or not env_path.is_file():
        return values
    for raw in env_path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, val = line.split("=", 1)
        values[key.strip()] = val.strip().strip('"').strip("'")
    return values


async def generate_v2_packet(output_path: Path, env_file: Path | None = None) -> dict:
    env_vars = _read_env_file(env_file)
    api_key = os.environ.get("DEEPSEEK_API_KEY") or env_vars.get("DEEPSEEK_API_KEY", "")
    base_url = (
        os.environ.get("DEEPSEEK_BASE_URL")
        or env_vars.get("DEEPSEEK_BASE_URL")
        or settings.deepseek_base_url
    )
    if not api_key:
        raise RuntimeError(
            "DEEPSEEK_API_KEY must be set in environment or passed explicitly via --env-file"
        )

    v1_data = json.loads(V1_INPUT.read_text(encoding="utf-8"))
    model = (
        load_local_model(settings.semantic_model_cache_dir)
        if model_available(settings.semantic_model_cache_dir)
        else None
    )

    out_cases: list[dict] = []
    meta_rows: list[dict] = []
    for case in v1_data["cases"]:
        cid = case["id"]
        req_info = case["requirement"]
        req = RequirementInput(
            uuid5(NAMESPACE_URL, cid),
            req_info["title"],
            req_info["skill"],
            req_info["weight"],
        )
        personal = [
            ProjectFileSnapshot(f["path"], f["content"])
            for f in case.get("personalFiles", [])
        ]
        refs = [
            ProjectFileSnapshot(f["path"], f["content"])
            for f in case.get("referenceFiles", [])
        ]
        claims = parse_resume(mask_resume_text(case["resume"]))
        semantic = None
        if model is not None:
            semantic, _ = retrieve_semantic_candidates([req], personal, model)
        match_res = match_candidate(
            [req], claims, personal, semantic_candidates=semantic, reference_files=refs
        )
        enriched = enrich_evidence(match_res, [*personal, *refs])
        outcome = None
        for _attempt in range(3):
            provider = DeepSeekProvider(
                api_key=api_key,
                base_url=base_url,
                model=settings.deepseek_model,
                timeout_seconds=60.0,
            )
            outcome = await run_evidence_workflow(enriched, provider_override=provider)
            if outcome.analysis and outcome.analysis.items and outcome.analysis.items[0].task_plan:
                break
        if not outcome.analysis or not outcome.analysis.items:
            raise RuntimeError(
                f"Case {cid} failed to produce AI analysis "
                f"(fallback={outcome.fallback_used}, reason={outcome.fallback_reason}, "
                f"skipped={outcome.skipped_reason}, stage={outcome.failure_stage})"
            )
        item = outcome.analysis.items[0]
        if item.task_plan is None:
            raise RuntimeError(f"Case {cid} returned task_plan=None")
        out_cases.append(
            {
                "id": cid,
                "requirement": req_info,
                "resume": case["resume"],
                "personalFiles": case.get("personalFiles", []),
                "referenceFiles": case.get("referenceFiles", []),
                "draft": {
                    "deliverable": item.task_plan.deliverable,
                    "steps": list(item.task_plan.steps),
                    "acceptanceChecks": list(item.task_plan.acceptance_checks),
                },
            }
        )
        meta_rows.append(
            {
                "id": cid,
                "repaired": outcome.repaired,
                "guardInterceptions": len(outcome.guard_interceptions),
                "requestCount": outcome.request_count,
                "evidenceCount": len(outcome.contexts[0].evidence) if outcome.contexts else 0,
            }
        )

    packet = {
        "kind": "production-prompt-v2-generated-drafts",
        "humanReview": False,
        "promptVersion": EVIDENCE_PROMPT_VERSION,
        "instructions": v1_data["instructions"],
        "rubric": v1_data["rubric"],
        "cases": out_cases,
    }
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(
        json.dumps(packet, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    print(
        json.dumps(
            {
                "output": str(output_path),
                "promptVersion": EVIDENCE_PROMPT_VERSION,
                "caseCount": len(out_cases),
                "generationMeta": meta_rows,
            },
            ensure_ascii=False,
            indent=2,
        )
    )
    return packet


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--output",
        type=Path,
        default=EVALS_DIR.parents[1]
        / "output/国赛优化-20261126/v2-blind-plan-review-input.json",
    )
    parser.add_argument(
        "--env-file",
        type=Path,
        default=None,
        help="Optional explicit .env file carrying evaluation DEEPSEEK_API_KEY",
    )
    args = parser.parse_args()
    asyncio.run(generate_v2_packet(args.output, env_file=args.env_file))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
