"""Project saved match report records into their API response models."""

from __future__ import annotations

from app.models.analysis import MatchItem, MatchReport, SkillEvidence
from app.schemas.analysis import CareerTaskPlan, CodeEvidenceView, MatchItemView, MatchReportSummary
from app.services.task_plan_review import reread_ai_task_plan_warning
from app.tools.evidence_levels import classify_evidence
from app.tools.function_coverage import redundant_source_request


def project_report_summary(report: MatchReport) -> MatchReportSummary:
    metadata = report.analysis_metadata or {}
    return MatchReportSummary(
        id=report.id,
        task_id=report.analysis_task_id,
        job_id=report.job_id,
        job_title=report.job_snapshot.get("title", "历史岗位"),
        job_category=report.job_snapshot.get("category", "other"),
        candidate_id=report.candidate_ref,
        candidate_name=report.candidate_name or "历史用户",
        overall_score=report.overall_score,
        summary=report.summary,
        analysis_mode=metadata.get("mode", "rules"),
        ai_provider=metadata.get("provider"),
        ai_model=metadata.get("model"),
        ai_fallback_used=metadata.get("fallbackUsed", False),
        evidence_context_version=metadata.get("evidenceContextVersion"),
        created_at=report.created_at,
    )


def project_report_item(item: MatchItem, evidence: SkillEvidence | None = None) -> MatchItemView:
    snapshot = item.evidence_snapshot or {}
    ai = snapshot.get("ai") or {}
    evidence_list = [
        CodeEvidenceView.model_validate(e) for e in snapshot.get("evidenceList", [])
    ]
    primary_source = (
        CodeEvidenceView.model_validate(snapshot["evidence"]) if snapshot.get("evidence") else None
    )
    raw_task_plan = ai.get("taskPlan")
    task_plan = None
    task_plan_warning = None
    if raw_task_plan is not None:
        try:
            task_plan = CareerTaskPlan.model_validate(raw_task_plan)
        except (TypeError, ValueError):
            task_plan_warning = "AI任务草稿格式无效，请重新核对原建议。"
        else:
            task_plan_warning = reread_ai_task_plan_warning(
                task_plan, requirement_title=snapshot.get("requirementTitle", ""),
                evidence_list=evidence_list or ([primary_source] if primary_source else []),
            )
    return MatchItemView(
        **classify_evidence(
            snapshot, item.verdict, evidence.confirmation_status.value if evidence else None
        ),
        requirement_id=item.requirement_id,
        requirement_title=snapshot.get("requirementTitle", ""),
        skill=snapshot.get("skill", ""),
        claimed=snapshot.get("claimed", False),
        claim_text=snapshot.get("claimText"),
        evidence=primary_source,
        evidence_list=evidence_list,
        verdict=item.verdict,
        ai_confidence=item.ai_confidence,
        rule_base_score=item.rule_base_score,
        weight=item.weight,
        final_score=item.final_score,
        explanation=item.explanation,
        formula_version=item.formula_version,
        evidence_id=item.evidence_id,
        confirmation_status=evidence.confirmation_status if evidence else None,
        confirmed_at=evidence.confirmed_at if evidence else None,
        reviewer_note=evidence.reviewer_note if evidence else None,
        ai_explanation=ai.get("explanation"),
        ai_citation_ids=ai.get("citationIds", []),
        ai_information_gap=ai.get("informationGap"),
        ai_suggestion=ai.get("suggestion"),
        ai_task_plan=task_plan,
        ai_task_plan_warning=task_plan_warning,
        ai_suggestion_redundant=bool(
            ai.get("suggestion") and redundant_source_request(ai["suggestion"], evidence_list)
        ),
        ai_status=ai.get("status", "not_used"),
        ai_origin=ai.get("origin"),
        function_source_coverage=ai.get("functionSourceCoverage", []),
        file_source_coverage=ai.get("fileSourceCoverage", []),
    )
