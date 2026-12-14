"""Recognize explicit input rejection conditions. Never run submitted Python."""

from __future__ import annotations

import ast
import re

from app.tools.condition_evidence import anchor
from app.tools.python_conditions import _body, _functions, _name
from app.tools.python_numeric import REVERSE_COMPARISON
from app.tools.python_numeric import signed_number as _number

_LIMIT = re.compile(r"(低于|小于|少于|高于|大于|超过)\s*(-?\d+(?:\.\d+)?)")
_DATE = re.compile(r"(?:结束|截止)(?:日期|日|时间)?(?:早于|小于|在)(?:开始|起始)")
_IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z_0-9]*")
_POSITIVE = re.compile(
    r"严格大于\s*[零0](?![.\d])|大于零|必须(?:是|为)?正数|零和负数|非正(?:数|金额|值)"
    r"|(?:金额|价格|数量|权重)\s*(?:必须|需|应)?\s*(?:大于|>)\s*0(?![.\d])"
)
_FIELDS = {
    r"用户名|账号名": {"username", "user_name", "login"},
    r"邮箱|邮件地址": {"email", "mail", "email_address"},
    r"手机号|联系电话": {"mobile", "phone", "phone_number"},
}


def _format_request(title):
    """Translate only a stated sequence of simple classes, never run a submitted regex."""
    if not re.search("大写字母|小写字母", title) or "数字" not in title:
        return None
    pieces = []
    for size, kind in re.findall(
        r"([一二三四五六七八九十两]|\d{1,3})\s*[位个]?\s*(?:英文|ASCII\s*)?(大写字母|小写字母|数字|短横线|连字符|下划线)",
        title,
    ):
        n = (
            int(size)
            if size.isdigit()
            else ("零一二三四五六七八九十".index(size.replace("两", "二")))
        )
        code = {
            "大写字母": "[A-Z]",
            "小写字母": "[a-z]",
            "数字": "[0-9]",
            "短横线": "-",
            "连字符": "-",
            "下划线": "_",
        }[kind]
        pieces.append(code if n == 1 else f"{code}{{{n}}}")
    return "".join(pieces) if len(pieces) >= 2 else None


def _requested(title):
    if not re.search(r"拒绝|报错|抛出|无效|校验|验证|检查|不允许|拦截", title):
        return {}
    if re.search("表头|列名", title) and "缺" in title:
        fields = _IDENTIFIER.findall(title.split("缺", 1)[1].split("时", 1)[0])
        return {("column", field): "列 " + field for field in fields if not field.endswith("Error")}
    wanted = {}
    if fmt := _format_request(title):
        wanted["format", fmt] = "完整字符串格式"
    if re.search(r"严格递增|严格升序|单调递增且不", title):
        wanted["increasing", None] = "相邻输入严格递增"
    if "Decimal" in title and (
        total := re.search(
            r"(?:合计|总和|总计|求和)[^，。；\d]{0,10}(?:不等于|必须为|应为|等于)\s*(\d+(?:\.\d+)?)",
            title,
        )
    ):
        wanted["total", total[1]] = f"Decimal 求和等于 {total[1]}"
    if _POSITIVE.search(title):
        wanted["<", 0] = "负数"
        wanted["zero", None] = "零值"
    for verb, value in _LIMIT.findall(title):
        if verb == "大于" and float(value) == 0 and ("zero", None) in wanted:
            continue
        op = "<" if verb in {"低于", "小于", "少于"} else ">"
        wanted[op, float(value)] = f"{verb} {value} 的输入"
    if re.search(r"只(?:含有?|有)空[白格]|全[是为]?空[白格]|纯空[白格]|空白字符", title):
        wanted["blank", None] = "全空白输入"
    if re.search(r"重复|相同(?:标识|编号|记录|值)|已出现", title):
        wanted["duplicate", None] = "重复输入"
    if _DATE.search(title):
        wanted["order", None] = "结束早于开始"
    if re.search(r"周末|周六[和或、及](?:周日|周天)|星期六[和或、及]星期日", title):
        wanted["weekend", None] = "周末日期"
    return wanted


def _terms(test):
    # 'if a or b: raise' rejects either input. 'if a and b' does not.
    if isinstance(test, ast.BoolOp) and isinstance(test.op, ast.Or):
        return test.values
    return [test]


def _zero_guard(test, inputs):
    """Normalize the rejected side of a comparison for finite numeric inputs."""
    inverse = isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not)
    comparison = test.operand if inverse else test
    if not isinstance(comparison, ast.Compare) or len(comparison.ops) != 1:
        return None
    a, b = comparison.left, comparison.comparators[0]
    op = type(comparison.ops[0])
    if _number(a) == 0:
        a, b = b, a
        op = REVERSE_COMPARISON.get(op, op)
    if not isinstance(a, ast.Name) or a.id not in inputs or _number(b) != 0:
        return None
    if inverse:
        op = {ast.Gt: ast.LtE, ast.GtE: ast.Lt, ast.NotEq: ast.Eq}.get(op)
    if op == ast.LtE:
        return [("<", 0), ("zero", None)]
    if op == ast.Eq:
        return [("zero", None)]
    if op == ast.Lt:
        return [("<", 0)]
    return None


def _input_names(fn, nodes):
    names = {arg.arg for arg in (*fn.args.posonlyargs, *fn.args.args, *fn.args.kwonlyargs)}
    for stmt in sorted(nodes, key=lambda n: getattr(n, "lineno", 0)):
        if isinstance(stmt, ast.Assign):
            source, targets = stmt.value, stmt.targets
        elif isinstance(stmt, ast.For):
            source, targets = stmt.iter, [stmt.target]
        else:
            continue
        bound = {
            n.id
            for t in targets
            for n in ast.walk(t)
            if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)
        }
        if any(isinstance(v, ast.Name) and v.id in names for v in ast.walk(source)):
            names.update(bound)
        else:
            names.difference_update(bound)
    return names


def _field_container(expr, readers):
    if isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.Or):
        expr = expr.values[0]
    return (
        isinstance(expr, ast.Attribute)
        and expr.attr == "fieldnames"
        and _name(expr.value) in readers
    )


def _guard_facts(test, inputs, readers, sets):
    if bounds := _zero_guard(test, inputs):
        yield from bounds
        return
    if isinstance(test, ast.Call) and _name(test.func) == "any" and len(test.args) == 1:
        gen = test.args[0]
        if isinstance(gen, ast.GeneratorExp) and len(gen.generators) == 1:
            loop = gen.generators[0]
            if not loop.ifs and any(
                isinstance(n, ast.Name) and n.id in inputs for n in ast.walk(loop.iter)
            ):
                yield from _guard_facts(gen.elt, {_name(loop.target)}, readers, sets)
        return
    if isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not):
        call = test.operand
        if (
            isinstance(call, ast.Call)
            and isinstance(call.func, ast.Attribute)
            and call.func.attr == "strip"
            and not call.args
            and _name(call.func.value) in inputs
        ):
            yield "blank", None
        return
    if not isinstance(test, ast.Compare) or len(test.ops) != 1:
        return
    a, op, b = test.left, test.ops[0], test.comparators[0]
    if (
        isinstance(op, ast.Is)
        and isinstance(b, ast.Constant)
        and b.value is None
        and isinstance(a, ast.Call)
        and isinstance(a.func, ast.Attribute)
        and _name(a.func.value) == "re"
        and a.func.attr == "fullmatch"
        and len(a.args) == 2
        and not a.keywords
        and isinstance(a.args[0], ast.Constant)
        and _name(a.args[1]) in inputs
    ):
        yield "format", a.args[0].value
    if (
        isinstance(op, ast.NotEq)
        and isinstance(a, ast.Call)
        and _name(a.func) == "sum"
        and len(a.args) == 2
        and isinstance(b, ast.Call)
        and any(isinstance(n, ast.Name) and n.id in inputs for n in ast.walk(a.args[0]))
    ):
        start = a.args[1]
        if (
            isinstance(start, ast.Call)
            and _name(start.func) == _name(b.func) == "Decimal"
            and len(start.args) == len(b.args) == 1
            and isinstance(b.args[0], ast.Constant)
            and getattr(start.args[0], "value", None) in ("0", 0)
        ):
            yield "total", str(b.args[0].value)
    if isinstance(op, ast.NotIn) and isinstance(a, ast.Constant) and _field_container(b, readers):
        yield "column", a.value
    if isinstance(op, ast.In) and _name(a) in inputs and _name(a) in sets.get(_name(b), ()):
        yield "duplicate", None
    if (
        isinstance(a, ast.Call)
        and isinstance(a.func, ast.Attribute)
        and _name(a.func.value) in inputs
        and a.func.attr in {"weekday", "isoweekday"}
    ):
        start = 5 if a.func.attr == "weekday" else 6
        if (
            (isinstance(op, ast.GtE) and _number(b) == start)
            or (isinstance(op, ast.Gt) and _number(b) == start - 1)
            or (
                isinstance(op, ast.In)
                and isinstance(b, ast.List | ast.Set | ast.Tuple)
                and {_number(x) for x in b.elts} == {start, start + 1}
            )
        ):
            yield "weekend", None
    if not isinstance(op, ast.Gt | ast.Lt):
        return
    if isinstance(op, ast.Gt):
        a, b = b, a
    if _name(a) in inputs and _number(b) is not None:
        yield "<", _number(b)
    if _name(b) in inputs and _number(a) is not None:
        yield ">", _number(a)
    if (
        _name(a) in inputs
        and _name(b) in inputs
        and re.search(r"end|finish|截止|结束", _name(a))
        and re.search(r"start|begin|开始", _name(b))
    ):
        yield "order", None


def _bindings(nodes):
    readers, sets = set(), {}
    for node in nodes:
        if not isinstance(node, ast.Assign) or not isinstance(node.value, ast.Call):
            continue
        func = _name(node.value.func)
        for target in node.targets:
            if func == "DictReader" and node.value.args:
                readers.add(_name(target))
            elif func == "set" and not node.value.args:
                sets[_name(target)] = set()
    for node in nodes:
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            receiver = _name(node.func.value)
            if node.func.attr == "add" and receiver in sets and len(node.args) == 1:
                sets[receiver].add(_name(node.args[0]))
    return readers, sets


def _checked_input(part, inputs, readers):
    if isinstance(part, ast.Call) and part.args and isinstance(part.args[0], ast.GeneratorExp):
        part = part.args[0].generators[0].iter
    return next(
        (
            node.id
            for node in ast.walk(part)
            if isinstance(node, ast.Name) and (node.id in inputs or node.id in readers)
        ),
        "",
    )


def _rejects_out_of_order(nodes, check, inputs):
    test = check.test
    if not isinstance(test, ast.Compare) or len(test.ops) != 1:
        return False
    for loop in nodes:
        if not isinstance(loop, ast.For) or check not in loop.body:
            continue
        call = loop.iter
        if not (
            isinstance(call, ast.Call)
            and _name(call.func) == "pairwise"
            and len(call.args) == 1
            and _name(call.args[0]) in inputs
            and isinstance(loop.target, ast.Tuple)
            and len(loop.target.elts) == 2
        ):
            continue
        before, after = map(_name, loop.target.elts)
        a, b = _name(test.left), _name(test.comparators[0])
        return (
            (a, b) == (before, after)
            and isinstance(test.ops[0], ast.GtE)
            or (a, b) == (after, before)
            and isinstance(test.ops[0], ast.LtE)
        )
    return False


def _positive_checks(fn, title):
    """Only follow unchanged input values through straight-line rejection guards."""
    inputs = {a.arg for a in fn.args.posonlyargs + fn.args.args + fn.args.kwonlyargs}
    if "金额" in title:
        inputs = {
            name for name in inputs
            if re.search(
                r"amount|price|money|cost|charge|total|金额|^(?:x|n|value|amt)$", name, re.I
            )
        }
    for stmt in fn.body:
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant):
            continue
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name):
                    if isinstance(stmt.value, ast.Name) and stmt.value.id in inputs:
                        inputs.add(target.id)
                    else:
                        inputs.discard(target.id)
            continue
        if not isinstance(stmt, ast.If) or stmt.orelse or not isinstance(stmt.body[0], ast.Raise):
            return
        parts = _terms(stmt.test)
        if len(parts) > 1 and not all(_zero_guard(p, inputs) for p in parts):
            return
        yield stmt, inputs


def assess_validation(title, files):
    wanted = _requested(title)
    if not wanted:
        return None
    errors = {s for s in _IDENTIFIER.findall(title) if s.endswith("Error")}
    positive = ("zero", None) in wanted
    fields = next((names for pattern, names in _FIELDS.items() if re.search(pattern, title)), None)
    best = {}
    for file in files:
        for fn, _, _ in _functions(file):
            nodes = list(_body(fn))
            names = _input_names(fn, nodes)
            readers, sets = _bindings(nodes)
            # Two different variables in one function cannot jointly prove a range.
            by_input = {}
            checks = _positive_checks(fn, title) if positive else ((n, names) for n in nodes)
            for check, inputs in checks:
                if not isinstance(check, ast.If) or not check.body:
                    continue
                stmt = check.body[0]
                if not isinstance(stmt, ast.Raise) or stmt.exc is None:
                    continue
                error = _name(stmt.exc.func if isinstance(stmt.exc, ast.Call) else stmt.exc)
                if errors and error not in errors:
                    continue
                if ("increasing", None) in wanted and _rejects_out_of_order(nodes, check, inputs):
                    by_input.setdefault("", {})["increasing", None] = (
                        file,
                        check.lineno,
                        stmt.lineno,
                    )
                for part in _terms(check.test):
                    key = _checked_input(part, inputs, readers)
                    if fields and key not in fields:
                        continue
                    for fact in _guard_facts(part, inputs, readers, sets):
                        if fact not in wanted:
                            continue
                        found = by_input.setdefault(key, {})
                        found[fact] = (file, check.lineno, stmt.lineno)
            for found in by_input.values():
                if len(found) > len(best):
                    best = found
    if not best:
        return []
    missing = [label for key, label in wanted.items() if key not in best]
    message = (
        "已找到以下检查：" + "、".join(label for key, label in wanted.items() if key in best) + "。"
    )
    if missing:
        message += "还未确认是否检查" + "、".join(missing) + "。"
    return [
        anchor(f, "Python", "python_code", start, end, "medium" if missing else "high", message)
        for f, start, end in dict.fromkeys(best.values())
    ]
