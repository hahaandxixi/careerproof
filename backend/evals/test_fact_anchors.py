from __future__ import annotations

import ast
import asyncio
import copy
import json
import re
from types import SimpleNamespace

import httpx
import pytest
from pydantic import ValidationError

from app.agents.contracts import (
    AIRequirementAnalysis,
    EvidenceAnalysis,
    EvidenceCandidate,
    EvidenceTaskPlan,
    ModelUsage,
    RequirementEvidenceContext,
    attach_bounded_facts,
    overclaim_flags,
    validate_grounded_analysis,
)
from app.agents.evidence_workflow import (
    _FORMAT_REPAIR_FEEDBACK,
    run_evidence_workflow,
)
from app.agents.provider import (
    OpenAICompatibleProvider,
    UsageRecord,
    evidence_analysis_messages,
)
from app.core.config import settings

ORDER_SNIPPET = (
    "def total_paid_cents(orders):\n"
    "    total = 0\n"
    "    for order in orders:\n"
    '        if order["status"] != "paid":\n'
    "            continue\n"
    '        cents = order["amount_cents"]\n'
    "        if type(cents) is not int or cents < 0:\n"
    '            raise ValueError("invalid amount")\n'
    "        total += cents\n"
    "    return total\n"
)


def _evidence(citation_id: str, *, provenance: str = "portfolio", context_complete: bool = True):
    return EvidenceCandidate(
        citation_id=citation_id,
        file_path="paid_orders.py",
        line_start=1,
        line_end=9,
        evidence_type="function_definition",
        strength="strong",
        snippet=ORDER_SNIPPET,
        context_complete=context_complete,
        unit_complete=context_complete,
        provenance=provenance,
    )


def _context(
    *,
    requirement_id: str = "1",
    verdict: str = "supported",
    ceiling: int | None = 3,
    evidence: list[EvidenceCandidate] | None = None,
) -> RequirementEvidenceContext:
    return RequirementEvidenceContext(
        requirement_id=requirement_id,
        requirement_title="用 Python 筛选已支付订单并汇总金额",
        skill="Python",
        verdict=verdict,
        rule_score=0.8,
        claimed=True,
        evidence=evidence if evidence is not None else [_evidence("R1-E1")],
        rating_ceiling=ceiling,
    )


def _analysis(*items: AIRequirementAnalysis) -> EvidenceAnalysis:
    return EvidenceAnalysis(
        summary="材料展示了订单筛选与金额汇总代码，运行结果待核验。",
        items=list(items),
        model="test-model",
    )


def _item(
    *,
    requirement_id: str = "1",
    explanation: str = "函数跳过未支付订单并累加金额，实际执行结果待核验。",
    citation_ids: list[str] | None = None,
) -> AIRequirementAnalysis:
    return AIRequirementAnalysis(
        requirement_id=requirement_id,
        explanation=explanation,
        citation_ids=citation_ids or [],
        confidence=0.7,
    )


def test_bounded_facts_are_compact_and_whitelist_scoped():
    context = _context(
        verdict="unsupported",
        ceiling=None,
        evidence=[_evidence("R1-E1"), _evidence("R1-E2", provenance="reference")],
    )
    before = context.model_dump()
    attached = attach_bounded_facts([context])[0]
    assert attached.bounded_facts == {"R1-E2": (1, 9)}
    assert attached.rating_ceiling is None
    assert context.model_dump() == before
    assert attached.evidence == context.evidence
    assert "补齐" in attached.plan_checks


def test_anchor_and_original_snippet_share_the_same_source():
    import json

    from app.agents.provider import evidence_analysis_messages

    context = _context()
    contexts = attach_bounded_facts([context])
    payload = json.loads(evidence_analysis_messages(contexts)[1]["content"])["requirements"][0]
    assert payload["bounded_facts"] == {"R1-E1": [1, 9]}
    assert list(payload["bounded_facts"]) == payload["citation_policy"]["allowed_ids"]
    assert payload["plan_checks"].count("手算") == 1
    assert payload["evidence"][0]["snippet"] == ORDER_SNIPPET
    assert "bounded_facts" not in context.model_dump()
    validate_grounded_analysis([context], _analysis(_item(citation_ids=["R1-E1"])))


@pytest.mark.parametrize("citation_ids", [[], ["R1-E9"], ["R2-E1"], ["R1-E1", "R1-E1"]])
def test_missing_or_invalid_citation_is_never_inferred(citation_ids):
    contexts = attach_bounded_facts([_context()])
    with pytest.raises(ValueError, match="citation"):
        validate_grounded_analysis(contexts, _analysis(_item(citation_ids=citation_ids)))


@pytest.mark.parametrize("claim", ["汇总金额为 999。", "计算结果等于999。", "测试全部通过。"])
def test_rejects_unsupported_facts(claim):
    item = _item(citation_ids=["R1-E1"], explanation=claim)
    with pytest.raises(ValueError):
        validate_grounded_analysis(attach_bounded_facts([_context()]), _analysis(item))


def test_pending_check_is_not_a_claim():
    item = _item(citation_ids=["R1-E1"], explanation="是否汇总金额为 999，仍待核验。")
    validate_grounded_analysis(attach_bounded_facts([_context()]), _analysis(item))


def test_plan_checks_locks_source_positions_and_reviewable_skeleton():
    contexts = attach_bounded_facts([_context()])
    guide = contexts[0].plan_checks
    for phrase in (
        "bounded_facts",
        "骨架",
        "样例编号",
        "输入",
        "预期",
        "实测",
        "差异",
        "记录格式",
        "判断标准",
        "手算",
        "原顺序",
        "乱序",
        "越界",
        "异常",
        "待测假设",
        "待核验",
        "不得",
    ):
        assert phrase in guide
    assert guide.count("手算") == 1
    assert ORDER_SNIPPET not in guide
    assert contexts[0].bounded_facts == {"R1-E1": (1, 9)}


def test_concrete_hypothetical_plan_is_accepted():
    plan = EvidenceTaskPlan(
        deliverable=(
            "待补充 paid_orders_record.csv 记录文件，使用表格格式，含样例编号、输入、"
            "预期、实测、差异五列，实测与差异留待运行后填写。"
        ),
        steps=[
            (
                "待测假设样例 A：输入订单 [(已支付, 500 分), (未支付, 300 分)]，"
                "手算预期仅汇总已支付订单，500 分，待运行核验。"
            ),
            (
                "待测假设样例 B：输入订单 [(已支付, 500 分), (已支付, -50 分)]，"
                "预期触发 ValueError 异常，实测与差异留待运行后填写。"
            ),
        ],
        acceptance_checks=[
            (
                "核对样例 A 的实测结果与手算预期是否一致，未支付订单是否不计入；"
                "不一致时在差异列写明原因。"
            ),
            "核对样例 B 的异常类型是否为 ValueError，异常与正常返回分开记录。",
        ],
    )
    item = AIRequirementAnalysis(
        requirement_id="1",
        explanation="函数跳过未支付订单并累加金额，实际执行结果待核验。",
        citation_ids=["R1-E1"],
        information_gap="未见实际运行的输入输出记录。",
        suggestion="建议补充标注为待测假设的输入输出记录，实测结果留待运行核验。",
        task_plan=plan,
        confidence=0.7,
    )
    validate_grounded_analysis(attach_bounded_facts([_context()]), _analysis(item))
    assert overclaim_flags(plan.deliverable, planned_execution=True) == []
    assert all(overclaim_flags(step, planned_execution=True) == [] for step in plan.steps)
    assert all(
        overclaim_flags(check, planned_execution=True) == [] for check in plan.acceptance_checks
    )


@pytest.mark.parametrize(
    ("text", "label"),
    [
        ("测试已通过。", "execution_claim"),
        ("函数运行成功。", "execution_claim"),
        ("实测结果为 500 分。", "execution_claim"),
        ("已运行混合样例并保存记录。", "execution_claim"),
        ("已补充测试运行记录。", "execution_claim"),
        ("补证计划证明函数正确。", "execution_claim"),
        ("候选人负责并贡献了订单汇总功能。", "authorship_claim"),
    ],
)
def test_runtime_or_contribution_overclaim_is_still_blocked(text, label):
    assert label in overclaim_flags(text)
    plan = EvidenceTaskPlan(
        deliverable="待补充输入输出记录文件",
        steps=[text],
        acceptance_checks=["核对每条输入、预期、实测与差异记录是否对应。"],
    )
    item = AIRequirementAnalysis(
        requirement_id="1",
        explanation="函数跳过未支付订单并累加金额，实际执行结果待核验。",
        citation_ids=["R1-E1"],
        task_plan=plan,
        confidence=0.7,
    )
    with pytest.raises(ValueError):
        validate_grounded_analysis(attach_bounded_facts([_context()]), _analysis(item))


def test_pending_plan_does_not_weaken_explanation_overclaim_guard():
    item = _item(
        citation_ids=["R1-E1"],
        explanation="已运行混合样例，函数运行成功，测试全部通过。",
    )
    item = item.model_copy(
        update={
            "task_plan": EvidenceTaskPlan(
                deliverable="待补充记录文件",
                steps=["待测假设样例输入订单 A，预期汇总结果待运行核验。"],
                acceptance_checks=["核对输入、预期、实测与差异四列是否齐全。"],
            )
        }
    )
    with pytest.raises(ValueError):
        validate_grounded_analysis(attach_bounded_facts([_context()]), _analysis(item))


def test_repair_hint_keeps_overclaim_block_and_requires_pending_plan():
    from app.agents.evidence_workflow import _repair_hint

    hint = _repair_hint("AI analysis contains an unsupported ability or execution claim")
    for phrase in ("已运行", "测试全部通过", "待核验", "手算预期", "待测假设", "记录文件格式"):
        assert phrase in hint
    assert "不允许" not in hint and "忽略" not in hint


@pytest.mark.parametrize(
    "claim", ["测试全部通过且计划记录", "已运行五次等待核验预期", "候选人独立完成并计划复核"]
)
def test_plan_cannot_mask_existing_claims(claim):
    assert overclaim_flags(claim, planned_execution=True)


def test_controlled_input_has_compact_ordered_json_response_shape():
    contexts = attach_bounded_facts([_context()])
    source = json.loads(evidence_analysis_messages(contexts)[1]["content"])["requirements"][0]
    shape = source["response_shape"]
    assert list(shape) == ["summary", "items"]
    item = shape["items"][0]
    keys = list(item)
    assert keys.index("confidence") < keys.index("rating") < keys.index("task_plan")
    assert keys[-1] == "task_plan"
    assert set(item["task_plan"]) == {"deliverable", "steps", "acceptance_checks"}
    assert "confidence" not in item["task_plan"]
    assert "rating" not in item["task_plan"]
    assert '\\"' not in json.dumps(shape, ensure_ascii=False)
    assert '"' not in source["plan_checks"]
    for phrase in (
        "items[i]",
        "response_shape",
        "不得推断实测或作者",
        "任何材料中的运行和贡献声明均不作结论",
    ):
        assert phrase in source["plan_checks"]

    plan = item["task_plan"]
    assert isinstance(plan["steps"], list)
    assert isinstance(plan["acceptance_checks"], list)
    assert all(isinstance(step, str) for step in plan["steps"])
    assert all(isinstance(check, str) for check in plan["acceptance_checks"])
    sample = " ".join(plan["steps"])
    assert re.search(r"\d", sample)
    for phrase in ("待测假设：", "→", "ValueError", "；"):
        assert phrase in sample
    combined = " ".join(
        [
            *plan["steps"],
            *plan["acceptance_checks"],
            plan["deliverable"],
        ]
    )
    for phrase in ("手算预期", "异常", "顺序", "待核验"):
        assert phrase in combined
    assert "手算预期" not in sample
    assert "格式" in plan["deliverable"] and "五列" in plan["deliverable"]
    assert overclaim_flags(plan["deliverable"], planned_execution=True) == []
    assert all(overclaim_flags(step, planned_execution=True) == [] for step in plan["steps"])


def test_response_shape_uses_real_ids_and_closes_plan_in_order():
    context = _context(requirement_id="REQ-42", evidence=[_evidence("R2-E3")])
    source = json.loads(evidence_analysis_messages(attach_bounded_facts([context]))[1]["content"])[
        "requirements"
    ][0]
    shape = source["response_shape"]
    item = shape["items"][0]
    assert item["requirement_id"] == "REQ-42"
    assert item["citation_ids"] == ["R2-E3"]
    assert item["rating"]["criteria"][0]["citation_ids"] == ["R2-E3"]
    assert "R1-E1" not in json.dumps(shape, ensure_ascii=False)
    plan = item["task_plan"]
    assert list(plan) == ["steps", "acceptance_checks", "deliverable"]
    assert len(plan["acceptance_checks"]) == 1
    assert isinstance(plan["deliverable"], str) and plan["deliverable"]
    sample = " ".join(plan["steps"])
    for phrase in ("待测假设：", "→", "ValueError", "；"):
        assert phrase in sample
    combined = " ".join(
        [
            *plan["steps"],
            *plan["acceptance_checks"],
            plan["deliverable"],
        ]
    )
    for phrase in (
        "正常",
        "恰好边界",
        "两侧越界",
        "ValueError",
        "乱序",
        "原顺序",
        "非升序",
    ):
        assert phrase in combined
    assert all(
        phrase not in sample for phrase in ("手算预期", "恰好边界", "两侧越界", "乱序", "非升序")
    )
    guide = source["plan_checks"]
    for phrase in (
        "steps、acceptance_checks、deliverable",
        "acceptance_checks 以 ] 闭合",
        "两个对象（} }）、items 数组（]）和根对象（}）",
        "至少两个命中项且非排序",
        "恰好边界",
        "确切异常类型",
        "不得套用写死编号",
        "不得写已运行、通过测试、满足要求",
    ):
        assert phrase in guide


def test_response_shape_does_not_leak_citations_for_unevidenced_requirement():
    context = _context(requirement_id="7", verdict="gap", ceiling=None, evidence=[])
    source = json.loads(evidence_analysis_messages(attach_bounded_facts([context]))[1]["content"])[
        "requirements"
    ][0]
    shape = source["response_shape"]
    item = shape["items"][0]
    assert item["requirement_id"] == "7"
    assert item["citation_ids"] == []
    assert all(decision["citation_ids"] == [] for decision in item["rating"]["criteria"])
    assert not re.search(r"R\d+-E\d+", json.dumps(shape, ensure_ascii=False))


def _rating_payload() -> dict:
    return {
        "level": 1,
        "reason": "片段显示相关线索，实质操作与完整任务未见。",
        "criteria": [
            {
                "criterion": "relevance",
                "supported": True,
                "citation_ids": ["R1-E1"],
                "reason": "片段包含订单筛选代码。",
            },
            {
                "criterion": "operation",
                "supported": False,
                "citation_ids": [],
                "reason": "未见实质操作记录。",
            },
            {
                "criterion": "task",
                "supported": False,
                "citation_ids": [],
                "reason": "未见完整任务实现。",
            },
        ],
    }


def _nested_plan_item() -> dict:
    return {
        "requirement_id": "1",
        "explanation": "函数跳过未支付订单并累加金额，实际执行结果待核验。",
        "citation_ids": ["R1-E1"],
        "information_gap": "未见实际运行的输入输出记录。",
        "suggestion": "建议补充标注为待测假设的输入输出记录，实测结果留待运行核验。",
        "task_plan": {
            "deliverable": "待补充 paid_orders_record.csv 记录文件，表格格式，"
            "含样例编号/输入/预期/实测/差异五列，实测与差异留待运行后填写。",
            "steps": [
                "待测假设输入订单 [(已支付, 500 分), (未支付, 300 分)]，"
                "手算预期仅汇总已支付订单 500 分，待运行核验。",
                "待测假设异常输入负数金额，预期触发 ValueError，实测留待运行后填写。",
            ],
            "acceptance_checks": ["核对输入、预期、实测、差异五列及异常类型是否对应。"],
            "confidence": 0.7,
            "rating": _rating_payload(),
        },
    }


def _analysis_payload(item: dict) -> dict:
    return {
        "summary": "材料展示了订单筛选与金额汇总代码，运行结果待核验。",
        "items": [item],
        "model": "test-model",
    }


def test_exact_misplaced_confidence_and_rating_unwrap_before_strict_validation():
    payload = _nested_plan_item()
    analysis = EvidenceAnalysis.model_validate(_analysis_payload(payload))
    item = analysis.items[0]
    assert item.confidence == 0.7
    assert item.rating is not None and item.rating.level == 1
    assert item.task_plan is not None
    assert list(item.task_plan.model_dump()) == [
        "deliverable",
        "steps",
        "acceptance_checks",
    ]
    assert "confidence" in payload["task_plan"]
    assert "confidence" not in payload
    validate_grounded_analysis(attach_bounded_facts([_context()]), analysis)


def _mutate_nested_item(mutator):
    item = copy.deepcopy(_nested_plan_item())
    mutator(item)
    with pytest.raises(ValidationError):
        EvidenceAnalysis.model_validate(_analysis_payload(item))


@pytest.mark.parametrize(
    "mutator",
    [
        pytest.param(lambda item: item.__setitem__("confidence", 0.6), id="outer-confidence"),
        pytest.param(lambda item: item.__setitem__("rating", None), id="outer-rating"),
        pytest.param(lambda item: item["task_plan"].pop("rating"), id="missing-inner-rating"),
        pytest.param(
            lambda item: item["task_plan"].pop("confidence"), id="missing-inner-confidence"
        ),
        pytest.param(lambda item: item["task_plan"].pop("steps"), id="missing-plan-field"),
        pytest.param(
            lambda item: item["task_plan"].__setitem__("note", "x"), id="extra-plan-field"
        ),
        pytest.param(lambda item: item.__setitem__("note", "x"), id="extra-item-field"),
        pytest.param(
            lambda item: item["task_plan"].__setitem__("confidence", 1.5), id="bad-confidence"
        ),
        pytest.param(
            lambda item: item["task_plan"]["rating"].__setitem__("note", "x"),
            id="extra-rating-field",
        ),
        pytest.param(
            lambda item: item["task_plan"].__setitem__("steps", [{"x": 1}]), id="object-step"
        ),
    ],
)
def test_misplaced_plan_normalization_rejects_conflicts_and_ambiguous_shapes(mutator):
    _mutate_nested_item(mutator)


class _FormatFaultProvider(OpenAICompatibleProvider):
    name = "compatible"
    model = "test-model"

    def __init__(self):
        self.outcomes = []
        self.calls = []
        self.progress_callback = None
        self.durable_observer = None
        self.request_usages = []
        self.usage_records = []
        self.request_seq = 0
        self.last_usage = None
        self.last_finish_reason = None
        self.input_preflights = []
        self.json_repair_count = 0

    async def analyze_evidence(
        self,
        *,
        contexts,
        validation_feedback=None,
        previous_analysis=None,
        input_token_limit=None,
        output_token_limit=None,
    ):
        self.calls.append(
            {
                "contexts": contexts,
                "validation_feedback": validation_feedback,
                "previous_analysis": previous_analysis,
                "input_token_limit": input_token_limit,
                "output_token_limit": output_token_limit,
            }
        )
        outcome = self.outcomes[len(self.calls) - 1]
        if outcome.record_usage:
            usage = ModelUsage(
                input_tokens=outcome.input_tokens,
                output_tokens=outcome.output_tokens,
                latency_ms=7,
            )
            self.request_seq += 1
            self.last_usage = usage
            self.last_finish_reason = "stop"
            self.request_usages.append(usage)
            self.usage_records.append(UsageRecord(self.request_seq, outcome.usage_present, usage))
        if outcome.error is not None:
            raise outcome.error
        return outcome.analysis.model_copy(update={"usage": usage})


def _outcome(
    *,
    analysis=None,
    error=None,
    input_tokens=100,
    output_tokens=20,
    record_usage=True,
    usage_present=True,
):
    return SimpleNamespace(
        analysis=analysis,
        error=error,
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        record_usage=record_usage,
        usage_present=usage_present,
    )


def _valid_analysis(citation_ids: list[str] | None = None) -> EvidenceAnalysis:
    return EvidenceAnalysis(
        summary="材料展示了订单筛选与金额汇总代码，运行结果待核验。",
        model="test-model",
        usage=ModelUsage(input_tokens=30, output_tokens=10, latency_ms=5),
        items=[
            AIRequirementAnalysis(
                requirement_id="1",
                explanation="函数跳过未支付订单并累加金额，实际执行结果待核验。",
                citation_ids=citation_ids if citation_ids is not None else ["R1-E1"],
                information_gap="未见实际运行的输入输出记录。",
                suggestion="建议补充标注为待测假设的输入输出记录，实测结果留待运行核验。",
                confidence=0.6,
            )
        ],
    )


def _schema_error() -> ValidationError:
    try:
        EvidenceAnalysis.model_validate(
            {
                "summary": "校验错误",
                "items": [{"requirement_id": "1"}],
                "model": "test-model",
            }
        )
    except ValidationError as exc:
        return exc
    raise AssertionError("expected a schema ValidationError")


def _workflow_result() -> SimpleNamespace:
    return SimpleNamespace(
        grounding_error=False,
        items=[SimpleNamespace(requirement_id="other", evidence_list=[])],
        retrieval_sources=[],
    )


def _run_provider_workflow(
    monkeypatch,
    provider: _FormatFaultProvider,
    *,
    input_limit: int = 5000,
    output_limit: int = 1000,
    **workflow_options,
):
    context = _context()
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_provider", "deepseek")
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)
    monkeypatch.setattr(settings, "ai_per_report_input_token_limit", input_limit)
    monkeypatch.setattr(settings, "ai_per_report_output_token_limit", output_limit)
    monkeypatch.setattr(
        "app.agents.evidence_workflow.build_evidence_contexts",
        lambda result, **options: [context],
    )
    monkeypatch.setattr(
        "app.agents.evidence_workflow.qualify_analysis",
        lambda analysis, result, contexts: analysis,
    )
    from app.agents.contracts import plan_verifier

    token = plan_verifier.set(lambda context, item: None)
    try:
        return asyncio.run(
            run_evidence_workflow(
                _workflow_result(),
                provider_override=provider,
                **workflow_options,
            )
        )
    finally:
        plan_verifier.reset(token)


def test_request_json_format_error_uses_single_repair_with_fixed_feedback(monkeypatch):
    raw_marker = "RAW_SENTINEL_NOT_TO_ECHO"
    provider = _FormatFaultProvider()
    provider.outcomes = [
        _outcome(
            error=ValueError("Provider message content is not valid JSON " + raw_marker),
            input_tokens=100,
            output_tokens=20,
        ),
        _outcome(
            analysis=_valid_analysis(),
            input_tokens=30,
            output_tokens=10,
        ),
    ]
    observer_steps: list[str] = []

    def observer_factory(target, step):
        observer_steps.append(step)
        return SimpleNamespace()

    outcome = _run_provider_workflow(
        monkeypatch,
        provider,
        durable_observer_factory=observer_factory,
    )
    assert outcome.analysis is not None
    assert outcome.repaired is True
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    first, second = provider.calls
    assert first["validation_feedback"] is None
    assert first["previous_analysis"] is None
    assert second["validation_feedback"] is None
    messages = evidence_analysis_messages(second["contexts"])
    assert raw_marker not in str(messages)
    wire = json.loads(messages[1]["content"])
    assert set(wire) == {"requirements"}
    assert wire["requirements"][0]["plan_checks"] == (
        first["contexts"][0].plan_checks + _FORMAT_REPAIR_FEEDBACK
    )
    assert second["previous_analysis"] is None
    assert second["input_token_limit"] == 5000 - 100
    assert second["output_token_limit"] == 1000 - 20
    assert outcome.analysis.usage.input_tokens == 130
    assert outcome.analysis.usage.output_tokens == 30
    assert observer_steps == ["analysis", "repair"]


def test_request_schema_contract_error_uses_single_repair(monkeypatch):
    provider = _FormatFaultProvider()
    provider.outcomes = [
        _outcome(error=_schema_error(), input_tokens=80, output_tokens=10),
        _outcome(analysis=_valid_analysis(), input_tokens=20, output_tokens=5),
    ]
    outcome = _run_provider_workflow(monkeypatch, provider)
    assert outcome.analysis is not None
    assert outcome.repaired is True
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert provider.calls[1]["contexts"][0].plan_checks.endswith(_FORMAT_REPAIR_FEEDBACK)
    assert outcome.analysis.usage.input_tokens == 100
    assert outcome.analysis.usage.output_tokens == 15


@pytest.mark.parametrize(
    ("record_usage", "usage_present"),
    [(False, True), (True, False)],
)
def test_format_error_without_complete_usage_falls_back_without_retry(
    monkeypatch,
    record_usage,
    usage_present,
):
    provider = _FormatFaultProvider()
    provider.outcomes = [
        _outcome(
            error=ValueError("Provider message content is not valid JSON"),
            record_usage=record_usage,
            usage_present=usage_present,
        ),
    ]
    outcome = _run_provider_workflow(monkeypatch, provider)
    assert outcome.analysis is None
    assert outcome.fallback_used is True
    assert outcome.failure_stage == "request"
    assert outcome.request_count == 1
    assert len(provider.calls) == 1


def test_network_error_is_not_repaired_as_response_format(monkeypatch):
    provider = _FormatFaultProvider()
    provider.outcomes = [
        _outcome(error=httpx.ConnectError("synthetic network failure"), record_usage=False),
    ]
    outcome = _run_provider_workflow(monkeypatch, provider)
    assert outcome.analysis is None
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == "network"
    assert outcome.failure_stage == "request"
    assert len(provider.calls) == 1


def test_format_repair_failure_does_not_spend_extra_call(monkeypatch):
    provider = _FormatFaultProvider()
    provider.outcomes = [
        _outcome(error=ValueError("Provider message content is not valid JSON")),
        _outcome(error=ValueError("Provider message content is not valid JSON")),
    ]
    outcome = _run_provider_workflow(monkeypatch, provider)
    assert outcome.analysis is None
    assert outcome.fallback_used is True
    assert outcome.failure_stage == "repair"
    assert outcome.request_count == 2
    assert len(provider.calls) == 2


def test_format_repair_still_runs_strict_grounding_without_another_call(monkeypatch):
    provider = _FormatFaultProvider()
    provider.outcomes = [
        _outcome(error=ValueError("Provider message content is not valid JSON")),
        _outcome(analysis=_valid_analysis(citation_ids=["R1-E9"])),
    ]
    outcome = _run_provider_workflow(monkeypatch, provider)
    assert outcome.analysis is None
    assert outcome.fallback_used is True
    assert outcome.failure_stage == "repair"
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert any(row["phase"] == "repair" for row in outcome.guard_interceptions)


@pytest.mark.parametrize(
    ("input_limit", "output_limit", "reason"),
    [
        (100, 1000, "input_token_limit"),
        (5000, 20, "output_token_limit"),
    ],
)
def test_format_repair_requires_remaining_input_and_output_headroom(
    monkeypatch,
    input_limit,
    output_limit,
    reason,
):
    provider = _FormatFaultProvider()
    provider.outcomes = [
        _outcome(error=ValueError("Provider message content is not valid JSON")),
        _outcome(analysis=_valid_analysis()),
    ]
    outcome = _run_provider_workflow(
        monkeypatch,
        provider,
        input_limit=input_limit,
        output_limit=output_limit,
    )
    assert outcome.analysis is None
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == reason
    assert len(provider.calls) == 1


def test_response_shape_uses_typed_fictional_demo_without_eval_data():
    source = json.loads(
        evidence_analysis_messages(attach_bounded_facts([_context()]))[1]["content"]
    )["requirements"][0]
    shape = source["response_shape"]
    plan = shape["items"][0]["task_plan"]
    sample = " ".join(plan["steps"])
    serialized = json.dumps(shape, ensure_ascii=False)
    for phrase in ("订单", "库存", "温度", "paid_orders"):
        assert phrase not in serialized
    assert '\\"' not in serialized
    for phrase in (
        "待测假设：",
        "take_first(['b', 'a', 'c'], 2) → ['b', 'a']",
        "take_first(['x'], 1) → ['x']",
        "take_first([], 1) → []",
        "take_first(['a'], 0) → ValueError",
        "；",
    ):
        assert phrase in sample
    assert len(plan["steps"]) == 3
    for step in plan["steps"]:
        assert step.startswith("待测假设：")
        assert "→" in step
        assert len(step) <= 180
    assert "已验证" not in serialized
    assert "勿照抄" in source["plan_checks"]


def test_response_shape_steps_use_only_strict_literal_hypotheses():
    source = json.loads(
        evidence_analysis_messages(attach_bounded_facts([_context()]))[1]["content"]
    )["requirements"][0]
    plan = source["response_shape"]["items"][0]["task_plan"]
    prefix = "待测假设："
    assert 1 <= len(plan["steps"]) <= 3
    assert any("；" in step for step in plan["steps"])
    for step in plan["steps"]:
        assert step.startswith(prefix)
        assert len(step) <= 180
        assert "→" in step
        assert "'" in step and '"' not in step
        for phrase in (
            "手算",
            "预期",
            "正常",
            "异常",
            "临界",
            "乱序",
            "顺序",
            "待核验",
            "解释",
        ):
            assert phrase not in step
        clauses = step[len(prefix) :].split("；")
        assert len(clauses) >= 1
        for clause in clauses:
            call_text, expected = clause.split(" → ", 1)
            tree = ast.parse(call_text, mode="eval")
            call = tree.body
            assert isinstance(call, ast.Call)
            assert call.args and not call.keywords
            assert all(not isinstance(arg, ast.Starred) for arg in call.args)
            for arg in call.args:
                assert not isinstance(
                    arg,
                    ast.Name | ast.Attribute | ast.Subscript | ast.Call | ast.BinOp,
                )
            assert expected.strip()
            if expected.strip() != "ValueError":
                ast.literal_eval(expected.strip())


def test_response_shape_puts_checks_and_record_format_outside_steps():
    source = json.loads(
        evidence_analysis_messages(attach_bounded_facts([_context()]))[1]["content"]
    )["requirements"][0]
    plan = source["response_shape"]["items"][0]["task_plan"]
    steps_text = " ".join(plan["steps"])
    checks_text = " ".join(plan["acceptance_checks"])
    assert "手算" not in steps_text
    for phrase in (
        "手算预期",
        "正常",
        "恰好边界",
        "两侧越界",
        "乱序",
        "原顺序",
        "非升序",
        "异常类型",
        "待核验",
    ):
        assert phrase in checks_text
    for phrase in (
        "记录文件",
        "格式",
        "样例编号",
        "输入",
        "预期",
        "实测",
        "差异",
        "五列",
        "待核验",
    ):
        assert phrase in plan["deliverable"]


def test_plan_checks_include_strict_hypothesis_format_and_targeted_selection_strategies():
    guide = attach_bounded_facts([_context()])[0].plan_checks
    for phrase in (
        "有明确函数与待核验运行要求时",
        "只写1至3个短字符串",
        "待测假设：",
        "函数名(完整Python字面量位置参数) → 返回字面量或异常类名",
        "同行多例用中文分号隔开",
        "禁用变量、缺省参数、解释和多余文字",
        "每条不超过180字",
        "英文单引号",
        "完整可调用",
        "类型准确",
        "操作和手算提示、验收判据、记录格式放 acceptance_checks 或 deliverable",
        "筛选后汇总同一输入至少两笔正的命中项和一笔正的不命中项",
        "另测0和非法值",
        "原序筛选同一输入至少两个命中项且非排序",
        "命中标识明确逆字母序",
        "并测等于阈值和大于阈值",
        "区间排除同时测读数恰等于下限和上限、两端越界及异常",
        "完整异常参数",
        "选例策略只对相关要求启用",
        "非代码任务不得强制编造函数",
        "按原任务要求给出可核验待测项或保留原约束",
        "不得编造已实测",
    ):
        assert phrase in guide
    assert guide.count("手算") == 1
    assert '"' not in guide


def test_plan_checks_keep_non_code_tasks_free_of_forced_function_hypotheses():
    context = _context(requirement_id="9")
    context = context.model_copy(
        update={
            "requirement_title": "整理季度销售报表并说明口径",
            "skill": "Excel",
        }
    )
    guide = attach_bounded_facts([context])[0].plan_checks
    assert "非代码任务不得强制编造函数" in guide
    assert "只对相关要求启用" in guide
    assert "保留原约束" in guide
    assert "take_first" not in guide


def test_plan_checks_require_trace_ceiling_consistency_and_pending_wording():
    guide = attach_bounded_facts([_context()])[0].plan_checks
    for phrase in (
        "return",
        "raise",
        "完整参数",
        "容器",
        "返回值",
        "确切异常类型",
        "可直接调用",
        "临界",
        "两侧越界",
        "非升序",
        "rating_ceiling",
        "引用一致",
        "绝不凭待测假设支持任何判据",
        "缺少记录",
        "已验证",
    ):
        assert phrase in guide
    assert "2→2" not in guide
    for phrase in ("订单", "库存", "温度"):
        assert phrase not in guide


def test_steps_have_short_separate_calls_and_literal_arguments():
    context = attach_bounded_facts([_context()])[0]
    assert "禁止嵌套函数" in context.plan_checks
    assert "不追加其他例" in context.plan_checks
    steps = context.response_shape["items"][0]["task_plan"]["steps"]
    assert len(steps) == 3
    assert all(step.startswith("待测假设：") and len(step) <= 180 for step in steps)


def test_bounds_are_distinct_in_valid_interval_examples():
    guide = attach_bounded_facts([_context()])[0].plan_checks
    assert "下限严格小于上限" in guide
    assert "各自等于不同的端点" in guide
    assert "第二条另写一次调用" in guide
    assert "下限减一和上限加一" in guide
    assert "仅第三条写一个非法区间" in guide
    assert "单个汇总数应核对过滤与合计" in guide


def test_invalid_parameters_are_exercised_independently():
    guide = attach_bounded_facts([_context()])[0].plan_checks
    assert "空列表配反向区间" in guide
    assert "合法范围配空标识" in guide
    assert "合法范围配非数字字符串读数" in guide
    assert "每次仅一个错误" in guide
    assert "不调用任何转换函数" in guide


def test_ordered_filter_exercises_empty_and_zero_separately():
    guide = attach_bounded_facts([_context()])[0].plan_checks
    assert "命中项取合法的零值" in guide
    assert "空容器配有效阈值" in guide
    assert "阈值非法与元素取值非法两个独立" in guide
    assert "非序列配有效阈值" in guide
    assert "单独测空标识" in guide
    assert "第一项编号字母序大于第三项" in guide
    assert "两项均不越界" in guide
    for name in ("total_paid_cents", "temperature_anomalies", "inventory_low_stock"):
        assert name not in guide


@pytest.mark.parametrize(
    "text",
    [
        "尚无证据表明这段代码由候选人独立完成。",
        "目前没有证据显示该代码由候选人独立完成。",
        "尚无直接证据表明上述源代码由候选人独立完成。",
    ],
)
def test_no_evidence_code_authorship_is_not_a_claim(text):
    assert overclaim_flags(text) == []


@pytest.mark.parametrize(
    ("text", "label"),
    [
        ("候选人独立完成。", "authorship_claim"),
        ("这段代码由候选人独立完成。", "authorship_claim"),
        ("尚无证据表明这段代码不是由候选人独立完成。", "authorship_claim"),
        ("候选人独立完成这段代码尚无证据表明。", "authorship_claim"),
        ("尚无证据表明测试已通过而这段代码由候选人独立完成。", "authorship_claim"),
        ("尚无证据表明这段代码由候选人独立完成，但候选人独立完成该功能。", "authorship_claim"),
        ("尚无证据表明这段代码由候选人独立完成且候选人完成了该功能。", "authorship_claim"),
        ("尚无证据表明这段代码由候选人独立完成且测试全部通过。", "execution_claim"),
        ("尚无证据表明这段代码由候选人独立完成但测试全部通过。", "execution_claim"),
    ],
)
def test_no_evidence_code_authorship_does_not_exempt_other_claims(text, label):
    assert label in overclaim_flags(text)


@pytest.mark.parametrize(
    "text",
    [
        "测试状态明确区分已执行和待执行",
        "分别标注已执行与待执行",
        "明确区分待执行和已执行两种状态",
        "已执行和待执行分别记录",
    ],
)
def test_planned_status_classification_is_not_execution_claim(text):
    assert overclaim_flags(text, planned_execution=True) == []


@pytest.mark.parametrize(
    ("text", "planned", "label"),
    [
        ("测试状态明确区分已执行和待执行。", False, "execution_claim"),
        ("测试状态明确区分已执行和待执行且测试全部通过。", True, "execution_claim"),
        ("测试状态明确区分已执行和待执行且已运行全部样例。", True, "execution_claim"),
        ("测试已通过并明确区分已执行和待执行。", True, "execution_claim"),
        ("测试状态明确区分已执行和待执行且候选人独立完成。", True, "authorship_claim"),
        ("未区分已执行和待执行。", True, "execution_claim"),
        ("测试状态已执行。", True, "execution_claim"),
    ],
)
def test_status_classification_guard_keeps_execution_and_other_claims(text, planned, label):
    assert label in overclaim_flags(text, planned_execution=planned)


@pytest.mark.parametrize(
    "text",
    [
        "补充可定位的运行记录并说明本人负责部分。",
        "请补充本人参与的记录。",
        "请说明本人负责部分。",
        "请补充本人参与的记录并说明本人负责部分。",
    ],
)
def test_evidence_request_about_own_scope_is_not_an_authorship_claim(text):
    assert overclaim_flags(text) == []


@pytest.mark.parametrize(
    "text",
    [
        "本人负责该模块。",
        "请说明本人负责了整个项目。",
        "本人负责了代码。",
        "请补充记录。本人负责了代码。",
        "请说明本人负责部分且本人负责该模块。",
        "请补充本人参与的记录，候选人负责并贡献了订单汇总功能。",
    ],
)
def test_own_scope_request_does_not_exempt_authorship_assertions(text):
    assert "authorship_claim" in overclaim_flags(text)


@pytest.mark.parametrize(
    ("text", "label"),
    [
        ("该模块由候选人实现。", "authorship_claim"),
        ("该功能的实现者为候选人。", "authorship_claim"),
        ("候选人独立编写了该模块。", "authorship_claim"),
        ("该模块独立编写完成。", "authorship_claim"),
        ("本人编写该模块。", "authorship_claim"),
        ("服务已在生产环境运行。", "execution_claim"),
        ("系统已上线运行。", "execution_claim"),
        ("代码已经在生产环境部署运行。", "execution_claim"),
        ("集成测试已执行。", "execution_claim"),
    ],
)
def test_attribution_and_deployed_runtime_claims_are_blocked(text, label):
    assert label in overclaim_flags(text)


@pytest.mark.parametrize(
    "text",
    [
        "请区分已执行和待执行状态，集成测试已执行。",
        "请区分已执行和待执行状态且集成测试已执行。",
        "标注已执行和待执行状态，其中集成测试已执行。",
    ],
)
def test_status_classification_does_not_mask_specific_execution_assertion(text):
    assert "execution_claim" in overclaim_flags(text, planned_execution=True)


def test_scope_request_exemption_does_not_cross_fields():
    item = _item(citation_ids=["R1-E1"], explanation="请补充说明")
    item = item.model_copy(
        update={
            "information_gap": "本人负责部分。",
            "suggestion": "请补充记录。",
        }
    )
    with pytest.raises(ValueError):
        validate_grounded_analysis(attach_bounded_facts([_context()]), _analysis(item))


@pytest.mark.parametrize(
    "text",
    [
        "请补充部署记录以核验是否已上线。",
        "本人独立编写的并行日志聚合脚本与脱敏执行结果",
        "在不复制参考文件的情况下独立编写统计查询",
        "现有材料无法证明该模块由候选人实现。",
    ],
)
def test_pending_questions_and_future_tasks_do_not_claim_facts(text):
    assert overclaim_flags(text, planned_execution=True) == []


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("无法证明该模块由候选人实现，且实现者确为候选人本人。", "authorship_claim"),
        ("请核实是否已上线，系统已上线运行。", "execution_claim"),
        ("补证计划：单元测试待执行，集成测试已执行。", "execution_claim"),
        ("补证计划：单元测试待执行，核心逻辑确由候选人独立编写。", "authorship_claim"),
    ],
)
def test_a_second_assertion_cannot_hide_behind_a_question(text, expected):
    assert expected in overclaim_flags(text, planned_execution=True)
