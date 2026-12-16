"""Check executable hypothetical examples against the three trusted synthetic references.

Standard library only. Never executes document or model code.
"""
from __future__ import annotations

import ast
import inspect
import io
import json
import math
import sys
import tokenize
from pathlib import Path

if __package__:
    from .frozen_draft_references import (
        inventory_low_stock,
        temperature_anomalies,
        total_paid_cents,
    )
else:  # python evals/check_draft_examples.py
    from frozen_draft_references import (
        inventory_low_stock,
        temperature_anomalies,
        total_paid_cents,
    )


_REGISTRY = {
    "total_paid_cents": {
        "fn": total_paid_cents,
        "file": "paid_orders.py",
        "start": 1,
        "end": 10,
    },
    "inventory_low_stock": {
        "fn": inventory_low_stock,
        "file": "inventorylowstock.py",
        "start": 1,
        "end": 14,
    },
    "temperature_anomalies": {
        "fn": temperature_anomalies,
        "file": "temperatureanomaly.py",
        "start": 2,
        "end": 14,
    },
}

_EXCEPTIONS = {exc.__name__: exc for exc in (ValueError, TypeError)}

_PREFIX = "待测假设："
MAX_STEP_LENGTH = 200
MAX_CLAUSE_LENGTH = 1200
MAX_EXPRESSION_LENGTH = 800
MAX_EXPECTED_LENGTH = 300
MAX_STRING_LENGTH = 300
MAX_CONTAINER_ITEMS = 64
MAX_LITERAL_NODES = 250
MAX_LITERAL_DEPTH = 12
MAX_INT_BITS = 1024
MAX_CLAUSES_PER_STEP = 30
MAX_TOTAL_HYPOTHESES = 200


class _ClauseError(ValueError):
    pass


def _source(spec):
    return inspect.getsource(spec["fn"]).strip()


def _reference_ok(reference, spec):
    if not isinstance(reference, dict):
        return False
    if not reference.get("citationId") or reference.get("file") != spec["file"]:
        return False
    start, end = reference.get("lineStart"), reference.get("lineEnd")
    if type(start) is not int or type(end) is not int:
        return False
    if start != spec["start"] or end != spec["end"]:
        return False
    snippet = reference.get("snippet")
    if not isinstance(snippet, str):
        return False
    source = _source(spec)
    if snippet.rstrip("\n") != source:
        return False
    return len(source.splitlines()) == end - start + 1


def _verified_functions(doc):
    refs = doc.get("references") if isinstance(doc, dict) else None
    if not isinstance(refs, list) or len(refs) != 1:
        return set()
    return {
        name for name, spec in _REGISTRY.items()
        if any(_reference_ok(ref, spec) for ref in refs)
    }


def _literal(node, state, depth=0):
    state["nodes"] += 1
    if state["nodes"] > MAX_LITERAL_NODES:
        raise _ClauseError("字面量节点数量超过限制")
    if depth > MAX_LITERAL_DEPTH:
        raise _ClauseError("字面量嵌套深度超过限制")
    if isinstance(node, ast.Constant):
        value = node.value
        if value is None or isinstance(value, bool):
            return value
        if type(value) is int:
            if value.bit_length() > MAX_INT_BITS:
                raise _ClauseError("整数字面量超过限制")
            return value
        if type(value) is float:
            if not math.isfinite(value):
                raise _ClauseError("拒绝非有限浮点值")
            return value
        if type(value) is str:
            if len(value) > MAX_STRING_LENGTH:
                raise _ClauseError("字符串长度超过限制")
            return value
        raise _ClauseError("不支持的常量类型")
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub | ast.UAdd):
        operand = node.operand
        if not isinstance(operand, ast.Constant):
            raise _ClauseError("一元符号只允许作用于数字字面量")
        value = operand.value
        if isinstance(value, bool) or type(value) not in (int, float):
            raise _ClauseError("一元符号只允许作用于数字字面量")
        if type(value) is int and value.bit_length() > MAX_INT_BITS:
            raise _ClauseError("整数字面量超过限制")
        if type(value) is float and not math.isfinite(value):
            raise _ClauseError("拒绝非有限浮点值")
        state["nodes"] += 1
        return -value if isinstance(node.op, ast.USub) else +value
    if isinstance(node, ast.List | ast.Tuple):
        if len(node.elts) > MAX_CONTAINER_ITEMS:
            raise _ClauseError("容器元素数量超过限制")
        values = [_literal(element, state, depth + 1) for element in node.elts]
        return values if isinstance(node, ast.List) else tuple(values)
    if isinstance(node, ast.Dict):
        if len(node.keys) > MAX_CONTAINER_ITEMS:
            raise _ClauseError("字典条目数量超过限制")
        result = {}
        for key_node, value_node in zip(node.keys, node.values, strict=True):
            if key_node is None:
                raise _ClauseError("不允许字典解包")
            key = _literal(key_node, state, depth + 1)
            try:
                duplicate = key in result
            except TypeError as exc:
                raise _ClauseError("字典键不可哈希") from exc
            if duplicate:
                raise _ClauseError("拒绝重复键")
            result[key] = _literal(value_node, state, depth + 1)
        return result
    raise _ClauseError(f"不允许的表达式语法：{type(node).__name__}")


def _split_arrow(text):
    quote = None
    escaped = False
    pos = None
    arrow_len = 0
    index = 0
    while index < len(text):
        char = text[index]
        if quote is not None:
            if escaped:
                escaped = False
            elif char == "\\":
                escaped = True
            elif char == quote:
                quote = None
            index += 1
            continue
        if char in ("'", '"'):
            quote = char
            index += 1
            continue
        if char == "→" or text.startswith("->", index):
            if pos is not None:
                raise _ClauseError("每个样例只能包含一个箭头")
            pos = index
            arrow_len = 1 if char == "→" else 2
            index += arrow_len
            continue
        index += 1
    if quote is not None:
        raise _ClauseError("字符串引号未闭合")
    if pos is None:
        raise _ClauseError("缺少箭头（→ 或 ->）")
    return text[:pos].strip(), text[pos + arrow_len:].strip()


def _parse_call(left):
    if not left:
        raise _ClauseError("缺少函数调用")
    try:
        tree = ast.parse(left, mode="eval")
    except (SyntaxError, ValueError, MemoryError, RecursionError) as exc:
        raise _ClauseError("调用表达式不是受限的单条调用") from exc
    call = tree.body
    if not isinstance(call, ast.Call):
        raise _ClauseError("样例左侧必须是函数调用")
    if not isinstance(call.func, ast.Name):
        raise _ClauseError("不允许动态属性或复杂调用目标")
    if call.keywords:
        raise _ClauseError("只允许位置参数，不允许关键字参数")
    if any(isinstance(arg, ast.Starred) for arg in call.args):
        raise _ClauseError("不允许展开参数")
    state = {"nodes": 0}
    args = [_literal(arg, state) for arg in call.args]
    return call.func.id, args


def _parse_expected(right):
    if not right:
        raise _ClauseError("缺少预期返回值或异常类名")
    try:
        tree = ast.parse(right, mode="eval")
    except (SyntaxError, ValueError, MemoryError, RecursionError) as exc:
        raise _ClauseError("预期输出不是受限的单个字面量或异常类名") from exc
    body = tree.body
    if isinstance(body, ast.Name):
        cls = _EXCEPTIONS.get(body.id)
        if cls is None:
            raise _ClauseError(f"未知输出或异常类名：{body.id}")
        return "exception", body.id, cls
    value = _literal(body, {"nodes": 0})
    return "return", value, None


def _show(value):
    if isinstance(value, str):
        return repr(value)
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    except TypeError:
        return repr(value)


def _strict_equal(left, right):
    if type(left) is not type(right):
        return False
    if isinstance(left, list | tuple):
        return len(left) == len(right) and all(
            _strict_equal(a, b) for a, b in zip(left, right, strict=True)
        )
    if isinstance(left, dict):
        if len(left) != len(right):
            return False
        remaining = list(right.items())
        for key, value in left.items():
            for index, (other_key, other_value) in enumerate(remaining):
                if _strict_equal(key, other_key):
                    if not _strict_equal(value, other_value):
                        return False
                    remaining.pop(index)
                    break
            else:
                return False
        return True
    return left == right


def _temperature_boundary_included(args, expected, actual):
    # Called only after the trusted reference returned, so it already checked the inputs.
    # A sensor may have a boundary reading and a second, genuinely out-of-range one.
    if not isinstance(expected, list):
        return False
    samples, low, high = args
    return any(
        expected.count(sensor_id) > actual.count(sensor_id)
        for sensor_id, reading in samples if reading in (low, high)
    )


def _record(step, expression, *, function=None, expected=None, expected_kind=None,
            actual=None, outcome=None, passed=False, reason="", args=None, expected_cls=None):
    return {
        "step": step,
        "expression": expression,
        "function": function,
        "expected": expected,
        "expected_kind": expected_kind,
        "actual": actual,
        "outcome": outcome,
        "passed": passed,
        "reason": reason,
        "_args": args,
        "_expected_cls": expected_cls,
    }


def _check_clause(raw, step_number, verified):
    display = raw.strip()
    if len(display) > MAX_CLAUSE_LENGTH:
        return _record(step_number, display[:160], reason="样例超过长度限制")
    try:
        text = display
        if text.endswith("。"):
            text = text[:-1].strip()
        if not text:
            raise _ClauseError("空样例")
        if "#" in text:
            try:
                tokens = tokenize.generate_tokens(io.StringIO(text).readline)
                if any(t.type == tokenize.COMMENT for t in tokens):
                    raise _ClauseError("样例不能附带注释")
            except (tokenize.TokenError, SyntaxError) as exc:
                raise _ClauseError("不是完整样例") from exc
        left, right = _split_arrow(text)
        if len(left) > MAX_EXPRESSION_LENGTH:
            raise _ClauseError("调用表达式超过长度限制")
        if len(right) > MAX_EXPECTED_LENGTH:
            raise _ClauseError("预期输出超过长度限制")
        function, args = _parse_call(left)
        expected_kind, expected, expected_cls = _parse_expected(right)
    except _ClauseError as exc:
        return _record(step_number, display[:160], reason=f"样例解析被拒：{exc}")

    common = dict(
        function=function,
        expected=expected,
        expected_kind=expected_kind,
        args=args,
        expected_cls=expected_cls,
    )
    if function not in _REGISTRY:
        return _record(
            step_number, left,
            reason=f"未知函数或不可信函数：{function}", **common,
        )
    if function not in verified:
        return _record(
            step_number, left,
            reason=(
                "引用来源核验失败：文件、引用原文或行号与可信函数不一致"
                "（可能为伪造来源），拒绝调用本地函数"
            ),
            **common,
        )

    spec = _REGISTRY[function]
    try:
        inspect.signature(spec["fn"]).bind(*args)
    except TypeError:
        return _record(
            step_number, left,
            reason="参数数量不完整或与函数签名不符（禁止自动补参数）",
            **common,
        )

    exception_detail = None
    try:
        actual = spec["fn"](*args)
        outcome = "return"
        if expected_kind == "return" and _strict_equal(actual, expected):
            passed = True
            reason = ""
        elif expected_kind == "exception":
            passed = False
            reason = f"预期抛出 {expected}，实际正常返回 {_show(actual)}"
        else:
            passed = False
            if function == "temperature_anomalies" and _temperature_boundary_included(
                args, expected, actual
            ):
                reason = "返回值不匹配：等于端点的读数不越界"
            else:
                reason = (
                    f"返回值不匹配（含类型敏感比较）：预期 {_show(expected)}，实际 {_show(actual)}"
                )
    except Exception as exc:
        outcome = "exception"
        actual = type(exc).__name__
        exception_detail = str(exc)
        if expected_kind == "exception" and type(exc) is expected_cls:
            passed = True
            reason = ""
        elif expected_kind == "exception":
            passed = False
            reason = f"异常类型不匹配：预期 {expected}，实际 {actual}"
        else:
            passed = False
            reason = f"预期正常返回 {_show(expected)}，实际抛出 {actual}"

    entry = _record(
        step_number, left, function=function, expected=expected,
        expected_kind=expected_kind, actual=actual, outcome=outcome,
        passed=passed, reason=reason, args=args, expected_cls=expected_cls,
    )
    entry["_exception_detail"] = exception_detail
    return entry


def _orders_arg(record):
    args = record.get("_args")
    if not isinstance(args, list) or len(args) != 1:
        return None
    orders = args[0]
    if not isinstance(orders, list | tuple):
        return None
    return [order for order in orders if isinstance(order, dict)]


def _coverage_orders(records):
    missing = []
    mixed = zero = negative = non_integer = False
    for record in records:
        if record["function"] != "total_paid_cents" or not record["passed"]:
            continue
        orders = _orders_arg(record)
        if orders is None:
            continue
        paid = [o for o in orders if o.get("status") == "paid"]
        if record["outcome"] == "return":
            paid_pos = [
                o for o in paid
                if type(o.get("amount_cents")) is int and o["amount_cents"] > 0
            ]
            unpaid_pos = [
                o for o in orders
                if isinstance(o.get("status"), str) and o["status"] != "paid"
                and type(o.get("amount_cents")) is int and o["amount_cents"] > 0
            ]
            if len(paid_pos) >= 2 and len(unpaid_pos) >= 1:
                mixed = True
            paid_zero = [
                o for o in paid
                if type(o.get("amount_cents")) is int and o["amount_cents"] == 0
            ]
            if (paid_zero and len(paid_zero) == len(paid)
                    and type(record["expected"]) is int and record["expected"] == 0):
                zero = True
        elif (record["expected_kind"] == "exception"
              and record["expected"] == "ValueError"):
            amounts = [o.get("amount_cents") for o in paid if "amount_cents" in o]
            if (any(type(a) is int and a < 0 for a in amounts)
                    and all(type(a) is int for a in amounts)):
                negative = True
            if (any(type(a) is not int for a in amounts)
                    and not any(type(a) is int and a < 0 for a in amounts)):
                non_integer = True
    if not mixed:
        missing.append(
            "漏测（total_paid_cents）：需在同一例含至少两笔正金额已付和一笔正金额未付订单，"
            "以区分错误累加"
        )
    if not zero:
        missing.append("漏测（total_paid_cents）：缺少已付 0 金额且预期返回 0 的独立样例")
    if not negative:
        missing.append("漏测（total_paid_cents）：缺少已付负整数金额触发 ValueError 的异常样例")
    if not non_integer:
        missing.append(
            "漏测（total_paid_cents）：缺少已付非整数金额触发 ValueError 的异常样例"
        )
    return missing


def _inventory_pairs(record):
    args = record.get("_args")
    if not isinstance(args, list) or len(args) != 2:
        return None
    items, threshold = args
    if not isinstance(items, list | tuple):
        return None
    if type(threshold) is not int or threshold <= 0:
        return None
    pairs = []
    for item in items:
        if not isinstance(item, list | tuple) or len(item) != 2:
            return None
        sku, qty = item
        if not isinstance(sku, str) or type(qty) is not int:
            return None
        pairs.append((sku, qty))
    return pairs, threshold


def _coverage_inventory(records):
    missing = []
    ordered = equal_threshold = above_threshold = False
    invalid_threshold = invalid_container = invalid_sku = invalid_qty = False
    empty_input = zero_quantity = False
    for record in records:
        if record["function"] != "inventory_low_stock" or not record["passed"]:
            continue
        if record["outcome"] == "return":
            parsed = _inventory_pairs(record)
            if parsed is None:
                continue
            pairs, threshold = parsed
            empty_input |= not pairs and record["actual"] == []
            zero_quantity |= any(qty == 0 and sku in record["actual"] for sku, qty in pairs)
            hits = [sku for sku, qty in pairs if qty < threshold]
            expected = record["expected"]
            if (len(hits) >= 2 and isinstance(expected, list)
                    and expected == hits
                    and any(hits[i] > hits[j]
                            for i in range(len(hits)) for j in range(i + 1, len(hits)))):
                ordered = True
            if any(qty == threshold for _, qty in pairs):
                equal_threshold = True
            if any(qty > threshold for _, qty in pairs):
                above_threshold = True
        elif (record["expected_kind"] == "exception"
              and record["expected"] in ("ValueError", "TypeError")):
            detail = record["_exception_detail"]
            if detail == "threshold must be a positive integer":
                invalid_threshold = True
            elif detail == "items must be a sequence":
                invalid_container = True
            elif detail == "sku must be a non-empty string":
                invalid_sku = True
            elif detail == "qty must be a non-negative integer":
                invalid_qty = True
    if not ordered:
        missing.append(
            "漏测（inventory_low_stock）：缺少保序样例，同一例至少两种命中商品编号按输入顺序呈逆字母序"
        )
    if not empty_input:
        missing.append("漏测（inventory_low_stock）：缺少空列表配合法阈值的调用")
    if not zero_quantity:
        missing.append("漏测（inventory_low_stock）：缺少零库存商品命中的样例")
    if not equal_threshold:
        missing.append("漏测（inventory_low_stock）：缺少数量等于阈值的排除样例")
    if not above_threshold:
        missing.append("漏测（inventory_low_stock）：缺少数量大于阈值的排除样例")
    if not invalid_threshold:
        missing.append(
            "漏测（inventory_low_stock）：缺少非法输入（阈值非法）且精确匹配 ValueError 的异常样例"
        )
    if not invalid_container:
        missing.append(
            "漏测（inventory_low_stock）：缺少非法输入（非序列容器）且精确匹配 TypeError 的异常样例"
        )
    if not invalid_sku:
        missing.append(
            "漏测（inventory_low_stock）：缺少非法输入（空白或非字符串标识）"
            "且精确匹配 ValueError 的异常样例"
        )
    if not invalid_qty:
        missing.append(
            "漏测（inventory_low_stock）：缺少非法输入（数量非法）且精确匹配 ValueError 的异常样例"
        )
    return missing


def _temperature_data(record):
    args = record.get("_args")
    if not isinstance(args, list) or len(args) != 3:
        return None
    samples, low, high = args
    if (not isinstance(samples, list | tuple)
            or type(low) not in (int, float) or type(high) not in (int, float)
            or not math.isfinite(low) or not math.isfinite(high) or not low < high):
        return None
    pairs = []
    for sample in samples:
        if not isinstance(sample, list | tuple) or len(sample) != 2:
            return None
        sensor_id, reading = sample
        if (not isinstance(sensor_id, str) or not sensor_id.strip()
                or type(reading) not in (int, float)
                or not math.isfinite(reading)):
            return None
        pairs.append((sensor_id, reading))
    return pairs, low, high


def _coverage_temperature(records):
    missing = []
    boundary_low = boundary_high = both_sides = ordered = False
    invalid_bounds = invalid_sensor = invalid_reading = False
    for record in records:
        if record["function"] != "temperature_anomalies" or not record["passed"]:
            continue
        if record["outcome"] == "return":
            parsed = _temperature_data(record)
            if parsed is None:
                continue
            pairs, low, high = parsed
            expected = record["expected"]
            if not isinstance(expected, list):
                continue
            below = False
            above = False
            for _, reading in pairs:
                if reading == low:
                    boundary_low = True
                if reading == high:
                    boundary_high = True
                if reading < low:
                    below = True
                if reading > high:
                    above = True
            if below and above:
                both_sides = True
            if (len(expected) >= 2 and all(isinstance(item, str) for item in expected)
                    and any(expected[i] > expected[j]
                            for i in range(len(expected))
                            for j in range(i + 1, len(expected)))):
                ordered = True
        elif record["expected_kind"] == "exception" and record["expected"] == "ValueError":
            # Use the actual branch taken by the pinned reference. A single invalid
            # range must not count for invalid fields that were never inspected.
            detail = record["_exception_detail"]
            invalid_bounds |= detail == "invalid samples or bounds" and isinstance(
                record["_args"][0], list | tuple
            )
            invalid_sensor |= detail == "sensor_id must be a non-empty string"
            invalid_reading |= detail == "reading must be a finite number"
    if not boundary_low:
        missing.append("漏测（temperature_anomalies）：缺少读数等于下限 low 的边界样例")
    if not boundary_high:
        missing.append("漏测（temperature_anomalies）：缺少读数等于上限 high 的边界样例")
    if not both_sides:
        missing.append(
            "漏测（temperature_anomalies）：缺少同一例两侧越界（低于 low 且高于 high）的样例"
        )
    if not ordered:
        missing.append(
            "漏测（temperature_anomalies）：缺少明确输出顺序的样例（至少两个异常按输入原序且非升序）"
        )
    if not invalid_bounds:
        missing.append("漏测（temperature_anomalies）：缺少非法输入（上下限）异常")
    if not invalid_sensor:
        missing.append("漏测（temperature_anomalies）：缺少非法设备编号异常")
    if not invalid_reading:
        missing.append("漏测（temperature_anomalies）：缺少非法读数异常")
    return missing


_COVERAGE = {
    "total_paid_cents": _coverage_orders,
    "inventory_low_stock": _coverage_inventory,
    "temperature_anomalies": _coverage_temperature,
}


def check_draft(doc: dict) -> dict:
    """Validate one anonymous projection document without executing its text."""
    issues = []
    checks = []
    if not isinstance(doc, dict):
        return {"passed": False, "checks": [], "issues": ["文档必须是 JSON 对象"]}

    references = doc.get("references")
    if not isinstance(references, list) or not references:
        issues.append("references 缺失、为空或格式错误，无法核验引用来源")
    verified = _verified_functions(doc)
    if not verified:
        issues.append("引用来源未通过核验，本套检查仅接受一段完整的固定样例引用")

    draft = doc.get("draft")
    if not isinstance(draft, dict):
        issues.append("缺少 draft 对象")
        steps = []
    else:
        steps = draft.get("steps")
        if not isinstance(steps, list):
            issues.append("draft.steps 缺失或不是列表")
            steps = []

    if len(steps) > 3:
        issues.append("草稿最多允许三个步骤")
    records = []
    total = 0
    for step_number, step in enumerate(steps, 1):
        if not isinstance(step, str):
            issues.append(f"draft.steps 第 {step_number} 项不是字符串")
            continue
        text = step.strip()
        if not text.startswith(_PREFIX):
            issues.append(f"步骤 {step_number} 缺少待测假设标记，未执行")
            continue
        if len(step) > MAX_STEP_LENGTH:
            record = _record(
                step_number, text[:160], reason="样例解析被拒：待测假设步骤超过长度限制"
            )
            records.append(record)
            continue
        body = text[len(_PREFIX):].strip()
        if not body:
            records.append(_record(step_number, "", reason="待测假设缺少样例"))
            continue
        clauses = body.split("；")
        if len(clauses) > MAX_CLAUSES_PER_STEP:
            records.append(
                _record(step_number, body[:160], reason="单步候选样例数量超过限制")
            )
            continue
        for clause in clauses:
            total += 1
            if total > MAX_TOTAL_HYPOTHESES:
                records.append(
                    _record(step_number, clause.strip()[:160], reason="候选样例总数超过限制")
                )
                continue
            records.append(_check_clause(clause, step_number, verified))

    checks = [{key: value for key, value in record.items() if not key.startswith("_")}
              for record in records]
    for record in records:
        if not record["passed"]:
            issues.append(
                f"步骤 {record['step']} 样例未通过（{record['expression']}）：{record['reason']}"
            )

    if not records:
        issues.append("草稿没有以“待测假设：”开头的可执行候选样例，仅交付文案不算合格")

    active = set(verified)
    for record in records:
        if record["function"] in _REGISTRY:
            active.add(record["function"])
    if not active:
        issues.append("未识别到受信任的参考函数或候选样例所属函数")

    for name in sorted(active):
        issues.extend(_COVERAGE[name](records))

    passed = bool(records) and not issues and all(record["passed"] for record in records)
    return {"passed": passed, "checks": checks, "issues": issues}


def _no_duplicate_pairs(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"JSON 对象含重复键：{key}")
        result[key] = value
    return result


def _strict_float(text):
    value = float(text)
    if not math.isfinite(value):
        raise ValueError("JSON 含非有限浮点数")
    return value


def _reject_constant(text):
    raise ValueError(f"JSON 含非有限常量：{text}")


def _load_json(path):
    text = Path(path).read_text(encoding="utf-8")
    return json.loads(
        text,
        object_pairs_hook=_no_duplicate_pairs,
        parse_float=_strict_float,
        parse_constant=_reject_constant,
    )


def main(argv=None):
    files = list(sys.argv[1:] if argv is None else argv)
    if not files:
        print("用法：python check_draft_examples.py FILE.json ...")
        return 2
    all_passed = True
    for filename in files:
        print(f"== {filename} ==")
        try:
            doc = _load_json(filename)
        except Exception as exc:
            print(f"文件读取失败：{exc}")
            print("结论：FAIL")
            all_passed = False
            continue
        result = check_draft(doc)
        for check in result["checks"]:
            status = "PASS" if check["passed"] else "FAIL"
            expected = check["expected"]
            if check["expected_kind"] == "exception":
                expected_text = str(expected)
            elif check["expected_kind"] == "return":
                expected_text = _show(expected)
            else:
                expected_text = "无"
            actual = check["actual"]
            actual_text = (
                str(actual) if check["outcome"] == "exception"
                else (_show(actual) if check["outcome"] == "return" else "无")
            )
            print(
                f"[{status}] 步骤 {check['step']} {check['expression']} "
                f"预期={expected_text} 实测={actual_text}"
            )
            if not check["passed"]:
                print(f"  原因：{check['reason']}")
        for issue in result["issues"]:
            print(f"漏测/问题：{issue}")
        print(f"结论：{'PASS' if result['passed'] else 'FAIL'}")
        if not result["passed"]:
            all_passed = False
    return 0 if all_passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
