"""Offline contract checks for manual review of unsupported requirements."""

import pytest

from app.agents.contracts import (
    AIRating,
    AIRequirementAnalysis,
    CriterionDecision,
    EvidenceAnalysis,
    EvidenceCandidate,
    EvidenceTaskPlan,
    RequirementEvidenceContext,
    validate_grounded_analysis,
)


@pytest.fixture
def review():
    clue = EvidenceCandidate(
        citation_id="R1-E1", file_path="cases.txt", line_start=1, line_end=1,
        evidence_type="retrieved_context", strength="low", snippet="任务接口用例设计。",
    )
    context = RequirementEvidenceContext(
        requirement_id="first", requirement_title="接口正常及异常路径测试",
        skill="接口测试", verdict="unsupported", rule_score=0, claimed=False,
        rating_rubric={"version": "synthetic"}, rating_ceiling=None,
        evidence=[
            clue,
            clue.model_copy(update={"citation_id": "R1-E2", "provenance": "reference"}),
        ],
    )
    item = AIRequirementAnalysis(
        requirement_id="first", explanation="接口测试仍需人工核对。",
        information_gap="尚未核对实际响应。", suggestion="核对删除任务的接口响应。",
        confidence=0.5,
        rating=AIRating(
            level=None, reason="未核实个人实践。",
            criteria=[
                CriterionDecision(criterion=key, supported=False, reason="待人工复核。")
                for key in ("relevance", "operation", "task")
            ],
        ),
    )
    return context, EvidenceAnalysis(summary="待核对材料。", model="synthetic", items=[item])


@pytest.mark.parametrize(("field", "text"), [
    ("suggestion", "核对删除任务的接口响应。"),
    ("suggestion", "核对移除任务的接口响应。"),
    ("suggestion", "按岗位要求核对删除任务的接口响应是否符合接口要求。"),
    ("suggestion", "排查与本项无关的测试噪声。"),
    ("information_gap", "尚未提供删除任务前后的记录。"),
    ("explanation", "删除任务接口的状态码仍待核对。"),
])
def test_manual_verification_keeps_requirement_unrated(review, field, text):
    context, answer = review
    item = answer.items[0]
    setattr(item, field, text)
    validate_grounded_analysis([context], answer)
    assert context.verdict == "unsupported" and context.rule_score == 0
    assert item.rating.level is None and not any(c.supported for c in item.rating.criteria)


@pytest.mark.parametrize("text", [
    "该技能与岗位要求无关。",
    "该项不是岗位要求。",
    "建议从岗位要求中移除该项。",
    "从岗位要求中删除任务的接口响应。",
    "建议删除这项接口测试要求。",
    "删除任务的接口响应这一要求。",
    "核对删除任务的接口响应，并移除这项要求。",
    "核对移除任务的接口响应。这项技能与岗位无关。",
    "建议删除。",
])
def test_job_requirement_still_cannot_be_dismissed(review, text):
    context, answer = review
    answer.items[0].suggestion = text
    with pytest.raises(ValueError, match="contradicted an explicit job requirement"):
        validate_grounded_analysis([context], answer)


def test_plan_steps_do_not_exempt_the_rest_of_the_plan(review):
    context, answer = review
    plan = EvidenceTaskPlan(
        deliverable="接口核验表", steps=["核对删除任务的接口响应。"],
        acceptance_checks=["记录实际状态码与预期结果的对照。"],
    )
    answer.items[0].task_plan = plan
    validate_grounded_analysis([context], answer, enforce_plan_completeness=True)
    plan.acceptance_checks.append("从岗位要求中删除该技能。")
    with pytest.raises(ValueError, match="contradicted an explicit job requirement"):
        validate_grounded_analysis([context], answer, enforce_plan_completeness=True)


@pytest.mark.parametrize(("ids", "message"), [
    (["R1-E1"], "personal evidence for an unevidenced requirement"),
    (["R2-E1"], "unknown or cross-requirement citation"),
    (["R1-E2", "R1-E2"], "duplicate citations"),
    (["invalid"], "unknown or cross-requirement citation"),
])
def test_operational_language_does_not_unlock_citations(review, ids, message):
    context, answer = review
    answer.items[0].citation_ids = ids
    with pytest.raises(ValueError, match=message):
        validate_grounded_analysis([context], answer)


def test_reference_cannot_be_used_to_award_personal_credit(review):
    context, answer = review
    item = answer.items[0]
    item.citation_ids = ["R1-E2"]
    validate_grounded_analysis([context], answer)
    item.rating.level = 1
    item.rating.criteria[0].supported = True
    item.rating.criteria[0].citation_ids = ["R1-E2"]
    with pytest.raises(ValueError, match="citations cannot support this evidence tier"):
        validate_grounded_analysis([context], answer)


def test_inline_citation_must_be_declared(review):
    context, answer = review
    answer.items[0].suggestion = "核对删除任务的接口响应（R1-E2）。"
    with pytest.raises(ValueError, match="prose citations do not match"):
        validate_grounded_analysis([context], answer)
