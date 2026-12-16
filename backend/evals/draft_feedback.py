"""Turn the existing draft-example checker result into short correction hints."""

from __future__ import annotations

import re

from app.agents.contracts import (
    AIRequirementAnalysis,
    DraftExampleMismatch,
    RequirementEvidenceContext,
)
from evals.check_draft_examples import check_draft as _check_draft

_ERROR_PREFIX = "draft_example_invalid: "
_MAX_MESSAGE_LENGTH = 180
_MAX_BODY_LENGTH = _MAX_MESSAGE_LENGTH - len(_ERROR_PREFIX)

_TYPE_NAMES = {
    type(None): "空值",
    bool: "布尔",
    int: "整数",
    float: "浮点数",
    str: "字符串",
    list: "列表",
    tuple: "元组",
    dict: "字典",
}

_EXCEPTION_NAMES = {"ValueError", "TypeError"}

_COVERAGE_HINTS = (
    (
        "需在同一例含至少两笔正金额已付和一笔正金额未付订单",
        "步1同例补混合例：至少两笔已付正金额和一笔未付正金额，保留其他例",
    ),
    ("缺少已付 0 金额", "补独立例：已付0金额返回0（仅一笔已付订单），保留其他例"),
    ("缺少已付负整数金额", "补已付负整数金额ValueError异常例，保留其他例"),
    ("缺少已付非整数金额", "补已付非整数金额ValueError异常例，保留其他例"),
    (
        "缺少保序样例",
        "步1同例补保序例：两个命中编号依次用逆字母序（如先Y后B），预期按原序；保留零、等于和大于阈值项及其他例",
    ),
    ("缺少空列表配合法阈值", "任一步补空列表配合法阈值返回空列表，保留其余"),
    (
        "缺少零库存商品命中",
        "步1列表追加数量为零的新编号（库存为零的命中例）并按原序列入预期，保留其余",
    ),
    (
        "缺少数量等于阈值",
        "步1列表追加新编号，数量为与第2参数相同整数（恰等阈值须排除），预期列表排除，保留原有两命中、乱序、零及其他",
    ),
    (
        "缺少数量大于阈值",
        "步1列表追加新编号，数量为大于第2参数的整数（大于阈值须排除），预期排除，保留其余",
    ),
    (
        "缺少非法输入（阈值非法）",
        "补非法阈值（非正整数或布尔）触发ValueError的异常例，保留其余",
    ),
    (
        "缺少非法输入（非序列容器）",
        "补有效阈值配非序列输入触发TypeError的异常例，保留其余",
    ),
    (
        "缺少非法输入（空白或非字符串标识）",
        "补空白或非字符串标识触发ValueError的异常例，保留其余",
    ),
    (
        "缺少非法输入（数量非法）",
        "补负数、布尔或非整数数量触发ValueError的异常例，保留其余",
    ),
    (
        "缺少读数等于下限",
        "步1同例补读数等于下限low的边界例（取等须排除）且预期排除，保留其余",
    ),
    (
        "缺少读数等于上限",
        "步1同例补读数等于上限high的边界例（取等须排除）且预期排除，保留其余",
    ),
    (
        "缺少同一例两侧越界",
        "步2同例补低于low且高于high的两个读数（两侧越界），预期都列入，保留其余",
    ),
    (
        "缺少明确输出顺序",
        "步2两项越界编号逆字母序，预期按原序（非升序），保留其余",
    ),
    ("缺少非法输入（上下限）", "任一步补非法区间异常例，保留其余"),
    ("缺少非法设备编号", "任一步补非法设备编号异常例，保留其余"),
    ("缺少非法读数", "任一步补非法读数异常例，保留其余"),
)

_STEP_LEVEL_MARKERS = (
    "待测假设步骤超过长度限制",
    "待测假设缺少样例",
    "单步候选样例数量超过限制",
    "候选样例总数超过限制",
)


def _raise_invalid(message: str) -> None:
    body = message if len(message) <= _MAX_BODY_LENGTH else (message[: _MAX_BODY_LENGTH - 1] + "…")
    raise DraftExampleMismatch(body)


def _type_name(value_type) -> str:
    return _TYPE_NAMES.get(value_type, "其他类型")


def _safe_exception(value) -> str | None:
    if type(value) is str and value in _EXCEPTION_NAMES:
        return value
    return None


def _return_mismatch_text(expected, actual) -> str:
    expected_type = type(expected)
    actual_type = type(actual)
    if expected_type is not actual_type:
        return f"返回类型不符：预期{_type_name(expected_type)}实际{_type_name(actual_type)}"
    if expected_type in (list, tuple):
        name = "列表" if expected_type is list else "元组"
        if len(expected) != len(actual):
            return f"返回{name}长度不符（预期{len(expected)}实际{len(actual)}）"
        return f"返回{name}元素或顺序不符（须保留原顺序）"
    if expected_type is bool:
        return f"返回布尔值不符：预期{expected}实际{actual}"
    if expected_type is dict:
        return "返回字典内容不符"
    if expected_type is int:
        return "返回整数不符，请重算过滤与合计"
    if expected_type is float:
        return "返回数值不符"
    if expected_type is str:
        return "返回字符串不符"
    if expected_type is type(None):
        return "返回空值不符"
    return "返回值不符"


def _parse_reject_text(reason: str) -> str:
    if "注释" in reason:
        return "格式错误：样例不得带注释"
    if "箭头" in reason:
        return "格式错误：每条仅一个箭头"
    if "引号" in reason:
        return "格式错误：引号未闭合"
    if "关键字参数" in reason:
        return "格式错误：只允许位置参数"
    if "展开参数" in reason:
        return "格式错误：不允许参数展开"
    if "重复键" in reason:
        return "格式错误：字典键重复"
    if "非有限" in reason:
        return "格式错误：禁止非有限数值"
    if "未知输出" in reason or "预期输出不是受限" in reason:
        return "预期须为受限字面量或ValueError/TypeError"
    if (
        "缺少函数调用" in reason
        or "函数调用" in reason
        or "单条调用" in reason
        or "复杂调用" in reason
    ):
        return "左侧须为单个简单函数调用"
    if "一元符号" in reason:
        return "格式错误：一元符号仅限数字字面量"
    if "常量类型" in reason or "字面量" in reason:
        return "字面量超出限制或类型不受支持"
    if "表达式语法" in reason:
        return "表达式含不允许的语法"
    if "空样例" in reason:
        return "缺少待测样例"
    return "样例格式不符合受限调用语法"


def _check_failure_text(check: dict) -> str:
    reason = check.get("reason")
    if not isinstance(reason, str):
        return "样例未通过"
    if "待测假设步骤超过长度限制" in reason:
        return "步骤超出长度限制"
    if "待测假设缺少样例" in reason:
        return "缺少待测样例"
    if "单步候选样例数量超过限制" in reason or "候选样例总数超过限制" in reason:
        return "样例数量超出限制"
    if "样例超过长度限制" in reason:
        return "样例超出长度限制"
    if "样例解析被拒" in reason:
        return _parse_reject_text(reason)
    if "未知函数或不可信函数" in reason:
        return "调用了未知或未引用的函数"
    if "引用来源核验失败" in reason:
        return "调用函数与所引用来源不一致或来源未通过核验"
    if "参数数量不完整" in reason or "禁止自动补参数" in reason:
        return "参数个数须完整匹配签名（禁止自动补参）"
    if "异常类型不匹配" in reason:
        expected = _safe_exception(check.get("expected"))
        actual = _safe_exception(check.get("actual"))
        if expected and actual:
            return f"异常类型不符：预期{expected}实际{actual}"
        return "异常类型不符"
    if "预期抛出" in reason:
        expected = _safe_exception(check.get("expected"))
        if expected:
            return f"预期{expected}但实际正常返回"
        return "预期异常但实际正常返回"
    if "预期正常返回" in reason:
        actual = _safe_exception(check.get("actual"))
        if actual:
            return f"实际抛{actual}而非正常返回"
        return "实际抛异常而非正常返回"
    if "返回值不匹配" in reason:
        mismatch = _return_mismatch_text(check.get("expected"), check.get("actual"))
        if "等于端点的读数不越界" in reason:
            return f"等于下限或上限的读数不越界，只保留严格越界项；{mismatch}"
        return mismatch
    if "缺少待测假设" in reason or "缺少样例" in reason:
        return "缺少待测样例"
    if "长度限制" in reason:
        return "样例超出长度限制"
    if "数量超过限制" in reason:
        return "样例数量超出限制"
    return "样例未通过"


def _is_step_level_reason(reason) -> bool:
    return isinstance(reason, str) and any(marker in reason for marker in _STEP_LEVEL_MARKERS)


def _coverage_hint(issue: str) -> str | None:
    if not issue.startswith("漏测（"):
        return None
    for needle, hint in _COVERAGE_HINTS:
        if needle in issue:
            return hint
    return None


def _feedback(result: dict) -> str:
    issues = [issue for issue in result.get("issues", []) if isinstance(issue, str)]
    for issue in issues:
        if issue.startswith("引用来源未通过核验"):
            return "引用来源未通过核验：须提供唯一完整可信代码及一致文件、行号"
        if issue.startswith("references 缺失"):
            return "引用来源缺失或格式错误，无法核验完整代码"

    checks = [check for check in result.get("checks", []) if isinstance(check, dict)]
    parts: list[str] = []

    for issue in issues:
        match = re.match(r"^步骤 (\d+) 缺少待测假设标记", issue)
        if match:
            step = int(match.group(1))
            if 1 <= step <= 3:
                marker = f"步{step}缺“待测假设：”前缀"
                if marker not in parts:
                    parts.append(marker)

    if (
        not checks
        and not parts
        and any(
            issue.startswith("草稿没有") or issue.startswith("未识别到受信任") for issue in issues
        )
    ):
        parts.append("缺少以“待测假设：”开头的可执行样例")

    counts: dict[int, int] = {}
    failed_parts = 0
    for check in checks:
        step = check.get("step")
        if type(step) is not int or not (1 <= step <= 3):
            continue
        counts[step] = counts.get(step, 0) + 1
        if check.get("passed") is True:
            continue
        reason = check.get("reason")
        description = _check_failure_text(check)
        location = f"步{step}" if _is_step_level_reason(reason) else f"步{step}第{counts[step]}例"
        text = location + description
        if text not in parts:
            parts.append(text)
            failed_parts += 1
            if failed_parts >= 4:
                break

    has_passed = any(check.get("passed") is True for check in checks)
    if checks and (has_passed or not parts):
        for issue in issues:
            hint = _coverage_hint(issue)
            if hint and hint not in parts:
                parts.append(hint)

    if not parts:
        parts.append("待测样例未通过检查，请核对步骤格式、预期结果与异常类型")

    selected: list[str] = []
    used = 0
    for part in parts:
        extra = len(part) + (1 if selected else 0)
        if used + extra > _MAX_BODY_LENGTH:
            continue
        selected.append(part)
        used += extra
    if not selected:
        return parts[0][: _MAX_BODY_LENGTH - 1] + "…"
    return "；".join(selected)


def verify_example_plan(
    context: RequirementEvidenceContext,
    item: AIRequirementAnalysis,
    *,
    project_version_id: str | None = None,
) -> None:
    """Validate one explicitly enabled example plan and raise concise feedback."""
    plan = getattr(item, "task_plan", None)
    if plan is None or not getattr(plan, "steps", None):
        _raise_invalid("缺少 task_plan，需先给出待测假设步骤")

    if getattr(item, "requirement_id", None) != getattr(context, "requirement_id", None):
        _raise_invalid("requirement_id 与证据上下文不一致")

    cited_ids = list(getattr(item, "citation_ids", None) or [])
    if not cited_ids:
        _raise_invalid("缺少 citation_ids，须引用唯一完整的个人代码证据")
    if len(cited_ids) != len(set(cited_ids)):
        _raise_invalid("citation_ids 重复或不一致")
    if len(cited_ids) > 1:
        _raise_invalid("只能引用一条个人代码证据，禁止多选")

    citation_id = cited_ids[0]
    evidence_items = getattr(context, "evidence", None) or []
    matches = [
        evidence
        for evidence in evidence_items
        if getattr(evidence, "citation_id", None) == citation_id
    ]
    if not matches:
        _raise_invalid("引用了上下文中不存在的未知来源")
    if len(matches) != 1:
        _raise_invalid("引用来源不唯一，无法确定单一完整代码")

    evidence = matches[0]
    if getattr(evidence, "provenance", None) != "portfolio":
        _raise_invalid("所引证据不是个人来源（provenance 非 portfolio）")

    # Only strip the exact prefix issued for this upload. Never trust a basename
    # from a different project, even if the inner file and code look identical.
    source_path = evidence.file_path
    if project_version_id:
        source_path = source_path.removeprefix(f"{project_version_id}/")
    document = {
        "references": [
            {
                "citationId": evidence.citation_id,
                "file": source_path,
                "lineStart": evidence.line_start,
                "lineEnd": evidence.line_end,
                "snippet": evidence.snippet,
            }
        ],
        "draft": {
            "steps": list(plan.steps),
        },
    }
    result = _check_draft(document)
    if isinstance(result, dict) and result.get("passed") is True:
        return None
    if not isinstance(result, dict):
        _raise_invalid("样例检查未返回有效结果，请检查待测步骤")
    _raise_invalid(_feedback(result))
