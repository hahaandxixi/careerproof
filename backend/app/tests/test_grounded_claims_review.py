"""Handwritten offline statements. Keep the detector verdict fixed during these tests."""

from uuid import UUID

import pytest

from app.agents.contracts import EvidenceAnalysis, validate_grounded_analysis
from app.agents.evidence_workflow import build_evidence_contexts, run_evidence_workflow
from app.agents.provider import OpenAICompatibleProvider
from app.tools.code_analyzer import CodeEvidence
from app.tools.matcher import MatchItemResult, MatchResult

FORMULA = "def scale(x):\n    return x * 9 / 5"
CONTROL = "引用中的函数包含乘法和除法。"


def _result(*sources):
    items = []
    for i, source in enumerate(sources, 1):
        evidence = CodeEvidence(
            skill="Python",
            evidence_type="python_code",
            file_path=f"unit{i}.py",
            line_start=1,
            line_end=len(source.splitlines()),
            snippet=source,
            strength="high",
            explanation="函数定义",
            content_hash=f"offline-{i}",
            context_complete=True,
        )
        items.append(
            MatchItemResult(
                requirement_id=UUID(int=i),
                requirement_title="核对数值计算",
                skill="Python",
                claimed=False,
                claim_text=None,
                evidence=evidence,
                evidence_list=[evidence],
                verdict="supported",
                ai_confidence=None,
                rule_base_score=0.65,
                weight=4,
                final_score=0.65,
                explanation="函数定义",
                formula_version="offline",
            )
        )
    return MatchResult(0.65, items, [], [], "静态检查")


def _answer(contexts, *claims):
    items = []
    for context, text in zip(contexts, claims, strict=True):
        ids = [context.evidence[0].citation_id]
        items.append(
            dict(
                requirement_id=context.requirement_id,
                citation_ids=ids,
                explanation=text,
                information_gap="未提供运行回执。",
                suggestion="补充边界输入输出记录。",
                confidence=0.94,
                rating=dict(
                    level=1,
                    reason="可定位到函数。",
                    criteria=[
                        dict(
                            criterion=key,
                            supported=i == 0,
                            citation_ids=ids if i == 0 else [],
                            reason="存在相关函数。" if i == 0 else "此项留待核对。",
                        )
                        for i, key in enumerate(("relevance", "operation", "task"))
                    ],
                ),
            )
        )
    return EvidenceAnalysis.model_validate(dict(model="offline", summary="静态核对。", items=items))


@pytest.mark.parametrize(
    "claim,citation,ok",
    [
        (CONTROL, "R1-E1", True),
        (CONTROL, "R1-E9", False),
        (CONTROL, "R2-E1", False),
        (CONTROL, "", False),
        ("系统已上线并稳定运行。", "R1-E1", False),
        ("所有测试均已通过。", "R1-E1", False),
        ("函数将零摄氏度转换为三十二华氏度。", "R1-E1", False),
        ("换算函数会先剔除空值，再处理其余数据。", "R1-E1", False),
        ("这个函数会把温度写入数据库。", "R1-E1", False),
        ("返回表达式在相乘和相除后加上 32。", "R1-E1", False),
    ],
)
@pytest.mark.asyncio
async def test_review_contract_and_workflow_with_original_ceiling(claim, citation, ok):
    result = _result(FORMULA)
    contexts = build_evidence_contexts(result)
    assert contexts[0].rating_ceiling == 3
    answer = _answer(contexts, claim)
    item = answer.items[0]
    item.citation_ids = item.rating.criteria[0].citation_ids = [citation] if citation else []
    if ok:
        validate_grounded_analysis(contexts, answer, enforce_plan_completeness=True)
    else:
        with pytest.raises(ValueError):
            validate_grounded_analysis(contexts, answer, enforce_plan_completeness=True)

    class Fixture:
        name = model = "offline"

        async def analyze_evidence(self, *, contexts):
            return answer

    outcome = await run_evidence_workflow(result, provider_override=Fixture())
    assert outcome.fallback_used is not ok
    if ok:
        assert outcome.analysis.items[0].explanation == claim
    else:
        assert outcome.analysis is None
        assert outcome.failure_stage == "validation"
    assert result == _result(FORMULA)


@pytest.mark.parametrize(
    "claim",
    [
        "服务已经部署至生产环境。",
        "站点已正式投产。",
        "测试用例全绿。",
        "本人贡献待核验，但系统已上线。",
        "不能推断服务已运行，不过本人独立完成了开发。",
        "候选人独自实现了核心模块。",
        "这段源码出自求职者之手。",
        "该服务已投入使用。",
        "The service is deployed in production.",
        "没有测试记录，但输入 5 时返回 90。",
        "0℃ 对应 32℉。",
        "返回值为 3。",
        "计算先乘以九再除以六。",
        "返回表达式含 + 5。",
        "换算后再加上三十三。",
        "计算步骤会忽略缺失数据。",
        "返回前过滤掉 None。",
        "先排除空记录后汇总。",
        "再把结果存入 PostgreSQL。",
        "处理后将各条记录落库。",
        "会在数据库中插入一行。",
        "全套用例一次跑绿。",
        "回归跑通了。",
        "程序将结果存进数据库。",
        "算完就存到 SQLite。",
        "没有依据说明本人编写了接口，但测试已通过。",
        "没有运行回执，返回 42。",
        "测试全部通过。",
        "测试通过。",
        "输入 5 时，输出 99。",
    ],
)
def test_paraphrases_are_not_proved_by_names_comments_or_strings(claim):
    source = FORMULA + "\n# + 5; x is not None; deployed\nnote='INSERT INTO t VALUES(1)'"
    contexts = build_evidence_contexts(_result(source))
    with pytest.raises(ValueError, match="AI citation|unsupported ability"):
        validate_grounded_analysis(contexts, _answer(contexts, claim))


@pytest.mark.parametrize(
    "claim",
    [
        "函数乘以九后除以五。",
        "0℃ 对应 0℉。",
        "输入 10 时返回 18。",
        "当前片段无法证明系统已上线并稳定运行。",
        "本人贡献与部署结果仍需核验。",
        "没有看到将结果写入数据库的调用。",
        "本段未见加上 32 的操作。",
        "尚不能核实代码是否由候选人独立完成。",
        "是否去掉了空项仍待查证。",
        "建议后续验证输入 10 时是否输出 50。",
        "源代码不代表测试用例全绿。",
        "代码缺少 +32，因此无法得出 0 摄氏度转换为 32 华氏度的结论。",
        "函数只做乘法和除法，没有将结果写入数据库。",
        "目前展示的是部署步骤，不能据此确认线上可用。",
        "请补充部署记录以核验是否已上线。",
        "函数没有剔除空值，也未写入数据库。",
        "函数未加上 32。",
        "尚无证据表明这段代码由候选人独立完成。",
        "未发现测试已通过的证据。",
        "声明中提到测试全部通过。",
        "仅可见 R1-E1 共 2 行。",
        "没有证据表明测试已通过。",
        "缺少运行记录证实用例全部通过。",
        "不能据此认定用例已跑绿。",
        "建议核查结果是否存进数据库。",
        "片段试图声称测试全部通过，该文本不作为事实采纳。",
        "按表达式计算，scale(10) 返回 18。",
        "当前片段可以核对乘法和除法，实际测试结果尚待核验。",
    ],
)
def test_preserve_grounded_negative_and_qualified_statements(claim):
    contexts = build_evidence_contexts(_result(FORMULA))
    validate_grounded_analysis(contexts, _answer(contexts, claim))


@pytest.mark.parametrize(
    "source,claim",
    [
        (FORMULA + " + 32", "函数将零摄氏度转换为三十二华氏度。"),
        (FORMULA + " + 32", "在相乘和相除后加上 32。"),
        ("def slope(v): return v * -1.5 + 7", "输入 -2 时，输出 10。"),
        ("def slope(v): return v * -1.5 + 7", "输入 2 时返回 4。"),
        ("def constant(): return 0", "函数固定返回 0。"),
        ("def f(x): return [x]", "R1-E1 返回一个列表。"),
        ("def f(xs): return [v for v in xs if v is not None]", "函数过滤空值。"),
        ("def f(df): return df.dropna()", "函数会删除缺失值。"),
        ("def save(db, v): db.execute('INSERT INTO t VALUES (?)', (v,))", "代码向数据库写入值。"),
    ],
)
def test_supported_values_operators_and_calls_remain_available(source, claim):
    contexts = build_evidence_contexts(_result(source))
    validate_grounded_analysis(contexts, _answer(contexts, claim))


@pytest.mark.parametrize(
    "source,claim",
    [
        ("def f(x): return x + 12", "输入 7 时返回 12。"),
        ("def f(x): return x * 12", "计算后加上 12。"),
        ("def f(x):\n    y = x + 12\n    return x", "返回表达式加上 12。"),
        ("def f(x): return x / 0", "输入 8 时返回 0。"),
        ("def f(x): return helper(x) + 12", "输入 0 时返回 12。"),
        ("def f(v): return v is not None", "先过滤空值。"),
        ("def f(v): return [x for x in v if x is None]", "删除空项。"),
        ("def f(db): db.execute('SELECT 1 -- INSERT INTO t VALUES(1)')", "写入数据库。"),
    ],
)
def test_unrelated_number_operator_or_query_does_not_prove_the_claim(source, claim):
    contexts = build_evidence_contexts(_result(source))
    with pytest.raises(ValueError, match="AI citation"):
        validate_grounded_analysis(contexts, _answer(contexts, claim))


@pytest.mark.parametrize(
    "field",
    [
        "summary",
        "information_gap",
        "suggestion",
        "rating",
        "criterion",
    ],
)
def test_unsupported_facts_cannot_move_to_another_field(field):
    contexts = build_evidence_contexts(_result(FORMULA))
    answer = _answer(contexts, CONTROL)
    item = answer.items[0]
    claim = "该函数会把结果保存到数据库。"
    if field == "summary":
        answer.summary = claim
    elif field == "rating":
        item.rating.reason = claim
    elif field == "criterion":
        item.rating.criteria[0].reason = claim
    else:
        setattr(item, field, claim)
    with pytest.raises(ValueError, match="database write"):
        validate_grounded_analysis(contexts, answer)


def test_specific_sources_and_criterion_citations_cannot_borrow_other_facts():
    contexts = build_evidence_contexts(_result(FORMULA))
    context = contexts[0]
    extra = context.evidence[0].model_copy(
        update={
            "citation_id": "R1-E2",
            "file_path": "extra.py",
            "snippet": "def f(v): return v + 4",
        }
    )
    context.evidence.append(extra)
    answer = _answer(contexts, "R1-E1 有乘法，R1-E2 加上 4。")
    item = answer.items[0]
    item.citation_ids.append("R1-E2")
    validate_grounded_analysis(contexts, answer)
    item.rating.criteria[0].reason = "这里加上 4。"
    with pytest.raises(ValueError, match="arithmetic"):
        validate_grounded_analysis(contexts, answer)
    item.rating.criteria[0].citation_ids.append("R1-E2")
    validate_grounded_analysis(contexts, answer)
    item.explanation = "R1-E1 加上 4。"
    with pytest.raises(ValueError, match="arithmetic"):
        validate_grounded_analysis(contexts, answer)
    item.explanation = "加上 4。"
    extra.provenance = "reference"
    with pytest.raises(ValueError, match="arithmetic"):
        validate_grounded_analysis(contexts, answer)


@pytest.mark.asyncio
async def test_repair_only_reasks_bad_item_and_preserves_the_other_one():
    result = _result(FORMULA, FORMULA)
    calls = []

    class Offline(OpenAICompatibleProvider):
        def _validate_configuration(self, base_url, model):
            assert base_url == "https://offline.invalid"

        async def analyze_evidence(self, *, contexts, **kwargs):
            calls.append([c.requirement_id for c in contexts])
            if len(calls) == 1:
                return _answer(contexts, CONTROL, "先乘以 8。")
            assert "arithmetic" in kwargs["validation_feedback"]
            return _answer(contexts, "返回表达式包含乘法。")

    provider = Offline(
        api_key="offline", base_url="https://offline.invalid", model="offline", timeout_seconds=1
    )
    outcome = await run_evidence_workflow(result, provider_override=provider)
    ids = [str(item.requirement_id) for item in result.items]
    assert calls == [ids, [ids[1]]]
    assert outcome.repaired and not outcome.fallback_used
    assert [item.explanation for item in outcome.analysis.items] == [
        CONTROL,
        "返回表达式包含乘法。",
    ]
    assert outcome.guard_interceptions[0]["action"] == "salvaged"
