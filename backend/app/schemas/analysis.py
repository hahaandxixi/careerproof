from __future__ import annotations

from datetime import datetime
from typing import Annotated, Literal
from uuid import UUID

from pydantic import Field, StrictBool, StringConstraints, model_validator

from app.models.enums import ConfirmationStatus, TaskStatus
from app.schemas.common import APIModel
from app.schemas.visual import VisualReviewView


class MaterialSelection(APIModel):
    resume_version_id: UUID
    project_version_ids: list[UUID] = Field(default_factory=list, max_length=10)


class MatchCreate(MaterialSelection):
    job_id: UUID
    external_ai_consent: StrictBool = False
    use_previous_report: StrictBool = False

    @model_validator(mode="before")
    @classmethod
    def unambiguous_selection(cls, data):
        # Both naming styles are supported. Do not silently prefer one consent
        # or set of materials over a second value in the same request.
        if isinstance(data, dict) and any(
            field.alias != name and name in data and field.alias in data
            for name, field in cls.model_fields.items()
        ):
            raise ValueError("岗位、材料和授权选项请各提交一次。")
        return data


class JobRecommendationRequest(MaterialSelection):
    recommendation_ai_consent: StrictBool = False
    desired_role: str = Field(default="", max_length=60)
    desired_city: str = Field(default="", max_length=40)
    limit: int = Field(default=5, ge=1, le=10)


class CareerPlanRequest(JobRecommendationRequest):
    external_ai_consent: bool = False
    # Idempotency key may travel in the body as well as X-Idempotency-Key; the
    # header wins when both are present.
    idempotency_key: str | None = Field(default=None, min_length=1, max_length=200)


class RecommendationEvidence(APIModel):
    requirement_id: UUID | None = None
    citation_id: str | None = None
    project_file_id: UUID | None = None
    project_version_id: UUID | None = None
    skill: str
    file_path: str
    line_start: int
    line_end: int
    strength: str
    explanation: str
    snippet: Annotated[str, StringConstraints(strip_whitespace=False)] = ""
    content_hash: str = ""


class RecommendationRequirement(APIModel):
    requirement_id: UUID | None = None
    text: str
    skill: str
    weight: int
    is_required: bool
    rule_verdict: str


class JobRecommendationView(APIModel):
    match_reasons: list[str] = Field(default_factory=list)
    job_id: UUID
    job_title: str
    company_name: str
    category: str
    city: str
    employment_type: str
    priority: str
    assessed_count: int
    requirement_count: int
    supported_count: int
    # Older saved plans combined full and partial support. None is not a zero count.
    partial_count: int | None = Field(default=None, ge=0)
    claimed_count: int
    matched_skills: list[str] = Field(default_factory=list)
    gaps: list[str] = Field(default_factory=list)
    requirements: list[RecommendationRequirement] = Field(default_factory=list)
    evidence: list[RecommendationEvidence] = Field(default_factory=list)
    requirements_truncated: bool | None = Field(
        default=None, description="岗位要求超过 12 项预览上限。历史结果未记录时未知。"
    )
    evidence_truncated: bool | None = Field(
        default=None,
        description=(
            "仅在已展示要求中，可引用的主证据超过 3 条。每项至多一条，历史结果未记录时未知。"
        ),
    )


class ReportMaterial(APIModel):
    kind: str
    id: UUID
    title: str
    version_number: int
    material_role: Literal["portfolio", "reference"] | None = None
    content_hash: str


class JobRecommendationResult(APIModel):
    ranking_source: Literal["local", "ai", "fallback"] = "local"
    ranking_model: str | None = None
    ranking_task_id: UUID | None = None
    primary_direction: str | None = None
    summary: str
    materials: list[ReportMaterial] = Field(default_factory=list)
    skipped_project_count: int | None = Field(default=None, ge=0)
    recommendations: list[JobRecommendationView] = Field(default_factory=list)


class CareerTaskPlan(APIModel):
    deliverable: str = Field(min_length=1, max_length=200)
    steps: list[str] = Field(min_length=1, max_length=4)
    acceptance_checks: list[str] = Field(min_length=1, max_length=4)


class CareerAdvice(APIModel):
    job_id: UUID
    reason: str = Field(min_length=1, max_length=300)
    key_gap: str = Field(min_length=1, max_length=300)
    next_task: str = Field(min_length=1, max_length=300)
    task_plan: CareerTaskPlan | None = None
    citation_ids: list[str] = Field(default_factory=list, max_length=3)


class CareerPlanAnalysis(APIModel):
    comparison: str = Field(min_length=1, max_length=600)
    focus_job_id: UUID | None = None
    advice: list[CareerAdvice] = Field(min_length=1, max_length=3)


class CareerPlanChange(APIModel):
    job_id: UUID
    job_title: str
    status: Literal["current", "not_in_current"] = "current"
    previous_supported_count: int | None = None
    current_supported_count: int | None = None
    previous_priority: str | None = None
    current_priority: str | None = None
    detail: str
    materials_changed: bool = False
    requirements_changed: bool = False
    job_details_changed: bool = False
    evidence_ids: list[str] = Field(default_factory=list)


class CareerValidationIssue(APIModel):
    reason: str = Field(min_length=1, max_length=200)
    rejected_claim: str = Field(min_length=1, max_length=220)
    citation_ids: list[str] = Field(default_factory=list, max_length=3)


class CareerPlanResult(JobRecommendationResult):
    plan_id: UUID | None = None
    previous_plan_id: UUID | None = None
    ai_plan: CareerPlanAnalysis | None = None
    partial_advice: list[CareerAdvice] | None = Field(default=None, max_length=3)
    ai_fallback_used: bool = False
    ai_status: str = "not_requested"
    ai_model: str | None = None
    ai_usage: dict | None = None
    ai_validation_issues: list[CareerValidationIssue] = Field(default_factory=list, max_length=3)
    changes: list[CareerPlanChange] = Field(default_factory=list)


class TaskAccepted(APIModel):
    task_id: UUID
    status: TaskStatus


class AgentStepView(APIModel):
    step: int
    event_type: str
    name: str
    detail: str
    payload: dict = Field(default_factory=dict)


class CodeEvidenceView(APIModel):
    citation_id: str | None = None
    provenance: Literal["portfolio", "reference"] = "portfolio"
    context_complete: bool = False
    unit_complete: bool | None = None
    truncated_lines: int | None = None
    context_note: str = "历史引用未核验上下文完整性"
    function_line_start: int | None = None
    function_line_end: int | None = None
    source_line_count: int | None = None
    skill: str
    evidence_type: str
    file_path: str
    line_start: int
    line_end: int
    snippet: Annotated[str, StringConstraints(strip_whitespace=False)]
    strength: str
    explanation: str
    content_hash: str
    project_file_id: UUID | None = None
    project_version_id: UUID | None = None
    source_id: UUID | None = None


class MatchPreviewItem(APIModel):
    requirement_id: UUID
    requirement_title: str
    claim_text: str | None
    verdict: str
    evidence_list: list[CodeEvidenceView]
    ai_status: Literal["pending", "validated", "fallback", "not_used"]
    ai_explanation: str | None = None
    ai_citation_ids: list[str] = Field(default_factory=list)


class MatchPreview(APIModel):
    external_ai_consent: bool
    job_title: str
    materials: list[ReportMaterial]
    items: list[MatchPreviewItem] = Field(default_factory=list)
    provider: str | None = None
    fallback_used: bool = False


class AnalysisTaskView(APIModel):
    id: UUID
    task_type: str
    status: TaskStatus
    progress: int
    current_step: str | None
    error_message: str | None
    total_cost_rmb: str
    created_at: datetime
    started_at: datetime | None
    completed_at: datetime | None
    report_id: UUID | None = None
    explanation_source_report_id: UUID | None = None
    match_job_id: UUID | None = None
    match_external_ai_consent: bool | None = None
    # Async flows hand the client a business result handle on task.completed
    # (career plan id for POST /career-plans/async) instead of a report.
    result_id: UUID | None = None
    match_preview: MatchPreview | None = None
    steps: list[AgentStepView] = Field(default_factory=list)


class MatchItemView(APIModel):
    evidence_level_source: str = "rules"
    skill_path: list[str] = Field(default_factory=list)
    rating_criteria: list[dict] = Field(default_factory=list)
    evidence_level: int | None = Field(default=None, ge=1, le=5)
    evidence_level_label: str = "待评估"
    evidence_level_reason: str = ""
    evidence_level_gap: str = ""
    evidence_level_version: str = "practice-evidence-v2"
    requirement_id: UUID
    requirement_title: str
    skill: str
    claimed: bool
    claim_text: str | None
    evidence: CodeEvidenceView | None
    evidence_list: list[CodeEvidenceView]
    verdict: str
    ai_confidence: float | None
    rule_base_score: float
    weight: int
    final_score: float | None
    explanation: str
    formula_version: str
    evidence_id: UUID | None = None
    confirmation_status: ConfirmationStatus | None = None
    confirmed_at: datetime | None = None
    reviewer_note: str | None = None
    ai_explanation: str | None = None
    ai_citation_ids: list[str] = Field(default_factory=list)
    ai_information_gap: str | None = None
    ai_suggestion: str | None = None
    ai_task_plan: CareerTaskPlan | None = None
    ai_task_plan_warning: str | None = None
    ai_suggestion_redundant: bool = False
    ai_status: str = "not_used"
    ai_origin: str | None = None
    function_source_coverage: list[dict] = Field(default_factory=list)
    file_source_coverage: list[dict] = Field(default_factory=list)


class EvidenceReviewUpdate(APIModel):
    status: ConfirmationStatus
    note: str | None = Field(default=None, max_length=1000)


class MatchReportSummary(APIModel):
    id: UUID
    task_id: UUID
    job_id: UUID
    job_title: str
    job_category: str
    candidate_id: str
    candidate_name: str
    overall_score: float | None
    summary: str
    analysis_mode: str = "rules"
    ai_provider: str | None = None
    ai_model: str | None = None
    ai_fallback_used: bool = False
    evidence_context_version: str | None = None
    created_at: datetime


class MatchReportVerdictCounts(APIModel):
    """Per-report verdict tallies; ``claimedOnly`` comes from the camel alias."""

    supported: int = 0
    partial: int = 0
    claimed_only: int = 0
    gap: int = 0
    unsupported: int = 0
    total: int = 0


class MatchReportHistorySummary(MatchReportSummary):
    """List-only facts; do not add new fields to old application snapshots."""

    materials: list[ReportMaterial] = Field(default_factory=list)
    job_report_count: int
    is_latest_for_job: bool
    record_provenance: Literal["test_fixture"] | None = None
    # Optional so stored responses and older clients keep validating unchanged.
    verdict_counts: MatchReportVerdictCounts | None = None


class EvidenceActionView(APIModel):
    requirement_id: UUID
    requirement_title: str
    skill: str
    weight: int
    current_level: int | None = None
    source: Literal["ai_suggestion", "rules", "review"]
    evidence_gap: str
    action: str
    citation_ids: list[str] = Field(default_factory=list)


class MatchReportView(MatchReportSummary):
    # Historical frozen snapshots predate this field; unknown must not become revision 1.
    review_revision: int | None = Field(default=None, ge=1)
    visual_claims: list[VisualReviewView] = Field(default_factory=list)
    materials: list[ReportMaterial] = Field(default_factory=list)
    gaps: list[str]
    claimed_only: list[str]
    items: list[MatchItemView]
    ai_usage: dict | None = None
    ai_tool_calls: list[dict] = Field(default_factory=list)
    ai_process: dict[str, str | None] = Field(default_factory=dict)
    retrieval_summary: dict | None = None
    guard_audit: dict | None = None
    action_plan: list[EvidenceActionView] = Field(default_factory=list)
