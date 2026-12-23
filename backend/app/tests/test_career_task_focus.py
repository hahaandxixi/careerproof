"""Career guidance must tie a concrete next step to the right requirement."""

from uuid import UUID

import pytest

from app.agents.provider import _redact_external_value
from app.services.career_planning import (
    CareerPlanContractError,
    CareerTaskEvidenceGapConflict,
    _planning_input,
    career_runtime_plan_without_implementation,
    validate_plan,
)
from app.tests.test_career_binding_v25 import _advice, _job


def _api_job():
    job = _job()
    job.requirements = [
        job.requirements[0].model_copy(update={
            "requirement_id": UUID(int=i),
            "skill": skill,
            "text": f"核对 {skill} 材料",
            "rule_verdict": verdict,
            "weight": weight,
            "is_required": i != 3,
        })
        for i, (skill, verdict, weight) in enumerate([
            ("FastAPI", "claimed_only", 4),
            ("pytest", "claimed_only", 3),
            ("Redis", "gap", 5),
            ("SQL", "partial", 2),
        ], 1)
    ]
    job.evidence = [job.evidence[0].model_copy(update={"requirement_id": UUID(int=4)})]
    job.requirement_count = job.assessed_count = 4
    job.supported_count = 0
    job.claimed_count = 2
    return job


def test_focus_is_one_required_gap_without_borrowing_another_reference():
    job = _api_job()
    original = job.model_dump()
    sent = _redact_external_value(_planning_input([job], []))["jobs"][0]
    assert job.model_dump() == original
    assert sent["taskFocus"]["requirementId"] == str(job.requirements[0].requirement_id)
    assert sent["taskFocus"]["citationIds"] == []
    assert "基础知识点" in sent["taskFocus"]["action"]
    assert sent["citationPolicy"] == {"allowedIds": ["J1-E1"], "citationRequired": True}
    job.requirements[0].skill = "SQL"
    assert _planning_input([job], [])["jobs"][0]["taskFocus"]["citationIds"] == []
    for row in job.requirements[:3]:
        row.is_required = False
    focus = _planning_input([job], [])["jobs"][0]["taskFocus"]
    assert focus["citationIds"] == ["J1-E1"] and "片段" in focus["action"]


def test_unknown_rules_and_legacy_ids_do_not_invent_a_binding():
    job = _api_job()
    job.evidence = []
    job.requirements = job.requirements[:1]
    req = job.requirements[0]
    req.rule_verdict = "unsupported"
    focus = _planning_input([job], [])["jobs"][0]["taskFocus"]
    assert "值得了解" in focus["action"] and not focus["citationIds"]
    req.requirement_id = None
    assert _planning_input([job], [])["jobs"][0]["taskFocus"] is None


def test_named_sources_allow_an_unrelated_optional_extra_but_not_its_execution():
    job = _api_job()
    advice = _advice(job)
    item = advice.advice[0]
    item.task_plan.deliverable = (
        "FastAPI 预约接口源码文件（含路由与处理函数）、pytest 测试文件，"
        "以及可选的 Redis 缓存模块。"
    )
    item.task_plan.steps = [
        "在 FastAPI 应用中绑定预约路由。",
        "编写 pytest 用例覆盖正常和重复预约。",
        "运行用例并保留结果。",
    ]
    validate_plan(advice, [job])
    item.citation_ids = ["another-job"]
    with pytest.raises(CareerPlanContractError, match="unknown_or_cross_job_citation"):
        validate_plan(advice, [job])
    item.citation_ids = ["J1-E1"]
    item.task_plan.steps.append("执行 Redis 并上传日志")
    with pytest.raises(CareerTaskEvidenceGapConflict) as caught:
        validate_plan(advice, [job])
    assert caught.value.skill == "Redis"
    assert caught.value.claim == "执行 Redis 并上传日志"


@pytest.mark.parametrize(("skill", "delivery", "step"), [
    ("FastAPI", "FastAPI 预约接口源码文件", "绑定路由并处理请求"),
    ("pytest", "pytest 测试文件", "覆盖重复请求"),
    ("pytest", "回归测试记录", "编写 pytest 用例核对重复请求"),
    ("Redis", "缓存变更说明", "提交 Redis 客户端调用代码"),
    ("Flask", "一份 Flask 路由代码", "展示请求参数校验"),
    ("Flask", "一份 Flask 接口实现代码", "不要只提交运行日志"),
])
def test_explicit_source_or_named_implementation_is_actionable(skill, delivery, step):
    assert not career_runtime_plan_without_implementation(
        delivery, [step, "运行测试并保存输出"], skill=skill,
    )


@pytest.mark.parametrize(("skill", "delivery", "step"), [
    ("Redis", "可选的 Redis 源码", "运行 Redis 并提交结果"),
    ("Redis", "Redis 日志", "可选提交 Redis 读写代码"),
    ("Redis", "Redis 日志", "提交 Redis 读写代码（可选）"),
    ("Redis", "Redis 日志", "同学建议提交 Redis 源码"),
    ("Redis", "Redis 日志", "无需提交 Redis 代码"),
    ("Redis", "Redis 源码", "只提交运行日志"),
    ("Redis", "Redis 日志", "提供 Python 代码并运行 Redis"),
    ("Redis", "Redis 日志", "提交 Redis 代码的运行日志"),
    ("Redis", "Redis 日志", "提交 Redis 读写脚本的运行日志"),
    ("Redis", "Redis 源码", "无需提交 Redis 代码"),
    ("Redis", "Redis 测试用例", "执行现有用例并保存结果"),
    ("pytest", "pytest 输出", "不编写 pytest 用例"),
    ("pytest", "运行记录", "执行已存在的 pytest 用例"),
    ("FastAPI", "FastAPI 代码截图", "核对响应"),
    ("FastAPI", "运行结果", "提供 FastAPI 接口源码文件的测试结果"),
    ("SQL", "查询结果", "可选提交 SQL 查询代码"),
])
def test_non_mandatory_or_unrelated_work_is_not_implementation(skill, delivery, step):
    assert career_runtime_plan_without_implementation(
        delivery, [step, "运行并保存输出"], skill=skill,
    )
