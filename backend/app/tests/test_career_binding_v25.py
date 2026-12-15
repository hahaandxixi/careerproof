"""Planning input and comparisons must preserve requirement-level identity."""

from uuid import UUID

import pytest

from app.agents.provider import _redact_external_value
from app.schemas.analysis import CareerPlanAnalysis, JobRecommendationResult, JobRecommendationView
from app.services.career_planning import (
    CareerPlanContractError,
    CareerTaskEvidenceGapConflict,
    _planning_input,
    compare_plans,
    validate_plan,
)


def _job():
    return JobRecommendationView(
        job_id=UUID(int=700),
        job_title="数据工程师",
        company_name="测试单位",
        category="data_analysis",
        city="深圳",
        employment_type="internship",
        priority="medium",
        assessed_count=12,
        requirement_count=12,
        supported_count=2,
        partial_count=1,
        claimed_count=0,
        requirements=[
            {
                "requirementId": UUID(int=i),
                "text": f"汇总第 {i} 类数据",
                "skill": "SQL",
                "weight": 2,
                "isRequired": True,
                "ruleVerdict": "supported" if i in (7, 9) else "partial" if i == 12 else "gap",
            }
            for i in range(1, 13)
        ],
        evidence=[
            {
                "requirementId": UUID(int=i),
                "citationId": f"J1-E{index}",
                "skill": "SQL",
                "filePath": "queries.sql",
                "lineStart": i,
                "lineEnd": i,
                "strength": "medium" if i == 12 else "high",
                "explanation": "有查询",
                "snippet": f"select count(*) from t{i}",
            }
            for index, i in enumerate((9, 12, 7), 1)
        ],
    )


def _advice(job):
    return CareerPlanAnalysis.model_validate(
        {
            "comparison": "已见查询片段，运行还需核对。",
            "focusJobId": job.job_id,
            "advice": [
                {
                    "jobId": job.job_id,
                    "reason": "提供了查询片段。",
                    "keyGap": "还需补上第一类查询。",
                    "nextTask": "提交查询与结果。",
                    "citationIds": ["J1-E1"],
                    "taskPlan": {
                        "deliverable": "SQL 查询代码与运行日志",
                        "steps": ["提供 SQL 查询代码", "保存查询输出"],
                        "acceptanceChecks": ["可复查查询与输出"],
                    },
                }
            ],
        }
    )


def test_prompt_keeps_all_three_linked_rows_in_five_even_after_redaction():
    job = _job()
    original = job.model_dump()
    sent = _redact_external_value(_planning_input([job], []))["jobs"][0]
    assert sent["supportedCount"] == 2 and sent["partialCount"] == 1
    ids = [r["requirementId"] for r in sent["requirements"]]
    assert ids == [str(UUID(int=i)) for i in (1, 2, 7, 9, 12)]
    assert sent["citationPolicy"]["allowedIds"] == ["J1-E1", "J1-E2", "J1-E3"]
    assert len(sent["evidence"]) == 3
    for ref in sent["evidence"]:
        expected_id = str(UUID(int=ref["lines"][0]))
        assert ref["requirementId"] == expected_id and expected_id in ids
    assert job.model_dump() == original


@pytest.mark.parametrize(
    "bad", ["orphan", "wrong_row", "missing", "wrong_skill", "duplicate", "duplicate_citation"]
)
def test_ambiguous_or_unbound_source_is_rejected_before_planning_and_on_read(bad):
    job = _job()
    source = job.evidence[0]
    if bad == "orphan":
        source.requirement_id = UUID(int=90)
    elif bad == "wrong_row":
        source.requirement_id = job.requirements[0].requirement_id
    elif bad == "wrong_skill":
        source.skill = "Python"
    elif bad == "duplicate":
        job.requirements[0].requirement_id = source.requirement_id
    elif bad == "duplicate_citation":
        job.evidence[1].citation_id = source.citation_id
    else:
        source.requirement_id = None
    with pytest.raises(CareerPlanContractError):
        _planning_input([job], [])
    with pytest.raises(CareerPlanContractError):
        validate_plan(_advice(job), [job])


def test_same_skill_in_another_row_cannot_excuse_missing_code():
    job = _job()
    advice = _advice(job)
    validate_plan(advice, [job])
    plan = advice.advice[0].task_plan
    plan.deliverable = "SQL 运行日志"
    plan.steps = ["执行 SQL 并保存结果"]
    with pytest.raises(CareerTaskEvidenceGapConflict):
        validate_plan(advice, [job])


def test_legacy_combined_count_never_looks_like_a_drop_and_cites_remain_job_level():
    current = JobRecommendationResult(summary="当前", recommendations=[_job()])
    old = current.model_copy(deep=True)
    job = old.recommendations[0]
    job.partial_count = None
    job.supported_count = 3
    job.priority = "high"
    job.claimed_count = 1
    job.evidence[0].file_path = "previous.py"
    for row in [*job.requirements, *job.evidence]:
        row.requirement_id = None
    frozen = old.model_dump()
    validate_plan(_advice(job), [job])
    (change,) = compare_plans(old, current)
    assert change.previous_supported_count is None
    assert change.current_supported_count == 2
    assert "3→2" not in change.detail and "不直接比较" in change.detail
    assert "→" not in change.detail and change.previous_priority is None
    assert (
        not change.evidence_ids and "新增" not in change.detail and "不再出现" not in change.detail
    )
    (absent,) = compare_plans(old, JobRecommendationResult(summary="暂无"))
    assert absent.previous_supported_count is None
    assert not change.requirements_changed and not change.materials_changed
    assert old.model_dump() == frozen


def test_partial_changes_do_not_increment_full_support():
    current = JobRecommendationResult(summary="当前", recommendations=[_job()])
    old = current.model_copy(deep=True)
    job = old.recommendations[0]
    job.partial_count = 0
    job.requirements[-1].rule_verdict = "gap"
    job.evidence.pop(1)
    (change,) = compare_plans(old, current)
    assert "部分支持的要求 0→1 项" in change.detail
    assert change.previous_supported_count == change.current_supported_count == 2
    assert change.evidence_ids == ["J1-E2"]
