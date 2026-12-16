"""P0-04-ZF 回归：否定句、证据缺失、引用转述与条件句不得误判为夸大。

复现基线：『目前无法确认测试已通过』放行而『未找到测试已通过的记录』曾触发
execution_claim。每组放行用例都配有拦截对照组：孤立断言、同一分句被否定前缀
掩护的后续断言、以及跨中英文标点的分句断言必须保持拦截，防止豁免整句吞掉。
"""

from uuid import UUID

import pytest

from app.agents.contracts import EvidenceAnalysis, overclaim_flags, validate_grounded_analysis
from app.agents.evidence_workflow import build_evidence_contexts
from app.tools.code_analyzer import CodeEvidence
from app.tools.grounded_claims import attributed_statement, check_grounded_claims
from app.tools.matcher import MatchItemResult, MatchResult

FORMULA = "def scale(x):\n    return x * 9 / 5"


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


def _citations(*sources):
    return _result(*sources).items[0].evidence_list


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
    "claim",
    [
        # 复现基线与同义否定
        "目前无法确认测试已通过。",
        "未找到测试已通过的记录。",
        "没有找到测试已通过的记录。",
        "暂未找到用例均已通过的日志。",
        "未能找到测试已通过的依据。",
        "材料未提及测试已通过。",
        "未见服务已部署到生产环境。",
        # 证据缺失的近义名词与转述动词
        "缺少运行记录证明测试已通过。",
        "没有回执表明服务已上线。",
        "尚无运行记录证实服务已上线。",
        "No evidence of tests passed.",
        # 引用转述：只报告声明，不作背书
        "声明中提到测试全部通过。",
        "材料中提到测试已通过。",
        "引用材料中提到用例全部通过。",
        "原文中写道代码运行成功。",
        "简历中提到服务已部署上线。",
        "材料中提到测试已通过，该声明不作为事实采纳。",
        # 条件从句仅限从句自身
        "若测试已通过，请在记录中标注。",
        "如果服务已上线，请补充部署回执。",
        "假如代码由候选人独立完成，请说明分工。",
        "如果候选人具备自动化测试能力，请给出依据。",
        "当测试全部通过时再更新结论。",
        "在测试已通过的情况下仍需人工复核。",
        "只有测试全部通过才能标注为通过。",
    ],
)
def test_negative_evidence_missing_attributed_and_conditional_pass(claim):
    assert overclaim_flags(claim) == []


@pytest.mark.parametrize(
    "claim,label",
    [
        ("测试已通过。", "execution_claim"),
        ("测试全部通过。", "execution_claim"),
        ("当前服务已上线。", "execution_claim"),
        ("当场演示代码运行成功。", "execution_claim"),
        ("当天服务已上线。", "execution_claim"),
        ("若干用例已通过。", "execution_claim"),
        ("在测试时服务已上线。", "execution_claim"),
        ("候选人具备自动化测试能力。", "ability_claim"),
        ("The tests passed.", "execution_claim"),
    ],
)
def test_bare_assertions_stay_blocked(claim, label):
    assert label in overclaim_flags(claim)


@pytest.mark.parametrize(
    "claim",
    [
        # 任务要求的复现对照：否定分句不得吞掉逗号/分号后的独立断言
        "未找到测试已通过的记录，但测试已通过。",
        "未找到测试已通过的记录,测试已通过。",
        "未找到测试已通过的记录;测试已通过。",
        # 引用与条件豁免同样不庇护后续分句
        "材料中提到测试已通过，且服务已上线。",
        "若测试已通过，服务已上线。",
        "无法确认测试已通过，服务已部署。",
        "No evidence of tests passed, but tests passed.",
    ],
)
def test_cross_clause_assertions_after_negation_stay_blocked(claim):
    assert "execution_claim" in overclaim_flags(claim)


@pytest.mark.parametrize(
    "claim,label",
    [
        # 否定仅豁免其直接管辖的目标：「不是由…」的反转仍是作者断言
        ("尚无证据表明这段代码不是由候选人独立完成。", "authorship_claim"),
        ("该模块不是由候选人独立完成。", "authorship_claim"),
        # 而/且/冒号连接的独立断言不受前面否定、引用或证据后缀庇护
        ("尚无证据表明测试已通过而这段代码由候选人独立完成。", "authorship_claim"),
        ("尚无证据表明这段代码由候选人独立完成且测试全部通过。", "execution_claim"),
        ("尚无证据表明这段代码由候选人独立完成且候选人完成了该功能。", "authorship_claim"),
        ("材料中提到测试已通过且服务已上线。", "execution_claim"),
        ("没有测试已通过的记录，集成测试已执行。", "execution_claim"),
        ("缺少运行记录：测试已通过。", "execution_claim"),
        ("如果代码由候选人独立完成，则该代码由候选人独立完成。", "authorship_claim"),
    ],
)
def test_negation_exemption_never_covers_other_targets(claim, label):
    assert label in overclaim_flags(claim)


@pytest.mark.parametrize(
    "claim",
    [
        # 否定表头直接管辖本命中的证据缺失表述保持放行
        "尚无证据表明这段代码由候选人独立完成。",
        "现有材料无法证明该模块由候选人实现。",
        "没有测试已通过的记录。",
        "没有发现服务已上线的记录。",
        "目前没有服务已上线的记录。",
        "补证计划：单元测试待执行。",
    ],
)
def test_no_evidence_wording_governs_only_its_own_claim(claim):
    assert overclaim_flags(claim) == []


@pytest.mark.parametrize(
    "sentence,expected",
    [
        ("材料中提到测试已通过", True),
        ("引用中写道用例全部通过", True),
        ("声明中提到测试全部通过", True),
        ("材料中仅包含对使用pytest编写1000个用例且全部通过的声明", True),
        ("材料中提到测试已通过的事实", False),
        ("声明中提到测试全部通过并已证实", False),
        ("测试已通过", False),
    ],
)
def test_attributed_statement_scope(sentence, expected):
    assert attributed_statement(sentence) is expected


@pytest.mark.parametrize(
    "claim",
    [
        "引用中未找到加上 32 的操作。",
        "若测试全绿，请补充运行记录。",
        "如果输入 10 时返回 99，请核对。",
        "材料中提到将结果写入数据库。",
        "材料中提到测试全绿。",
        "材料写道测试全部通过，该文本不作为事实采纳。",
        "材料中提到代码已上线，该声明未核实。",
    ],
)
def test_grounded_claims_keep_negative_attributed_and_conditional_statements(claim):
    check_grounded_claims(claim, _citations(FORMULA))


@pytest.mark.parametrize(
    "claim",
    [
        "未找到测试全绿的记录，但测试全绿。",
        "如果输入 10 时返回 99，则输入 10 时返回 99。",
        "材料中提到写入数据库，代码也确实写入了数据库。",
        "若测试全绿，且已写入数据库。",
    ],
)
def test_grounded_claims_still_block_follow_up_assertions(claim):
    with pytest.raises(ValueError, match="AI citation|unsupported ability"):
        check_grounded_claims(claim, _citations(FORMULA))


@pytest.mark.parametrize(
    "claim",
    [
        "目前无法确认测试已通过。",
        "未找到测试已通过的记录。",
        "材料中提到测试已通过。",
        "若测试已通过，请在记录中标注。",
        "未见服务已部署到生产环境。",
        "引用中未找到加上 32 的操作。",
    ],
)
def test_review_pipeline_accepts_negative_and_attributed_statements(claim):
    contexts = build_evidence_contexts(_result(FORMULA))
    validate_grounded_analysis(contexts, _answer(contexts, claim))


@pytest.mark.parametrize(
    "claim",
    [
        "测试已通过。",
        "未找到测试已通过的记录，但测试已通过。",
    ],
)
def test_review_pipeline_still_blocks_unsupported_execution_claims(claim):
    contexts = build_evidence_contexts(_result(FORMULA))
    with pytest.raises(ValueError, match="unsupported ability|AI citation"):
        validate_grounded_analysis(contexts, _answer(contexts, claim))


@pytest.mark.parametrize("connector", ["且", "并", "以及", "：", "、"])
def test_negative_claim_does_not_scope_over_independent_result(connector):
    text = f"未找到测试已通过的记录{connector}服务已上线。"
    assert "execution_claim" in overclaim_flags(text)
    with pytest.raises(ValueError, match="unsupported ability"):
        check_grounded_claims(text, _citations(FORMULA))
