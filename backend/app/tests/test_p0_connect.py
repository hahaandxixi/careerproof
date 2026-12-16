import json
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError

from app.agents.contracts import attach_bounded_facts, validate_grounded_analysis
from app.agents.evidence_workflow import build_evidence_contexts
from app.agents.provider import (
    DeepSeekProvider,
    _attach_source_test_plans,
    _parse_evidence_analysis,
    _plan_example_instructions,
    _source_test_plan,
    evidence_analysis_messages,
)
from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.resume_parser import parse_resume


def _contexts(count=1):
    result = match_candidate(
        [
            RequirementInput(uuid4(), "有 FastAPI 接口开发实践", "FastAPI", weight)
            for weight in ([5, 3] if count == 2 else [5])
        ],
        parse_resume("熟悉 FastAPI"),
        [
            ProjectFileSnapshot(
                "app.py",
                "from fastapi import FastAPI\n"
                "app = FastAPI()\n"
                '@app.get("/health")\n'
                "def health(): pass",
            )
        ],
    )
    return build_evidence_contexts(result)


def _raw_item(context, *, plan=None, explanation="片段中存在路由声明。"):
    citation = context.evidence[0].citation_id
    item = {
        "requirement_id": context.requirement_id,
        "explanation": explanation,
        "citation_ids": [citation],
        "information_gap": "运行结果和本人贡献未核验。",
        "suggestion": "补充运行记录并说明本人贡献。",
        "confidence": 0.5,
        "rating": {
            "level": 1,
            "reason": "只确认相关线索。",
            "criteria": [
                {
                    "criterion": "relevance",
                    "supported": True,
                    "citation_ids": [citation],
                    "reason": "存在路由声明。",
                },
                {
                    "criterion": "operation",
                    "supported": False,
                    "citation_ids": [],
                    "reason": "函数体为空实现。",
                },
                {
                    "criterion": "task",
                    "supported": False,
                    "citation_ids": [],
                    "reason": "未展示完整任务。",
                },
            ],
        },
    }
    if plan is not None:
        item["task_plan"] = plan
    return item


def _answer(contexts, plans):
    return {
        "summary": "材料含路由声明，运行情况待核验。",
        "items": [
            _raw_item(context, plan=plan)
            for context, plan in zip(contexts, plans, strict=True)
        ],
    }


def _provider(answer, *, status_code=200, content=None):
    async def handler(request):
        assert str(request.url) == "https://api.deepseek.com/chat/completions"
        body = json.loads(request.content)
        assert body["model"] == "deepseek-flash"
        return httpx.Response(
            status_code,
            json={
                "model": "deepseek-flash",
                "choices": [
                    {
                        "message": {
                            "content": (
                                content
                                if content is not None
                                else json.dumps(answer, ensure_ascii=False)
                            )
                        }
                    }
                ],
                "usage": {"prompt_tokens": 30, "completion_tokens": 20},
            },
        )

    return DeepSeekProvider(
        api_key="synthetic-deepseek-key",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        transport=httpx.MockTransport(handler),
        max_attempts=1,
    )


def _plan_with_example(example, *, steps=None, checks=None, deliverable="核对记录.csv"):
    return {
        "steps": steps or ["待测假设：旧自由文本预期返回 ['B']"],
        "acceptance_checks": checks or ["旧检查：结果应为 ['B']"],
        "deliverable": deliverable,
        "example": example,
    }


def _failing_examples():
    return [
        "score>=7",
        {
            "kind": "normal",
            "records": [{"id": "A", "score": 3}],
            "rules": [
                {"effect": "include", "when": [{"field": "score", "operator": ">=", "value": 7}]}
            ],
            "expected": {"status": "return", "value": ["A"]},
        },
        {
            "kind": "normal",
            "records": [{"id": "A", "score": 7}],
            "rules": [
                {"effect": "include", "when": [{"field": "score", "operator": "~", "value": 7}]}
            ],
            "expected": {"status": "return", "value": ["A"]},
        },
        {
            "kind": "normal",
            "records": [{"id": "A", "score": 7}],
            "expected": {"status": "return", "value": ["A"]},
        },
        {"kind": "boundary"},
    ]


def test_plan_example_prompt_keeps_old_contract_and_documents_compact_example():
    prompt = _plan_example_instructions()
    for phrase in (
        "分列正常、边界、异常用例",
        "每例写具体输入与预期并逐项对照原文条件",
        "<不含相等，<=含相等，>不含相等，>=含相等",
        "原文规定的非法项须预期具体异常，不得仍给出正常汇总",
        "边界例输入须恰等于阈值或端点",
        "预期须由同一组条件复算",
        "只写验证步骤，不猜返回值",
    ):
        assert phrase in prompt
    assert "example" in prompt
    assert "records" in prompt and "rules" in prompt and "expected" in prompt
    assert "实测留空" in prompt
    for literal in ("库存", "订单", "测温", "temperature_anomalies"):
        assert literal not in prompt


@pytest.mark.asyncio
async def test_provider_structured_example_generates_readable_pending_steps():
    contexts = _contexts()
    example = {
        "kind": "normal",
        "records": [
            {"id": "A", "score": 7},
            {"id": "B", "score": 3},
            {"id": "C", "score": 9},
        ],
        "rules": [
            {"effect": "include", "when": [{"field": "score", "operator": ">=", "value": 7}]}
        ],
        "expected": {"status": "return", "value": ["A", "C"]},
    }
    plan = _plan_with_example(example)
    analysis = await _provider(_answer(contexts, [plan])).analyze_evidence(
        contexts=contexts
    )
    result_plan = analysis.items[0].task_plan
    assert result_plan is not None
    assert result_plan.deliverable == "核对记录.csv"
    assert result_plan.steps[0].startswith("待测输入（正常用例）")
    assert "保留" in result_plan.steps[1] and "include" not in result_plan.steps[1]
    assert "实测留空待核验" in result_plan.steps[1]
    assert any("实测留空" in step for step in result_plan.steps)
    joined = " ".join(
        [result_plan.deliverable, *result_plan.steps, *result_plan.acceptance_checks]
    )
    assert "旧自由文本" not in joined and "旧检查" not in joined
    assert "A(score=7)" in joined and "score>=7" in joined
    assert "['A', 'C']" in joined
    assert "实测留空" in joined
    validate_grounded_analysis(contexts, analysis)


@pytest.mark.asyncio
async def test_provider_aggregate_example_renders_sum_and_ignores_old_text():
    contexts = _contexts()
    example = {
        "kind": "normal",
        "records": [
            {"id": "o1", "status": "paid", "amount": 60},
            {"id": "o2", "status": "paid", "amount": 40},
            {"id": "o3", "status": "unpaid", "amount": -5},
        ],
        "rules": [
            {"effect": "include", "when": [{"field": "status", "operator": "==", "value": "paid"}]}
        ],
        "aggregate": {"field": "amount"},
        "expected": {"status": "return", "value": 100},
    }
    plan = _plan_with_example(
        example,
        steps=["旧步骤：合计应为 999"],
        checks=["旧检查：合计为 999"],
        deliverable="汇总核对.csv",
    )
    analysis = await _provider(_answer(contexts, [plan])).analyze_evidence(
        contexts=contexts
    )
    result_plan = analysis.items[0].task_plan
    assert result_plan is not None
    assert result_plan.deliverable == "汇总核对.csv"
    joined = " ".join([*result_plan.steps, *result_plan.acceptance_checks])
    assert "汇总amount=100" in joined
    assert "999" not in joined
    assert "待测" in joined and "实测留空" in joined
    validate_grounded_analysis(contexts, analysis)


@pytest.mark.asyncio
@pytest.mark.parametrize("bad_example", _failing_examples())
async def test_provider_bad_or_malformed_example_drops_only_plan_and_keeps_old_plan(
    bad_example,
):
    contexts = _contexts(2)
    bad_plan = _plan_with_example(bad_example)
    old_plan = {
        "steps": ["待测假设：FastAPI() → app"],
        "acceptance_checks": ["逐项核对预期与实测。"],
        "deliverable": "核对记录.csv",
    }
    analysis = await _provider(
        _answer(contexts, [bad_plan, old_plan])
    ).analyze_evidence(contexts=contexts)
    assert analysis.items[0].task_plan is None
    assert analysis.items[0].explanation == "片段中存在路由声明。"
    assert analysis.items[0].rating is not None
    assert analysis.items[0].rating.level == 1
    assert analysis.items[0].citation_ids == [contexts[0].evidence[0].citation_id]
    kept = analysis.items[1].task_plan
    assert kept is not None
    assert kept.steps == ["待测假设：FastAPI() → app"]
    assert kept.acceptance_checks == ["逐项核对预期与实测。"]
    assert kept.deliverable == "核对记录.csv"
    validate_grounded_analysis(contexts, analysis)


@pytest.mark.asyncio
async def test_provider_null_example_keeps_legacy_task_plan_shape():
    contexts = _contexts()
    old_plan = {
        "steps": ["待测假设：FastAPI() → app"],
        "acceptance_checks": ["逐项核对预期与实测。"],
        "deliverable": "核对记录.csv",
        "example": None,
    }
    analysis = await _provider(_answer(contexts, [old_plan])).analyze_evidence(
        contexts=contexts
    )
    kept = analysis.items[0].task_plan
    assert kept is not None
    assert kept.steps == old_plan["steps"]
    assert kept.acceptance_checks == old_plan["acceptance_checks"]
    assert kept.deliverable == old_plan["deliverable"]
    validate_grounded_analysis(contexts, analysis)


@pytest.mark.asyncio
async def test_provider_keeps_p0_03_overlong_plan_drop_after_example_connect():
    contexts = _contexts(2)
    good = {
        "steps": ["待测假设：FastAPI() → app"],
        "acceptance_checks": ["逐项核对预期与实测。"],
        "deliverable": "核对记录.csv",
    }
    overlong = {
        "steps": ["待测假设：" + "字" * 196],
        "acceptance_checks": ["逐项核对预期与实测。"],
        "deliverable": "核对记录.csv",
    }
    analysis = await _provider(
        _answer(contexts, [good, overlong])
    ).analyze_evidence(contexts=contexts)
    assert analysis.items[0].task_plan is not None
    assert analysis.items[1].task_plan is None
    assert analysis.items[1].explanation == "片段中存在路由声明。"
    assert analysis.items[1].rating is not None


@pytest.mark.asyncio
async def test_provider_still_raises_for_other_schema_errors_after_bad_example():
    contexts = _contexts()
    bad_item = _raw_item(
        contexts[0],
        plan=_plan_with_example("not-a-structured-example"),
    )
    bad_item["rating"]["level"] = 4
    with pytest.raises(ValidationError):
        await _provider(
            {"summary": "材料含路由声明，运行情况待核验。", "items": [bad_item]}
        ).analyze_evidence(contexts=contexts)


@pytest.mark.asyncio
async def test_provider_invalid_json_exception_is_preserved():
    contexts = _contexts()
    with pytest.raises(ValueError, match="not valid JSON"):
        await _provider({}, content="{bad json").analyze_evidence(contexts=contexts)


def test_parse_evidence_analysis_drops_bad_plan_without_mutating_other_items():
    contexts = _contexts(2)
    bad_plan = _plan_with_example(
        {
            "kind": "normal",
            "records": [{"id": "A", "score": 7}],
            "rules": [
                {"effect": "include", "when": [{"field": "score", "operator": ">=", "value": 7}]}
            ],
            "expected": {"status": "return", "value": ["B"]},
        }
    )
    old_plan = {
        "steps": ["待测假设：FastAPI() → app"],
        "acceptance_checks": ["逐项核对预期与实测。"],
        "deliverable": "核对记录.csv",
    }
    answer = _answer(contexts, [bad_plan, old_plan])
    analysis = _parse_evidence_analysis(
        {**answer, "model": "deepseek-flash", "usage": {"input_tokens": 1, "output_tokens": 1}}
    )
    assert analysis.items[0].task_plan is None
    assert analysis.items[1].task_plan is not None
    assert answer["items"][0]["task_plan"]["example"] is not None
    validate_grounded_analysis(contexts, analysis)


@pytest.mark.asyncio
async def test_regular_plan_rejects_incorrect_totals_and_inventory_matches():
    """Replay two bad predictions without losing the other report fields."""
    items = {
        "kind": "boundary",
        "records": [{"id": sku, "qty": qty} for sku, qty in zip("ABC", (5, 10, 3), strict=True)],
        "rules": [{"effect": "include", "when": [{"field": "qty", "operator": "<", "value": 5}]}],
        "expected": {"status": "return", "value": ["A", "C"]},
    }
    paid = {"field": "status", "operator": "==", "value": "paid"}
    orders = {
        "kind": "normal",
        "records": [
            {"status": "paid", "amount": 100},
            {"status": "unpaid", "amount": 200},
            {"status": "paid", "amount": -1},
        ],
        "rules": [
            {
                "effect": "error",
                "when": [paid, {"field": "amount", "operator": "<", "value": 0}],
                "error_type": "ValueError",
            },
            {"effect": "include", "when": [paid]},
        ],
        "aggregate": {"field": "amount"},
        "expected": {"status": "return", "value": 100},
    }
    contexts = _contexts(2)
    plans = [_plan_with_example(items), _plan_with_example(orders)]
    rejected = await _provider(_answer(contexts, plans)).analyze_evidence(contexts=contexts)
    assert len(rejected.items) == 2
    assert all(i.task_plan is None and i.citation_ids and i.explanation for i in rejected.items)

    items["expected"]["value"] = ["C"]
    orders["records"].pop()
    corrected = [_plan_with_example(items), _plan_with_example(orders)]
    kept = await _provider(_answer(contexts, corrected)).analyze_evidence(contexts=contexts)
    assert "['C']" in "".join(kept.items[0].task_plan.steps)
    assert "100" in "".join(kept.items[1].task_plan.steps)


def test_structured_plan_field_only_on_standard_requests():
    contexts = _contexts()
    ordinary = evidence_analysis_messages(contexts)[0]["content"]
    bounded = evidence_analysis_messages(attach_bounded_facts(contexts))[0]["content"]
    assert "deliverable:string,example?:object" in ordinary
    assert "task_plan.example" in ordinary
    assert "task_plan.example" not in bounded and "example?:object" not in bounded
    assert "response_shape" in bounded


def test_generated_steps_do_not_need_duplicate_free_text_expectations():
    spec = {
        "kind": "boundary",
        "records": [{"id": "Z", "n": 4}, {"id": "B", "n": 5}, {"id": "A", "n": 3}],
        "rules": [{"effect": "include", "when": [{"field": "n", "operator": "<", "value": 5}]}],
        "expected": {"status": "return", "value": ["Z", "A"]},
    }
    plan = {"deliverable": "核对记录.csv", "steps": [], "acceptance_checks": [], "example": spec}
    contexts = _contexts()
    answer = _parse_evidence_analysis({**_answer(contexts, [plan]), "model": "deepseek-flash"})
    saved = answer.items[0].task_plan
    assert saved is not None and len(saved.steps) == 2
    assert "B(n=5)" in saved.steps[0] and "预期返回['Z', 'A']" in saved.steps[1]
    assert "实测、差异" in saved.acceptance_checks[0]
    validate_grounded_analysis(contexts, answer)


def test_numeric_hint_needs_relevant_personal_source_and_preserves_other_items():
    context = _contexts()[0]
    evidence = context.evidence[0].model_copy(update={
        "file_path": "filter.py",
        "snippet": "def choose(rows, cutoff):\n    return [k for k, v in rows if v < cutoff]",
    })
    numerical = context.model_copy(update={
        "requirement_title": "筛选低于阈值的条目",
        "verdict": "partial",
        "evidence": [evidence],
    })
    reference = numerical.model_copy(update={
        "evidence": [evidence.model_copy(update={"provenance": "reference"})],
    })
    numeric_prompt = evidence_analysis_messages([numerical])[0]["content"]
    assert "task_plan:{deliverable:string,example:object}" in numeric_prompt
    assert "task_plan:{steps:string[]" not in numeric_prompt
    messages = evidence_analysis_messages([numerical, reference, context])
    rows = json.loads(messages[1]["content"])["requirements"]
    assert rows[0]["numeric_example"] is True
    assert all("numeric_example" not in row for row in rows[1:])
    assert "numeric_example" not in evidence_analysis_messages([reference])[0]["content"]
    bounded = evidence_analysis_messages(attach_bounded_facts([numerical]))
    assert "numeric_example" not in bounded[0]["content"]


def _case_with_error():
    return {
        "kind": "boundary",
        "records": [{"id": "X", "weight": 5}, {"id": "Y", "weight": 3}],
        "rules": [
            {"effect": "include", "when": [{"field": "weight", "operator": "<", "value": 5}]},
            {"effect": "error", "error_type": "ValueError",
             "when": [{"field": "weight", "operator": "<", "value": 0}]},
        ],
        "expected": {"status": "return", "value": ["Y"]},
        "invalid": {"id": "Z", "weight": -2},
    }


def test_plan_renders_a_separate_checked_exception_not_in_the_normal_sum():
    plan = {"deliverable": "tests.csv", "example": _case_with_error()}
    parsed = _parse_evidence_analysis({**_answer(_contexts(), [plan]), "model": "deepseek-flash"})
    steps = parsed.items[0].task_plan.steps
    assert len(steps) == 3 and "Z(" not in steps[0]
    assert "预期返回['Y']" in steps[1]
    assert "Z(weight=-2)" in steps[2] and "预期抛出 ValueError" in steps[2]


@pytest.mark.parametrize("invalid", [{"id": "Z", "weight": 0}, {"id": "Z"}, [[]], None])
def test_invalid_exception_example_cannot_introduce_an_unverified_result(invalid):
    plan = {"deliverable": "tests.csv", "example": {**_case_with_error(), "invalid": invalid}}
    parsed = _parse_evidence_analysis({**_answer(_contexts(), [plan]), "model": "deepseek-flash"})
    saved = parsed.items[0].task_plan
    assert len(saved.steps) == 2
    assert "预期返回['Y']" in saved.steps[1] and "Z(" not in "".join(saved.steps)
    assert "异常样例无法复算" in saved.acceptance_checks[-1]
    assert parsed.items[0].explanation == "片段中存在路由声明。"


def test_unusable_second_example_never_weakens_matching_rules_on_main_input():
    spec = _case_with_error()
    spec["records"][1]["weight"] = -1
    spec["invalid"] = {"id": "Z", "weight": 4}
    plan = {"deliverable": "tests.csv", "example": spec}
    parsed = _parse_evidence_analysis({**_answer(_contexts(), [plan]), "model": "deepseek-flash"})
    assert parsed.items[0].task_plan is None
    assert parsed.items[0].rating.level == 1


def test_missing_error_rule_only_removes_the_extra_row():
    spec = _case_with_error()
    spec["rules"] = spec["rules"][:1]
    plan = {"deliverable": "tests.csv", "example": spec}
    contexts = _contexts()
    parsed = _parse_evidence_analysis({**_answer(contexts, [plan]), "model": "deepseek-flash"})
    saved = parsed.items[0].task_plan
    assert "预期返回['Y']" in saved.steps[1] and len(saved.steps) == 2
    assert "异常样例无法复算" in saved.acceptance_checks[-1]
    validate_grounded_analysis(contexts, parsed)


def _local_context(source, *, title="按原顺序筛选低于上限的条目并保留输入输出记录"):
    context = _contexts()[0]
    evidence = context.evidence[0].model_copy(update={
        "file_path": "filter.py",
        "snippet": source,
        "context_complete": True,
        "unit_complete": True,
        "truncated_lines": 0,
        "provenance": "portfolio",
    })
    return context.model_copy(update={
        "requirement_title": title, "skill": "Python", "verdict": "partial",
        "evidence": [evidence],
    })


def _filter_source(condition="value < limit"):
    return (
        "def pick(rows, limit):\n"
        "    results = []\n"
        "    for name, value in rows:\n"
        f"        if {condition}:\n"
        "            results.append(name)\n"
        "    return results\n"
    )


@pytest.mark.parametrize(("comparison", "equal"), [
    ("value < limit", "[]"), ("limit > value", "[]"),
    ("value <= limit", "['M']"), ("limit <= value", "['M']"),
])
@pytest.mark.asyncio
async def test_local_filter_uses_actual_comparison_not_the_task_title(comparison, equal):
    context = _local_context(_filter_source(comparison))
    messages = evidence_analysis_messages([context])
    row = json.loads(messages[1]["content"])["requirements"][0]
    assert row["local_test_citation"] == context.evidence[0].citation_id
    assert "local_test_citation" not in evidence_analysis_messages(
        attach_bounded_facts([context])
    )[1]["content"]
    raw = _answer([context], [None])
    answer = await _provider(raw).analyze_evidence(contexts=[context])
    plan = answer.items[0].task_plan
    assert plan is not None
    assert f"pick([('M',4)],4) → {equal}" in plan.steps[1]
    assert "本地按引用条件推算" in plan.acceptance_checks[0]
    assert "尚未运行" in plan.acceptance_checks[0] and "实测与差异留空" in plan.acceptance_checks[0]
    assert answer.items[0].rating.level == 1
    assert answer.items[0].explanation == raw["items"][0]["explanation"]


@pytest.mark.parametrize("source", [
    _filter_source("value <= limit + 1"),
    _filter_source("authorized(value)"),
    _filter_source("value < limit and value != 2"),
    _filter_source().replace("results.append(name)", "results.append(value)"),
    _filter_source().replace("append(name)", "append(name, key=True)"),
    _filter_source().replace("return results", "results.reverse()\n    return results"),
    _filter_source().replace("return results", "return sorted(results)"),
    _filter_source().replace("for name, value", "for name, limit"),
    _filter_source().replace("name, value", "name, name"),
    _filter_source().replace("results = []", "results = ['other']"),
    "@decorator\n" + _filter_source(),
    _filter_source().replace("    results =", "    side_effect()\n    results ="),
    "def unfinished(",
])
def test_unknown_filter_does_not_get_a_local_result(source):
    assert _source_test_plan(_local_context(source)) is None


def test_unavailable_and_unrelated_sources_cannot_supply_local_plan():
    context = _local_context(_filter_source())
    for changes in (
        {"context_complete": False}, {"truncated_lines": 1}, {"provenance": "reference"},
    ):
        evidence = context.evidence[0].model_copy(update=changes)
        assert _source_test_plan(context.model_copy(update={"evidence": [evidence]})) is None
    assert _source_test_plan(context.model_copy(update={"verdict": "gap"})) is None
    assert _source_test_plan(_local_context(_filter_source(), title="设计用户界面")) is None
    assert _source_test_plan(context.model_copy(update={"evidence": context.evidence * 2})) is None


def test_local_plan_requires_the_same_requirement_and_its_own_citation():
    context = _local_context(_filter_source())
    for changes in (
        {"citation_ids": []}, {"citation_ids": ["R2-E2"]},
        {"requirement_id": "another"}, {"information_gap": None},
    ):
        item = {**_raw_item(context), **changes}
        _attach_source_test_plans({"items": [item]}, [context])
        assert "task_plan" not in item


def test_multiple_filters_can_use_reversed_comparisons_and_shuffled_names():
    source = _filter_source("floor > value or value >= ceiling").replace(
        "pick(rows, limit)", "alerts(rows, floor, ceiling)"
    )
    _, plan = _source_test_plan(_local_context(source))
    assert "alerts(" in plan["steps"][0]
    assert "→ ['Z', 'D', 'A']" in plan["steps"][0]
    assert "→ ['D']" in plan["steps"][1]
    assert not any("ValueError" in t for t in plan["steps"])


def test_conditional_sum_uses_actual_fields_and_error_guards():
    source = (
        "def count_points(rows):\n"
        "    overall = 0\n"
        "    for item in rows:\n"
        "        if item['category'] != 'active':\n"
        "            continue\n"
        "        points = item['points']\n"
        "        if type(points) is not int or points < 0:\n"
        "            raise ValueError('invalid')\n"
        "        overall += points\n"
        "    return overall\n"
    )
    _, plan = _source_test_plan(_local_context(source, title="按类别筛选并汇总"))
    assert "count_points(" in plan["steps"][0] and "'category':'active'" in plan["steps"][0]
    assert "'points':8" in plan["steps"][0] and "→ 9" in plan["steps"][0]
    assert "→ 0" in plan["steps"][1]
    assert "'points':-1" in plan["steps"][2] and plan["steps"][2].count("ValueError") == 2
    for mutation in (
        source.replace("+= points", "+= points * 2"),
        source.replace("overall = 0", "overall = 10"),
        source.replace("points < 0", "points <= 0"),
        source.replace("points = item", "other = item"),
        source.replace("item['points']", "item['category']"),
        source.replace("category", "secret"),
        source.replace("continue", "break"),
    ):
        assert _source_test_plan(_local_context(mutation)) is None


def test_whole_rows_wrap_before_the_maximum_length_without_losing_expectations():
    records = [
        {"id": f"item-{i:012d}", "status": "active", "value": 12500.5} for i in range(5)
    ]
    spec = {
        "kind": "normal",
        "records": records,
        "rules": [
            {"effect": "include", "when": [{"field": "value", "operator": ">", "value": 1}]}
        ],
        "expected": {"status": "return", "value": [row["id"] for row in records]},
    }
    plan = {"deliverable": "tests.csv", "example": spec}
    parsed = _parse_evidence_analysis({**_answer(_contexts(), [plan]), "model": "deepseek-flash"})
    saved = parsed.items[0].task_plan
    assert len(saved.steps) == 3 and all(len(step) <= 200 for step in saved.steps)
    assert saved.steps[1].startswith("续上组输入")
    for row in records:
        assert sum(row["id"] in step for step in saved.steps) == 2


def test_filter_alone_must_not_replace_a_compound_plan_on_repair():
    title = "用 Python 按阈值筛选记录，并说明缓存失效和失败重试"
    context = _local_context(_filter_source(), title=title)
    assert _source_test_plan(context) is None
    messages = evidence_analysis_messages([context])
    assert "local_test_citation" not in json.loads(messages[1]["content"])["requirements"][0]
    item = _raw_item(context)
    plan = {
        "deliverable": "筛选及缓存验证记录",
        "steps": ["核对输入和筛选条件", "核对缓存失效和失败重试过程"],
        "acceptance_checks": ["对照原始记录逐项比较"],
    }
    item["task_plan"] = plan
    _attach_source_test_plans({"items": [item]}, [context])
    assert item["task_plan"] == plan


def test_finite_check_before_type_cannot_predict_a_later_exception():
    source = _filter_source().replace(
        "        if value < limit:",
        "        if not math.isfinite(value):\n"
        "            raise ValueError('non finite')\n"
        "        if not isinstance(value, int):\n"
        "            raise ValueError('not an int')\n"
        "        if value < limit:",
    )
    _, plan = _source_test_plan(_local_context(source))
    assert all("ValueError" not in step for step in plan["steps"])


def test_supported_item_does_not_invent_a_gap_to_force_a_local_plan():
    context = _local_context(_filter_source()).model_copy(update={"verdict": "supported"})
    item = {**_raw_item(context), "information_gap": None, "suggestion": None}
    _attach_source_test_plans({"items": [item]}, [context])
    assert "task_plan" not in item
    assert item["information_gap"] is None
