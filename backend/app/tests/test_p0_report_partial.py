import json
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError

from app.agents.contracts import (
    AIRating,
    AIRequirementAnalysis,
    CriterionDecision,
    EvidenceAnalysis,
    ModelUsage,
)
from app.agents.evidence_workflow import (
    build_evidence_contexts,
    item_validation_failures,
    merge_salvaged_analysis,
    run_evidence_workflow,
)
from app.agents.provider import (
    SALVAGE_FEEDBACK_PREFIX,
    DeepSeekProvider,
    OpenAICompatibleProvider,
    ProviderInputBudgetError,
    ProviderOutputBudgetError,
    UsageRecord,
)
from app.core.config import settings
from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.resume_parser import parse_resume


def _two_context_result():
    result = match_candidate(
        [
            RequirementInput(uuid4(), "有 FastAPI 接口开发实践", "FastAPI", 5),
            RequirementInput(uuid4(), "有 FastAPI 接口开发实践", "FastAPI", 3),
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
    return result, build_evidence_contexts(result)


def _valid_item(context, *, explanation: str = "片段中存在路由声明。"):
    citation = context.evidence[0].citation_id
    return AIRequirementAnalysis(
        requirement_id=context.requirement_id,
        explanation=explanation,
        citation_ids=[citation],
        information_gap="运行结果和本人贡献未核验。",
        suggestion="补充运行记录并说明本人贡献。",
        confidence=0.5,
        rating=AIRating(
            level=1,
            reason="只确认相关线索。",
            criteria=[
                CriterionDecision(
                    criterion="relevance",
                    supported=True,
                    citation_ids=[citation],
                    reason="存在路由声明。",
                ),
                CriterionDecision(
                    criterion="operation",
                    supported=False,
                    citation_ids=[],
                    reason="函数体为空实现。",
                ),
                CriterionDecision(
                    criterion="task",
                    supported=False,
                    citation_ids=[],
                    reason="未展示完整任务。",
                ),
            ],
        ),
    )


def _analysis(items, *, summary: str = "材料含路由声明，运行结果待核验。"):
    return EvidenceAnalysis(
        summary=summary,
        model="synthetic",
        usage=ModelUsage(input_tokens=10, output_tokens=20),
        items=list(items),
    )


def _plan(steps):
    return {
        "steps": steps,
        "acceptance_checks": ["逐项核对预期与实测。"],
        "deliverable": "核对记录.csv",
    }


def _raw_item(context, *, plan=None, rating_level=1):
    citation = context.evidence[0].citation_id
    item = {
        "requirement_id": context.requirement_id,
        "explanation": "片段中存在路由声明。",
        "citation_ids": [citation],
        "information_gap": "运行结果和本人贡献未核验。",
        "suggestion": "补充运行记录并说明本人贡献。",
        "confidence": 0.5,
        "rating": {
            "level": rating_level,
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


def _deepseek_provider(answer: dict):
    async def handler(request):
        return httpx.Response(
            200,
            json={
                "model": "deepseek-flash",
                "choices": [
                    {"message": {"content": json.dumps(answer, ensure_ascii=False)}}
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


class _ScriptedProvider(OpenAICompatibleProvider):
    name = "compatible"

    def _validate_configuration(self, base_url: str, model: str) -> None:
        pass

    def __init__(self, responses):
        super().__init__(
            api_key="synthetic-key",
            base_url="https://api.example.com",
            model="synthetic-model",
            timeout_seconds=5,
            max_attempts=1,
        )
        self.responses = list(responses)
        self.calls: list[dict] = []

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
                "contexts": [context.requirement_id for context in contexts],
                "validation_feedback": validation_feedback,
                "previous_analysis": previous_analysis,
                "input_token_limit": input_token_limit,
                "output_token_limit": output_token_limit,
            }
        )
        if not self.responses:
            raise AssertionError("unexpected extra provider call")
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


@pytest.mark.asyncio
async def test_three_invalid_citations_only_repair_three_and_keep_checked_sibling(monkeypatch):
    result = match_candidate(
        [RequirementInput(uuid4(), "有 FastAPI 接口开发实践", "FastAPI", 4) for _ in range(4)],
        parse_resume("熟悉 FastAPI"),
        [ProjectFileSnapshot(
            "app.py",
            "from fastapi import FastAPI\napp = FastAPI()\n"
            '@app.get("/health")\ndef health(): pass',
        )],
    )
    contexts = build_evidence_contexts(result)
    first = _valid_item(contexts[0])
    invalid = [
        _valid_item(c).model_copy(update={"citation_ids": ["R1-E1"]}) for c in contexts[1:]
    ]
    provider = _ScriptedProvider([
        _analysis([first, *invalid]), ProviderOutputBudgetError("repair limit"),
    ])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)
    outcome = await run_evidence_workflow(result, provider_override=provider)
    assert outcome.request_count == len(provider.calls) == 2
    assert provider.calls[1]["contexts"] == [c.requirement_id for c in contexts[1:]]
    assert outcome.fallback_used and outcome.fallback_reason == "output_token_limit"
    assert outcome.analysis and outcome.analysis.items == [first]
    assert {r["requirementId"] for r in outcome.guard_interceptions} == {
        c.requirement_id for c in contexts[1:]
    }


@pytest.mark.asyncio
async def test_provider_drops_only_oversized_optional_plan_and_keeps_valid_items():
    _result, contexts = _two_context_result()
    good = _raw_item(
        contexts[0],
        plan=_plan(["待测假设：FastAPI() → app"]),
    )
    overlong = _raw_item(
        contexts[1],
        plan=_plan(["待测假设：" + "字" * 196]),
    )
    assert len(overlong["task_plan"]["steps"][0]) == 201
    instance = _deepseek_provider(
        {
            "summary": "材料含路由声明，运行结果待核验。",
            "items": [good, overlong],
        }
    )

    analysis = await instance.analyze_evidence(contexts=contexts)

    assert [item.requirement_id for item in analysis.items] == [
        context.requirement_id for context in contexts
    ]
    assert analysis.items[0].task_plan is not None
    assert analysis.items[0].task_plan.steps == ["待测假设：FastAPI() → app"]
    assert analysis.items[1].task_plan is None
    assert analysis.items[1].explanation == "片段中存在路由声明。"
    assert analysis.items[1].citation_ids == [contexts[1].evidence[0].citation_id]
    assert analysis.items[1].rating is not None
    assert analysis.items[1].rating.level == 1
    assert analysis.usage.input_tokens == 30
    assert analysis.usage.output_tokens == 20


@pytest.mark.asyncio
@pytest.mark.parametrize("broken", ["rating", "explanation"])
async def test_provider_still_rejects_other_schema_errors_after_plan_drop(broken):
    _result, contexts = _two_context_result()
    overlong = _raw_item(
        contexts[0],
        plan=_plan(["待测假设：" + "字" * 196]),
    )
    if broken == "rating":
        overlong["rating"]["level"] = 4
    else:
        overlong["explanation"] = "字" * 1001
    instance = _deepseek_provider(
        {
            "summary": "材料含路由声明，运行结果待核验。",
            "items": [overlong, _raw_item(contexts[1])],
        }
    )

    with pytest.raises(ValidationError):
        await instance.analyze_evidence(contexts=contexts)


@pytest.mark.asyncio
async def test_workflow_keeps_two_valid_explanations_without_repair(monkeypatch):
    result, contexts = _two_context_result()
    provider = _ScriptedProvider(
        [_analysis([_valid_item(context) for context in contexts])]
    )
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        context.requirement_id for context in contexts
    ]
    assert outcome.analysis.summary == "材料含路由声明，运行结果待核验。"
    assert outcome.fallback_used is False
    assert outcome.fallback_reason is None
    assert outcome.repaired is False
    assert outcome.request_count == 1
    assert len(provider.calls) == 1


@pytest.mark.asyncio
async def test_workflow_salvage_success_replaces_only_failed_item(monkeypatch):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    bad_b = _valid_item(contexts[1]).model_copy(
        update={"citation_ids": ["R9-E9"]}
    )
    fixed_b = _valid_item(contexts[1])
    provider = _ScriptedProvider(
        [
            _analysis([valid_a, bad_b]),
            _analysis([fixed_b], summary="逐项核验"),
        ]
    )
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        context.requirement_id for context in contexts
    ]
    assert outcome.analysis.items[0].citation_ids == [
        contexts[0].evidence[0].citation_id
    ]
    assert outcome.analysis.items[1].citation_ids == [
        contexts[1].evidence[0].citation_id
    ]
    assert outcome.analysis.usage.input_tokens == 20
    assert outcome.analysis.usage.output_tokens == 40
    assert outcome.repaired is True
    assert outcome.fallback_used is False
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert provider.calls[1]["contexts"] == [contexts[1].requirement_id]
    assert provider.calls[1]["validation_feedback"].startswith(
        SALVAGE_FEEDBACK_PREFIX
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("failure_kind", ["wrong_citation", "no_basis"])
async def test_workflow_salvage_failure_keeps_valid_item_without_leak(
    monkeypatch, failure_kind
):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    if failure_kind == "wrong_citation":
        bad_b = _valid_item(contexts[1]).model_copy(
            update={"citation_ids": ["R9-E9"]}
        )
    else:
        rating = _valid_item(contexts[1]).rating
        criteria = [
            rating.criteria[0].model_copy(
                update={"supported": True, "citation_ids": []}
            ),
            *rating.criteria[1:],
        ]
        bad_b = _valid_item(contexts[1]).model_copy(
            update={"rating": rating.model_copy(update={"criteria": criteria})}
        )
    first = _analysis([valid_a, bad_b], summary="材料含路由声明，运行结果待核验。")
    marker = "SENSITIVE_SALVAGE_EXCEPTION_TEXT_MUST_NOT_LEAK"
    provider = _ScriptedProvider([first, ValueError(marker)])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[0].requirement_id
    ]
    assert outcome.analysis.summary == result.summary
    assert marker not in outcome.analysis.summary
    assert marker not in str(outcome.guard_interceptions)
    assert marker not in str(outcome.fallback_reason)
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == "invalid_output_or_config"
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert provider.calls[1]["input_token_limit"] == (
        settings.ai_per_report_input_token_limit - first.usage.input_tokens
    )
    assert provider.calls[1]["output_token_limit"] == (
        settings.ai_per_report_output_token_limit - first.usage.output_tokens
    )


@pytest.mark.asyncio
async def test_duplicate_requirement_ids_are_all_rejected(monkeypatch):
    result, contexts = _two_context_result()
    duplicated = _valid_item(contexts[0])
    duplicate_analysis = _analysis([duplicated, duplicated])

    failures = item_validation_failures(contexts, duplicate_analysis, result)
    assert "duplicate" in failures[contexts[0].requirement_id]
    assert contexts[1].requirement_id in failures

    with pytest.raises(ValueError, match="duplicate"):
        merge_salvaged_analysis(
            contexts,
            duplicate_analysis,
            _analysis([_valid_item(contexts[0])]),
            {contexts[0].requirement_id},
        )

    provider = _ScriptedProvider([duplicate_analysis, duplicate_analysis])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is None
    assert outcome.fallback_used is True
    assert outcome.request_count == 2
    assert len(provider.calls) == 2


@pytest.mark.asyncio
async def test_duplicate_id_copies_are_not_released_while_other_valid_item_kept(
    monkeypatch,
):
    result, contexts = _two_context_result()
    copy_one = _valid_item(contexts[0])
    copy_two = _valid_item(contexts[0])
    valid_b = _valid_item(contexts[1])
    mixed = _analysis([copy_one, copy_two, valid_b])
    provider = _ScriptedProvider([mixed, mixed])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[1].requirement_id
    ]
    assert outcome.analysis.usage.input_tokens == 20
    assert outcome.analysis.usage.output_tokens == 40
    assert outcome.fallback_used is True
    assert outcome.request_count == 2
    assert len(provider.calls) == 2


@pytest.mark.asyncio
async def test_workflow_salvage_invalid_response_usage_is_counted(monkeypatch):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    bad_b = _valid_item(contexts[1]).model_copy(
        update={"citation_ids": ["R9-E9"]}
    )
    still_bad = _valid_item(contexts[1]).model_copy(
        update={"citation_ids": ["R9-E9"]}
    )
    provider = _ScriptedProvider(
        [_analysis([valid_a, bad_b]), _analysis([still_bad])]
    )
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[0].requirement_id
    ]
    assert outcome.analysis.usage.input_tokens == 20
    assert outcome.analysis.usage.output_tokens == 40
    assert outcome.fallback_used is True
    assert outcome.request_count == 2
    assert len(provider.calls) == 2


@pytest.mark.asyncio
async def test_unknown_requirement_ownership_is_not_released(monkeypatch):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    unknown = _valid_item(contexts[0]).model_copy(
        update={"requirement_id": "unknown-requirement-id"}
    )
    mixed = _analysis([valid_a, unknown])
    provider = _ScriptedProvider([mixed, mixed])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[0].requirement_id
    ]
    assert all(
        item.requirement_id != "unknown-requirement-id"
        for item in outcome.analysis.items
    )
    assert outcome.fallback_used is True
    assert outcome.request_count == 2
    assert len(provider.calls) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("inputs,outputs", [(30, 60), (20, 60), (30, 40)])
async def test_failed_targeted_retry_never_buys_another_repair(monkeypatch, inputs, outputs):
    result, contexts = _two_context_result()
    good_a, good_b = map(_valid_item, contexts)
    bad = good_b.model_copy(update={"citation_ids": ["R9-E9"]})
    provider = _ScriptedProvider(
        [_analysis([good_a, bad]), _analysis([bad]), _analysis([good_a, good_b])]
    )
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", False)
    monkeypatch.setattr(settings, "ai_per_report_input_token_limit", inputs)
    monkeypatch.setattr(settings, "ai_per_report_output_token_limit", outputs)
    with pytest.raises(ValueError, match="unknown or cross-requirement citation"):
        await run_evidence_workflow(result, provider_override=provider)
    assert len(provider.calls) == 2 and len(provider.responses) == 1
    assert provider.calls[1]["contexts"] == [contexts[1].requirement_id]
    assert provider.calls[1]["input_token_limit"] == inputs - 10
    assert provider.calls[1]["output_token_limit"] == outputs - 20


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "inputs,outputs,exhausted",
    [(30, 60, None), (20, 60, ProviderInputBudgetError), (30, 40, ProviderOutputBudgetError)],
)
async def test_retry_spends_only_remaining_budget(monkeypatch, inputs, outputs, exhausted):
    result, contexts = _two_context_result()
    good_a, good_b = map(_valid_item, contexts)
    # All rows fail, so the only allowed correction is a full repair.
    first = _analysis([
        item.model_copy(update={"citation_ids": ["R9-E9"]}) for item in (good_a, good_b)
    ])
    first.usage = ModelUsage(input_tokens=20, output_tokens=40)
    provider = _ScriptedProvider([first, _analysis([good_a, good_b])])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", False)
    monkeypatch.setattr(settings, "ai_per_report_input_token_limit", inputs)
    monkeypatch.setattr(settings, "ai_per_report_output_token_limit", outputs)
    if exhausted:
        with pytest.raises(exhausted):
            await run_evidence_workflow(result, provider_override=provider)
        assert len(provider.calls) == 1
    else:
        outcome = await run_evidence_workflow(result, provider_override=provider)
        assert len(provider.calls) == 2
        assert provider.calls[-1]["input_token_limit"] == 10
        assert provider.calls[-1]["output_token_limit"] == 20
        assert outcome.analysis.usage.input_tokens == 30
        assert outcome.analysis.usage.output_tokens == 60


@pytest.mark.asyncio
async def test_omitted_requirement_is_reasked_alone_and_keeps_valid_sibling(
    monkeypatch,
):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    fixed_b = _valid_item(contexts[1])
    first = _analysis([valid_a])
    failures = item_validation_failures(contexts, first, result)
    assert set(failures) == {contexts[1].requirement_id}
    assert "omitted" in failures[contexts[1].requirement_id]
    provider = _ScriptedProvider([first, _analysis([fixed_b])])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        context.requirement_id for context in contexts
    ]
    assert outcome.analysis.items[0].explanation == valid_a.explanation
    assert outcome.analysis.items[1].citation_ids == [
        contexts[1].evidence[0].citation_id
    ]
    assert outcome.analysis.usage.input_tokens == 20
    assert outcome.analysis.usage.output_tokens == 40
    assert outcome.repaired is True
    assert outcome.fallback_used is False
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert provider.calls[1]["contexts"] == [contexts[1].requirement_id]
    assert provider.calls[1]["validation_feedback"].startswith(
        SALVAGE_FEEDBACK_PREFIX
    )
    assert any(
        row["requirementId"] == contexts[1].requirement_id
        and row["action"] == "salvaged"
        for row in outcome.guard_interceptions
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "reference_kind",
    ["structured_foreign", "prose_nonexistent", "prose_foreign"],
)
async def test_ungrounded_reference_variants_are_isolated_to_failed_item(
    monkeypatch, reference_kind
):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    fixed_b = _valid_item(contexts[1])
    bad_b = _valid_item(contexts[1])
    if reference_kind == "structured_foreign":
        bad_b = bad_b.model_copy(
            update={"citation_ids": [contexts[0].evidence[0].citation_id]}
        )
    elif reference_kind == "prose_nonexistent":
        bad_b = bad_b.model_copy(
            update={"explanation": "片段中存在路由声明，见 R9-E9。"}
        )
    else:
        bad_b = bad_b.model_copy(
            update={"explanation": "片段中存在路由声明，见 R1-E1。"}
        )
    failures = item_validation_failures(contexts, _analysis([valid_a, bad_b]), result)
    assert set(failures) == {contexts[1].requirement_id}
    assert "citation" in failures[contexts[1].requirement_id]
    provider = _ScriptedProvider(
        [_analysis([valid_a, bad_b]), _analysis([fixed_b])]
    )
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        context.requirement_id for context in contexts
    ]
    assert outcome.analysis.items[0].explanation == valid_a.explanation
    assert outcome.analysis.items[1].citation_ids == [
        contexts[1].evidence[0].citation_id
    ]
    assert outcome.repaired is True
    assert outcome.fallback_used is False
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert provider.calls[1]["contexts"] == [contexts[1].requirement_id]


@pytest.mark.asyncio
async def test_rating_conflict_is_isolated_to_failed_item(monkeypatch):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    base_b = _valid_item(contexts[1])
    bad_b = base_b.model_copy(
        update={"rating": base_b.rating.model_copy(update={"level": 2})}
    )
    failures = item_validation_failures(contexts, _analysis([valid_a, bad_b]), result)
    assert set(failures) == {contexts[1].requirement_id}
    assert "disagrees with criterion decisions" in failures[contexts[1].requirement_id]
    provider = _ScriptedProvider([_analysis([valid_a, bad_b]), _analysis([base_b])])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        context.requirement_id for context in contexts
    ]
    assert outcome.analysis.items[0].explanation == valid_a.explanation
    assert outcome.analysis.items[1].rating.level == 1
    assert outcome.analysis.usage.input_tokens == 20
    assert outcome.analysis.usage.output_tokens == 40
    assert outcome.repaired is True
    assert outcome.fallback_used is False
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert provider.calls[1]["contexts"] == [contexts[1].requirement_id]


@pytest.mark.asyncio
async def test_unsupported_success_claim_is_isolated_to_failed_item(monkeypatch):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    fixed_b = _valid_item(contexts[1])
    bad_b = _valid_item(contexts[1], explanation="测试全部通过。")
    failures = item_validation_failures(contexts, _analysis([valid_a, bad_b]), result)
    assert set(failures) == {contexts[1].requirement_id}
    assert (
        "unsupported ability or execution claim"
        in failures[contexts[1].requirement_id]
    )
    provider = _ScriptedProvider(
        [_analysis([valid_a, bad_b]), _analysis([fixed_b])]
    )
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        context.requirement_id for context in contexts
    ]
    assert outcome.analysis.items[0].explanation == valid_a.explanation
    assert outcome.analysis.items[1].explanation == fixed_b.explanation
    assert outcome.analysis.usage.input_tokens == 20
    assert outcome.analysis.usage.output_tokens == 40
    assert outcome.repaired is True
    assert outcome.fallback_used is False
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert provider.calls[1]["contexts"] == [contexts[1].requirement_id]
    assert any(
        row["requirementId"] == contexts[1].requirement_id
        and row["action"] == "salvaged"
        for row in outcome.guard_interceptions
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "conflict_kind",
    ["extra_sibling", "duplicate_failed", "foreign_id"],
)
async def test_conflicting_salvage_ids_keep_valid_sibling_and_count_usage(
    monkeypatch, conflict_kind
):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    bad_b = _valid_item(contexts[1]).model_copy(
        update={"citation_ids": ["R9-E9"]}
    )
    fixed_b = _valid_item(contexts[1])
    if conflict_kind == "extra_sibling":
        reply = _analysis([valid_a, fixed_b])
    elif conflict_kind == "duplicate_failed":
        reply = _analysis([fixed_b, fixed_b])
    else:
        reply = _analysis(
            [
                fixed_b.model_copy(
                    update={"requirement_id": "foreign-requirement-id"}
                )
            ]
        )
    provider = _ScriptedProvider([_analysis([valid_a, bad_b]), reply])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[0].requirement_id
    ]
    assert outcome.analysis.items[0].explanation == valid_a.explanation
    assert outcome.analysis.usage.input_tokens == 20
    assert outcome.analysis.usage.output_tokens == 40
    assert outcome.repaired is False
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == "invalid_output_or_config"
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert provider.calls[1]["contexts"] == [contexts[1].requirement_id]


@pytest.mark.asyncio
async def test_failed_salvage_recorded_usage_is_counted_without_leak(monkeypatch):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    bad_b = _valid_item(contexts[1]).model_copy(
        update={"citation_ids": ["R9-E9"]}
    )
    marker = "SENSITIVE_SALVAGE_USAGE_ERROR_MUST_NOT_LEAK"

    class _UsageRecordingProvider(_ScriptedProvider):
        async def analyze_evidence(self, **kwargs):
            if self.responses and isinstance(self.responses[0], Exception):
                self.usage_records.append(
                    UsageRecord(
                        1, True, ModelUsage(input_tokens=7, output_tokens=5)
                    )
                )
            return await super().analyze_evidence(**kwargs)

    provider = _UsageRecordingProvider(
        [_analysis([valid_a, bad_b]), ValueError(marker)]
    )
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[0].requirement_id
    ]
    assert outcome.analysis.usage.input_tokens == 17
    assert outcome.analysis.usage.output_tokens == 25
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == "invalid_output_or_config"
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert provider.calls[1]["contexts"] == [contexts[1].requirement_id]
    assert provider.calls[1]["validation_feedback"].startswith(
        SALVAGE_FEEDBACK_PREFIX
    )
    assert marker not in str(outcome.guard_interceptions)
    assert marker not in str(outcome.fallback_reason)
    assert marker not in outcome.analysis.summary


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure_kind,expected_reason",
    [
        ("timeout", "timeout"), ("network", "network"),
        (500, "provider_http_error"), (429, "rate_limit"),
    ],
)
async def test_full_repair_http_transport_failure_keeps_validated_sibling(
    monkeypatch, failure_kind, expected_reason
):
    result, contexts = _two_context_result()
    summary_marker = "SENSITIVE_BAD_SUMMARY_MUST_NOT_LEAK"
    item_marker = "SENSITIVE_BAD_ITEM_MUST_NOT_LEAK"
    error_marker = "SENSITIVE_TRANSPORT_ERROR_MUST_NOT_LEAK"
    duplicate_a = _raw_item(contexts[0])
    duplicate_a["explanation"] = f"{item_marker} 片段中存在路由声明。"
    first_answer = {
        "summary": f"{summary_marker} 材料含路由声明，运行结果待核验。",
        "items": [duplicate_a, duplicate_a, _raw_item(contexts[1])],
    }
    calls: list[str] = []

    async def handler(request):
        calls.append(str(request.url))
        if len(calls) == 1:
            return httpx.Response(
                200,
                json={
                    "model": "deepseek-flash",
                    "choices": [
                        {
                            "message": {
                                "content": json.dumps(
                                    first_answer, ensure_ascii=False
                                )
                            }
                        }
                    ],
                    "usage": {"prompt_tokens": 30, "completion_tokens": 20},
                },
            )
        if isinstance(failure_kind, int):
            return httpx.Response(failure_kind, json={"error": {"message": error_marker}})
        if failure_kind == "timeout":
            raise httpx.ReadTimeout(error_marker, request=request)
        raise httpx.ConnectError(error_marker, request=request)

    provider = DeepSeekProvider(
        api_key="synthetic-deepseek-key",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        transport=httpx.MockTransport(handler),
        max_attempts=1,
    )
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[1].requirement_id
    ]
    assert outcome.analysis.items[0].citation_ids == [
        contexts[1].evidence[0].citation_id
    ]
    assert outcome.analysis.summary == result.summary
    assert outcome.analysis.usage.input_tokens == 30
    assert outcome.analysis.usage.output_tokens == 20
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == expected_reason
    assert outcome.failure_stage == "repair"
    assert outcome.request_count == 2
    assert len(calls) == 2
    for sentinel in (summary_marker, item_marker, error_marker):
        assert sentinel not in str(outcome.analysis)
        assert sentinel not in str(outcome.guard_interceptions)
        assert sentinel not in str(outcome.fallback_reason)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "status,reason", [(None, "timeout"), (429, "rate_limit"), (500, "provider_http_error")]
)
async def test_full_repair_transport_failure_counts_recorded_usage_once(
    monkeypatch, status, reason
):
    result, contexts = _two_context_result()
    summary_marker = "SENSITIVE_BAD_SUMMARY_USAGE_MUST_NOT_LEAK"
    duplicate_a = _valid_item(contexts[0])
    first = _analysis(
        [duplicate_a, duplicate_a, _valid_item(contexts[1])],
        summary=summary_marker,
    )
    marker = "SENSITIVE_TRANSPORT_USAGE_ERROR_MUST_NOT_LEAK"

    class _TransportUsageProvider(_ScriptedProvider):
        async def analyze_evidence(self, **kwargs):
            if self.responses and isinstance(self.responses[0], Exception):
                self.usage_records.append(
                    UsageRecord(2, True, ModelUsage(input_tokens=7, output_tokens=5))
                )
            response = await super().analyze_evidence(**kwargs)
            self.usage_records.append(UsageRecord(1, True, response.usage))
            return response

    request = httpx.Request("POST", "https://example.invalid/")
    error = (
        httpx.HTTPStatusError(
            marker, request=request, response=httpx.Response(status, request=request)
        )
        if status else httpx.ReadTimeout(marker)
    )
    provider = _TransportUsageProvider([first, error])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[1].requirement_id
    ]
    assert outcome.analysis.summary == result.summary
    assert outcome.analysis.usage.input_tokens == 17
    assert outcome.analysis.usage.output_tokens == 25
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == reason
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert len(provider.usage_records) == 2
    for sentinel in (summary_marker, marker):
        assert sentinel not in str(outcome.analysis)
        assert sentinel not in str(outcome.guard_interceptions)
        assert sentinel not in str(outcome.fallback_reason)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "input_limit,output_limit,expected_reason",
    [(10, 60, "input_token_limit"), (60, 20, "output_token_limit")],
)
async def test_salvage_budget_exhausted_before_call_keeps_valid_item(
    monkeypatch, input_limit, output_limit, expected_reason
):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    bad_b = _valid_item(contexts[1]).model_copy(
        update={"citation_ids": ["R9-E9"]}
    )
    provider = _ScriptedProvider([_analysis([valid_a, bad_b])])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)
    monkeypatch.setattr(settings, "ai_per_report_input_token_limit", input_limit)
    monkeypatch.setattr(settings, "ai_per_report_output_token_limit", output_limit)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[0].requirement_id
    ]
    assert outcome.analysis.summary == result.summary
    assert outcome.analysis.usage.input_tokens == 10
    assert outcome.analysis.usage.output_tokens == 20
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == expected_reason
    assert outcome.repaired is False
    assert outcome.failure_stage == "salvage"
    assert outcome.request_count == 1
    assert len(provider.calls) == 1


@pytest.mark.asyncio
async def test_valid_top_level_citation_with_wrong_criterion_is_not_retained(
    monkeypatch,
):
    result, contexts = _two_context_result()
    valid_a = _valid_item(contexts[0])
    base_b = _valid_item(contexts[1])
    criteria = list(base_b.rating.criteria)
    criteria[0] = criteria[0].model_copy(
        update={"citation_ids": [contexts[0].evidence[0].citation_id]}
    )
    bad_b = base_b.model_copy(
        update={"rating": base_b.rating.model_copy(update={"criteria": criteria})}
    )
    assert bad_b.citation_ids == [contexts[1].evidence[0].citation_id]
    failures = item_validation_failures(contexts, _analysis([valid_a, bad_b]), result)
    assert set(failures) == {contexts[1].requirement_id}
    reason = failures[contexts[1].requirement_id]
    assert "citation" in reason.lower() or "criterion" in reason.lower()
    marker = "SENSITIVE_CRITERION_SALVAGE_ERROR_MUST_NOT_LEAK"
    provider = _ScriptedProvider([_analysis([valid_a, bad_b]), ValueError(marker)])
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is not None
    assert [item.requirement_id for item in outcome.analysis.items] == [
        contexts[0].requirement_id
    ]
    assert outcome.analysis.summary == result.summary
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == "invalid_output_or_config"
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert marker not in str(outcome.analysis)
    assert marker not in str(outcome.guard_interceptions)
    assert marker not in str(outcome.fallback_reason)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure,expected_reason",
    [
        (RuntimeError("SENSITIVE_INTERNAL_FAILURE_MUST_NOT_LEAK"), "provider_error"),
        (
            ProviderInputBudgetError("SENSITIVE_BUDGET_FAILURE_MUST_NOT_LEAK"),
            "input_token_limit",
        ),
        (
            ProviderOutputBudgetError("SENSITIVE_BUDGET_FAILURE_MUST_NOT_LEAK"),
            "output_token_limit",
        ),
    ],
)
async def test_full_repair_non_transport_failure_does_not_keep_sibling(
    monkeypatch, failure, expected_reason
):
    result, contexts = _two_context_result()
    duplicate_a = _valid_item(contexts[0])
    provider = _ScriptedProvider(
        [
            _analysis([duplicate_a, duplicate_a, _valid_item(contexts[1])]),
            failure,
        ]
    )
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    outcome = await run_evidence_workflow(result, provider_override=provider)

    assert outcome.analysis is None
    assert outcome.fallback_used is True
    assert outcome.fallback_reason == expected_reason
    assert outcome.failure_stage == "repair"
    assert outcome.request_count == 2
    assert len(provider.calls) == 2
    assert "SENSITIVE" not in str(outcome.guard_interceptions)
    assert "SENSITIVE" not in str(outcome.fallback_reason)
