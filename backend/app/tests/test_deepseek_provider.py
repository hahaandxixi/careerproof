import json

import httpx
import pytest
from pydantic import SecretStr

from app.agents.contracts import validate_grounded_analysis
from app.agents.evidence_workflow import build_evidence_contexts
from app.agents.provider import (
    DeepSeekProvider,
    ProviderOutputTruncatedError,
    evidence_analysis_messages,
    get_ai_provider,
    sanitize_outgoing_messages,
)
from app.core.config import settings
from app.tests.test_ai_evidence_workflow import evidenced_result


def provider(**overrides):
    return DeepSeekProvider(
        **{
            "api_key": "synthetic-deepseek-key",
            "base_url": "https://api.deepseek.com",
            "model": "deepseek-flash",
            "timeout_seconds": 5,
            **overrides,
        }
    )


def test_regular_report_requests_reviewable_boundaries_without_fixed_example_data():
    contexts = build_evidence_contexts(evidenced_result())
    messages = evidence_analysis_messages(contexts)
    instructions = messages[0]["content"]
    assert (
        instructions.index("confidence:number")
        < instructions.index("rating:{level:")
        < instructions.index("task_plan:{")
    )
    checks = ("<=", ">=", "相等", "乱序", "合法空结果", "实测值")
    assert all(term in instructions for term in checks)
    assert "看不到判断条件" in instructions
    assert "具体输入→预期值或异常类型" in instructions
    assert "手算预期" in instructions
    assert "上限为1时operation和task必须为false" in instructions
    assert "上限为2时task必须为false" in instructions
    assert "不生成代码" in instructions
    assert "面向求职者，用日常中文短句" in instructions
    assert "请核对记录与这版代码是否相符" in instructions
    # The standard report does not send the local verifier's examples or response skeleton.
    request = json.loads(messages[1]["content"])
    assert request["requirements"]
    for item in request["requirements"]:
        assert not {"plan_checks", "response_shape", "bounded_facts"}.intersection(item)
    for sample in ("temperature_anomalies", "inventory_low_stock", "total_paid_cents"):
        assert sample not in instructions


def test_structured_requirement_uuid_survives_both_sanitization_passes():
    context = build_evidence_contexts(evidenced_result())[0]
    phone = "13800138000"
    requirement_id = f"aaaaaaaa-aaaa-4aaa-8aaa-{phone}a"
    context = context.model_copy(update={
        "requirement_id": requirement_id,
        "requirement_title": f"联系方式：{phone}",
        "evidence": [context.evidence[0].model_copy(update={"snippet": f'phone = "{phone}"'})],
    })
    messages = sanitize_outgoing_messages(evidence_analysis_messages([context]))
    sent = json.loads(messages[1]["content"])["requirements"][0]
    assert sent["requirement_id"] == requirement_id
    assert sent["requirement_title"] == "联系方式：[已脱敏手机号]"
    assert sent["evidence"][0]["snippet"] == 'phone = "[已脱敏手机号]"'



@pytest.mark.parametrize("field", ["requirement_id", "requirementId"])
def test_only_requirement_uuid_fields_are_preserved(field):
    phone = "13800138000"
    requirement_id = f"aaaaaaaa-aaaa-4aaa-8aaa-{phone}a"
    messages = sanitize_outgoing_messages([
        {"role": "user", "content": json.dumps([
            {field: requirement_id, "sessionId": requirement_id},
            {field: phone, "description": f"电话：{phone}", "password": "fixture-password"},
        ])},
    ])
    identified, untrusted = json.loads(messages[0]["content"])
    assert identified[field] == requirement_id
    assert "[已脱敏手机号]" in identified["sessionId"]
    assert untrusted[field] == "[已脱敏手机号]"
    assert untrusted["description"] == "电话：[已脱敏手机号]"
    assert untrusted["password"] != "fixture-password"


@pytest.mark.parametrize(
    "url",
    [
        "http://api.deepseek.com",
        "https://chat.deepseek.com",
        "https://api.deepseek.example.com",
        "https://api.deepseek.com/v1",
    ],
)
def test_only_official_deepseek_api_endpoint_is_allowed(url):
    with pytest.raises(ValueError, match="official API endpoint"):
        provider(base_url=url)


@pytest.mark.parametrize("model", ["deepseek-chat", "deepseek-reasoner", "deepseek-v4-pro"])
def test_only_cost_guarded_flash_model_is_allowed(model):
    with pytest.raises(ValueError, match="cost guard"):
        provider(model=model)


async def test_deepseek_json_evidence_request_uses_non_thinking_mode():
    contexts = build_evidence_contexts(evidenced_result())

    async def handler(request):
        assert str(request.url) == "https://api.deepseek.com/chat/completions"
        assert request.headers["Authorization"] == "Bearer synthetic-deepseek-key"
        body = json.loads(request.content)
        assert body["model"] == "deepseek-flash"
        assert body["thinking"] == {"type": "disabled"}
        assert body["response_format"] == {"type": "json_object"}
        assert body["max_tokens"] == settings.ai_per_report_output_token_limit
        assert "JSON" in body["messages"][0]["content"]
        citation = contexts[0].evidence[0].citation_id
        answer = {
            "summary": "材料中存在路由声明，运行结果仍需核验。",
            "items": [
                {
                    "requirement_id": contexts[0].requirement_id,
                    "explanation": "片段中存在路由声明。",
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
                                "reason": "函数为空实现。",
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
            ],
        }
        return httpx.Response(
            200,
            json={
                "model": "deepseek-flash",
                "choices": [{"message": {"content": json.dumps(answer)}}],
                "usage": {
                    "prompt_tokens": 80,
                    "completion_tokens": 40,
                    "prompt_tokens_details": {"cached_tokens": 8},
                },
            },
        )

    result = await provider(transport=httpx.MockTransport(handler)).analyze_evidence(
        contexts=contexts
    )
    validate_grounded_analysis(contexts, result)
    assert result.model == "deepseek-flash"
    assert result.usage.input_tokens == 80
    assert result.usage.output_tokens == 40
    assert result.usage.cache_hit_tokens == 8


async def test_input_budget_blocks_request_before_network(monkeypatch):
    contexts = build_evidence_contexts(evidenced_result())

    async def forbidden_request(request):
        pytest.fail(f"Request must be blocked before network: {request.url}")

    monkeypatch.setattr(settings, "ai_per_report_input_token_limit", 1000)
    with pytest.raises(ValueError, match="AI_PER_REPORT_INPUT_TOKEN_LIMIT"):
        await provider(
            transport=httpx.MockTransport(forbidden_request), max_attempts=1
        ).analyze_evidence(contexts=contexts)


async def test_single_missing_item_brace_is_repaired_and_recorded():
    contexts = build_evidence_contexts(evidenced_result())
    requirement_id = contexts[0].requirement_id
    citation = contexts[0].evidence[0].citation_id
    valid_content = json.dumps(
        {
            "summary": "材料中存在路由声明，运行结果待核验。",
            "items": [
                {
                    "requirement_id": requirement_id,
                    "explanation": "片段中存在路由声明。",
                    "citation_ids": [citation],
                    "information_gap": "运行结果和本人贡献待核验。",
                    "suggestion": "补充运行记录并说明本人贡献。",
                    "confidence": 0.5,
                    "rating": None,
                }
            ],
        },
        ensure_ascii=False,
    )
    content = valid_content[:-3] + valid_content[-2:]

    async def handler(request):
        return httpx.Response(
            200,
            json={
                "model": "deepseek-flash",
                "choices": [{"message": {"content": content}}],
                "usage": {"prompt_tokens": 20, "completion_tokens": 10},
            },
        )

    instance = provider(transport=httpx.MockTransport(handler), max_attempts=1)
    result = await instance.analyze_evidence(contexts=contexts)

    assert result.summary.startswith("材料中存在")
    assert instance.json_repair_count == 1


async def test_truncated_json_keeps_usage_and_reports_token_limit():
    contexts = build_evidence_contexts(evidenced_result())

    async def handler(request):
        return httpx.Response(
            200,
            json={
                "model": "deepseek-flash",
                "choices": [
                    {
                        "message": {"content": '{"summary":"未完成","items":['},
                        "finish_reason": "length",
                    }
                ],
                "usage": {"prompt_tokens": 120, "completion_tokens": 3999},
            },
        )

    instance = provider(transport=httpx.MockTransport(handler), max_attempts=1)
    with pytest.raises(ProviderOutputTruncatedError, match="token limit"):
        await instance.analyze_evidence(contexts=contexts)

    assert instance.last_finish_reason == "length"
    assert instance.combined_usage().input_tokens == 120
    assert instance.combined_usage().output_tokens == 3999


async def test_deepseek_summary_exposes_sanitized_usage():
    async def handler(request):
        return httpx.Response(
            200,
            json={
                "model": "deepseek-flash",
                "choices": [{"message": {"content": '{"summary":"合成摘要"}'}}],
                "usage": {
                    "prompt_tokens": 12,
                    "completion_tokens": 4,
                    "prompt_tokens_details": {"cached_tokens": 3},
                },
            },
        )

    instance = provider(transport=httpx.MockTransport(handler), max_attempts=1)
    result = await instance.summarize_match(
        deterministic_summary="合成规则结果", job_title="合成岗位", candidate_name="不外发"
    )
    assert result.summary == "合成摘要"
    assert instance.last_usage.input_tokens == 12
    assert instance.last_usage.output_tokens == 4
    assert instance.last_usage.cache_hit_tokens == 3


async def test_deepseek_retrieval_planner_uses_official_tool_protocol():
    contexts = build_evidence_contexts(evidenced_result(), max_evidence=2)
    original = contexts[0].evidence[0]
    contexts[0] = contexts[0].model_copy(
        update={
            "evidence": [
                original.model_copy(
                    update={"snippet": original.snippet + "\nemail test@example.com"}
                )
            ]
        }
    )

    async def handler(request):
        body = json.loads(request.content)
        assert body["thinking"] == {"type": "disabled"}
        assert body["tool_choice"] == "auto"
        assert body["tools"][0]["function"]["name"] == "retrieve_more_evidence"
        assert "当前任务冻结材料定向补检索" in body["messages"][0]["content"]
        source = json.loads(body["messages"][1]["content"])
        assert source["requirements"][0]["evidence"][0]["citation_id"] == "R1-E1"
        assert "[已脱敏邮箱]" in source["requirements"][0]["evidence"][0]["snippet"]
        assert "test@example.com" not in body["messages"][1]["content"]
        assert "13800138000" not in body["messages"][1]["content"]
        assert source["previous_retrieval"]["new_evidence_snippet"] == "[已脱敏手机号]"
        return httpx.Response(
            200,
            json={
                "model": "deepseek-flash",
                "choices": [{"message": {"content": "无需补检索", "tool_calls": []}}],
                "usage": {"prompt_tokens": 20, "completion_tokens": 3},
            },
        )

    instance = provider(transport=httpx.MockTransport(handler), max_attempts=1)
    assert await instance.plan_evidence_retrieval(
        contexts=contexts,
        previous_retrieval={"new_evidence_snippet": "13800138000"},
    ) is None
    assert instance.planning_usage.input_tokens == 20


def test_deepseek_provider_selection_and_disabled_mode(monkeypatch):
    monkeypatch.setattr(settings, "ai_provider", "deepseek")
    monkeypatch.setattr(settings, "deepseek_api_key", SecretStr("synthetic-deepseek-key"))
    assert get_ai_provider().name == "mock"
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    selected = get_ai_provider()
    assert selected.name == "deepseek" and selected.model == "deepseek-flash"


def test_deepseek_key_is_required_only_when_external_calls_are_enabled(monkeypatch):
    monkeypatch.setattr(settings, "ai_provider", "deepseek")
    monkeypatch.setattr(settings, "deepseek_api_key", None)
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    with pytest.raises(ValueError, match="DEEPSEEK_API_KEY"):
        get_ai_provider()


@pytest.mark.parametrize("legacy", ["bailian", "qianwen", "zhipu"])
def test_product_factory_refuses_legacy_external_vendors(monkeypatch, legacy):
    monkeypatch.setattr(settings, "ai_provider", legacy)
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    with pytest.raises(ValueError, match="AI_PROVIDER=deepseek"):
        get_ai_provider()


def test_source_redaction_preserves_annotations_but_masks_comment_and_string_names():
    from app.agents.provider import _redact_external_value

    source = ('def health(name: str):\n'
              '    # name: Alice; 姓名: 张三\n'
              '    label = "name: Bob"\n'
              '    return name.strip()  # test@example.com 13800138000\n')
    redacted = _redact_external_value({"file_path": "app.py", "snippet": source})["snippet"]
    assert "def health(name: str):" in redacted
    assert "Alice" not in redacted and "Bob" not in redacted and "张三" not in redacted
    assert "test@example.com" not in redacted and "13800138000" not in redacted
    assert "[已脱敏邮箱]" in redacted and "[已脱敏手机号]" in redacted
    plain = _redact_external_value({"file_path": "resume.txt", "snippet": "name: Alice"})
    assert "Alice" not in plain["snippet"]
    custom = _redact_external_value({"filePath": "models.py", "snippet": "name: UserName"})
    assert custom["snippet"] == "name: UserName"
    identifiers = "user_name: CustomType\nfilename: str\n"
    assert _redact_external_value({"file_path": "models.py", "snippet": identifiers})[
        "snippet"
    ] == identifiers


def test_partial_python_annotation_keeps_masking_quoted_private_names():
    from app.agents.provider import _redact_external_value

    source = 'def health(name: Annotated[str, "name: Alice"],'
    masked = _redact_external_value({"file_path": "app.py", "snippet": source})["snippet"]
    assert "name: Annotated[str" in masked and "Alice" not in masked
