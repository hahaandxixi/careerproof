"""Bounded proofs for returned sequences. Unknown control flow earns no full credit."""

import ast
import re

from app.tools.python_numeric import REVERSE_COMPARISON, signed_number

_ID = r"[a-zA-Z_][a-zA-Z0-9_]*"
_COLUMNS = re.compile(rf"({_ID})\s*(?:和|与|及|、|，|,)\s*({_ID})\s*(?:两列|列|字段)")
_THRESHOLD = re.compile(
    r"(不低于|不少于|不超过|至多|大于|小于|低于|高于|>=|<=|>|<)\s*(-?\d{1,15})(?![\d.])"
)
_COMPARISONS = {
    "不低于": ast.GtE, "不少于": ast.GtE, "不超过": ast.LtE, "至多": ast.LtE,
    "大于": ast.Gt, "小于": ast.Lt, "低于": ast.Lt, "高于": ast.Gt,
    ">": ast.Gt, "<": ast.Lt, ">=": ast.GtE, "<=": ast.LtE,
}


def sequence_task(title):
    if re.search("JSON", title, re.I) and "行号" in title and re.search("错误|失败|异常", title):
        return _json_lines
    if "CSV" in title.upper() and _COLUMNS.search(title) and _THRESHOLD.search(title):
        return _column_filter
    if (
        re.search("首尾|两端|strip", title, re.I) and re.search("空白|空格", title)
        and re.search("去重|重复|首次|第一次", title)
        and re.search("空串|空字符串|空值|空项", title)
    ):
        return _distinct
    if (
        re.search("每个|按|每组|各个|分组", title) and re.search("最大值|最小值", title)
        and re.search("非负|忽略负数|剔除负数|跳过负数", title)
    ):
        return _extreme
    return None


def _id(expr):
    return expr.id if isinstance(expr, ast.Name) else None


def _input(expr, fn):
    return _id(expr) in {a.arg for a in fn.args.posonlyargs + fn.args.args + fn.args.kwonlyargs}


def _call(expr, method, count):
    return (
        isinstance(expr, ast.Call) and isinstance(expr.func, ast.Attribute)
        and expr.func.attr == method and len(expr.args) == count and not expr.keywords
    )


def _append(stmt):
    if isinstance(stmt, ast.Expr) and _call(stmt.value, "append", 1):
        return _id(stmt.value.func.value), stmt.value.args[0]
    return None, None


def _comparison(expr):
    """Put the constant on the right, preserving strict and inclusive operators."""
    if isinstance(expr, ast.Compare) and len(expr.ops) == 1:
        left, right, op = expr.left, expr.comparators[0], type(expr.ops[0])
        if signed_number(left) is not None:
            left, right = right, left
            op = REVERSE_COMPARISON.get(op)
        value = signed_number(right)
        if type(value) is int:
            return left, op, value
    return None, None, None


def _empty_outputs(assigned):
    return {
        name for name, expr in assigned.items()
        if isinstance(expr, ast.List) and not expr.elts
    }


def check_sequence(fn, task, title):
    """Follow local initializers, one loop or comprehension, and its actual return."""
    assigned, loop = {}, None
    for stmt in fn.body:
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant):
            continue
        if isinstance(stmt, ast.Return):
            if not loop and task is not _column_filter:
                return None
            result = task(fn, assigned, loop, stmt.value, title)
            if not result:
                return None
            start, facts = result
            if not any(facts.values()):
                return None
            if re.search("排序|逆序|倒序|写入|持久化|分页|四舍五入|正则|最后一次|大小写", title):
                facts["其他处理要求"] = False
            return start, stmt.end_lineno, facts
        if loop:
            return None
        if isinstance(stmt, ast.For) and not stmt.orelse:
            loop = stmt
            continue
        if not isinstance(stmt, ast.Assign) or len(stmt.targets) != 1:
            return None
        target, value = stmt.targets[0], stmt.value
        if isinstance(target, ast.Tuple) and isinstance(value, ast.Tuple):
            if len(target.elts) != len(value.elts):
                return None
            pairs = zip(target.elts, value.elts, strict=True)
        else:
            pairs = [(target, value)]
        for key, initial in pairs:
            if not _id(key) or _input(key, fn):
                return None
            assigned[key.id] = initial
    return None


def _distinct(fn, assigned, loop, returned, title):
    if not _input(loop.iter, fn) or not _id(loop.target) or len(loop.body) < 2:
        return None
    clean, *body = loop.body
    if not (
        isinstance(clean, ast.Assign) and len(clean.targets) == 1
        and _call(clean.value, "strip", 0) and _id(clean.value.func.value) == loop.target.id
    ):
        return None
    token, output = _id(clean.targets[0]), _id(returned)
    if not token or output not in _empty_outputs(assigned) or output in {token, loop.target.id}:
        return None
    nonempty = unique = False
    while body and isinstance(body[0], ast.If):
        check = body[0]
        if check.orelse:
            return None
        skip = len(check.body) == 1 and isinstance(check.body[0], ast.Continue)
        if not skip and len(body) != 1:
            return None
        test = check.test
        if isinstance(test, ast.BoolOp):
            terms = test.values if isinstance(test.op, ast.Or if skip else ast.And) else []
        else:
            terms = [test]
        for term in terms:
            if skip and isinstance(term, ast.UnaryOp) and isinstance(term.op, ast.Not):
                nonempty |= _id(term.operand) == token
            elif not skip and _id(term) == token:
                nonempty = True
            elif (
                isinstance(term, ast.Compare) and len(term.ops) == 1
                and isinstance(term.ops[0], ast.In if skip else ast.NotIn)
                and _id(term.left) == token and _id(term.comparators[0]) == output
            ):
                unique = True
            else:
                return None
        body = body[1:] if skip else check.body
    if len(body) != 1:
        return None
    receiver, value = _append(body[0])
    return loop.lineno, {
        "清理首尾空白": True, "排除空串": nonempty, "仅保留首次出现": unique,
        "按原顺序返回清理后的结果": receiver == output and _id(value) == token,
    }


def _extreme(fn, assigned, loop, returned, title):
    if not (
        _input(loop.iter, fn) and isinstance(loop.target, ast.Tuple) and len(loop.target.elts) == 2
        and isinstance(loop.body[0], ast.If) and not loop.body[0].orelse
    ):
        return None
    group, value = map(_id, loop.target.elts)
    output = _id(returned)
    initial = assigned.get(output)
    if not group or not value or not isinstance(initial, ast.Dict) or initial.keys:
        return None
    guard = loop.body[0]
    skip = len(guard.body) == 1 and isinstance(guard.body[0], ast.Continue)
    updates = loop.body[1:] if skip else guard.body
    if len(updates) != 1 or not isinstance(updates[0], ast.Assign):
        return None
    write = updates[0]
    target, call = write.targets[0], write.value
    if not (
        isinstance(target, ast.Subscript) and _id(target.value) == output
        and isinstance(call, ast.Call) and len(call.args) == 2 and not call.keywords
    ):
        return None
    sample, old = call.args
    if _id(old) == value:
        old, sample = sample, old
    op = "min" if "最小值" in title else "max"
    expr, bound, limit = _comparison(guard.test)
    valid = (
        _call(old, "get", 2) and _id(old.func.value) == output and _id(old.args[0]) == group
        and (_id(old.args[1]) == value or (
            op == "max" and isinstance(old.args[1], ast.Constant) and old.args[1].value == 0
        ))
    )
    return loop.lineno, {
        "分组取值": _id(target.slice) == group,
        "保留零且排除负数": _id(expr) == value and limit == 0
        and bound is (ast.Lt if skip else ast.GtE) and (skip or len(loop.body) == 1),
        "按组更新极值": valid and _id(call.func) == op and _id(sample) == value,
    }


def _json_lines(fn, assigned, loop, returned, title):
    call = loop.iter
    if not (
        isinstance(call, ast.Call) and _id(call.func) == "enumerate"
        and len(call.args) in {1, 2} and _input(call.args[0], fn)
        and isinstance(loop.target, ast.Tuple) and len(loop.target.elts) == 2
        and isinstance(loop.body[0], ast.Try)
    ):
        return None
    index, line = map(_id, loop.target.elts)
    attempt = loop.body[0]
    if not index or not line or len(attempt.handlers) != 1 or attempt.finalbody or attempt.orelse:
        return None
    handler = attempt.handlers[0]
    if len(attempt.body) != 1:
        return None
    stmt = attempt.body[0]
    if isinstance(stmt, ast.Assign) and len(loop.body) == 2:
        good, item = _append(loop.body[1])
        parsed = stmt.value if _id(stmt.targets[0]) and _id(item) == _id(stmt.targets[0]) else None
    else:
        good, parsed = _append(stmt)
    if not (
        _call(parsed, "loads", 1) and _id(parsed.func.value) == "json"
        and _id(parsed.args[0]) == line and good in _empty_outputs(assigned)
    ):
        return None
    bad, saved = _append(handler.body[0])
    failure = handler.type
    catches = _id(failure) in {"ValueError", "JSONDecodeError"} or (
        isinstance(failure, ast.Attribute) and _id(failure.value) == "json"
        and failure.attr == "JSONDecodeError"
    )
    requested = re.search(r"(?:从|起始为|起点为)\s*(\d{1,9}|一|零)", title)
    start = call.args[1] if len(call.args) == 2 else next(
        (k.value for k in call.keywords if k.arg == "start"), ast.Constant(0)
    )
    facts = {
        "逐行解析并收集合法值": True,
        "另存解析失败行号": catches and bad != good and bad in _empty_outputs(assigned)
        and _id(saved) == index,
        "出错后继续处理": (
            len(handler.body) == 2 and isinstance(handler.body[1], ast.Continue)
            or len(handler.body) == 1 and len(loop.body) == 1
        ) and len(loop.body) == (2 if isinstance(stmt, ast.Assign) else 1),
    }
    if requested:
        expected = int(requested[1].replace("一", "1").replace("零", "0"))
        facts["行号起点"] = isinstance(start, ast.Constant) and start.value == expected
    if "返回" in title:
        facts["返回两份结果"] = (
            isinstance(returned, ast.Tuple) and list(map(_id, returned.elts)) == [good, bad]
        )
    return loop.lineno, facts


def _column_filter(fn, assigned, loop, returned, title):
    if loop or not isinstance(returned, ast.ListComp) or len(returned.generators) != 1:
        return None
    generator = returned.generators[0]
    row = _id(generator.target)
    reader = assigned.get(_id(generator.iter), generator.iter)
    if not row or not isinstance(reader, ast.Call) or not reader.args:
        return None
    source = reader.args[0]
    if isinstance(source, ast.Call) and _id(source.func) == "StringIO" and len(source.args) == 1:
        source = source.args[0]
    if not _input(source, fn) or not _call(reader, "DictReader", 1):
        return None

    def column(expr):
        if isinstance(expr, ast.Subscript) and _id(expr.value) == row:
            return getattr(expr.slice, "value", None)
        return None

    result, tested = _COLUMNS.search(title).groups()
    projection = re.search(rf"返回\s*({_ID})", title)
    if projection and projection[1] == tested:
        result, tested = tested, result
    verb, number = _THRESHOLD.search(title).groups()
    expr, op, limit = _comparison(generator.ifs[0]) if len(generator.ifs) == 1 else (None,) * 3
    numeric = (
        isinstance(expr, ast.Call) and _id(expr.func) == "int" and not expr.keywords
        and len(expr.args) == 1 and column(expr.args[0]) == tested
    )
    return reader.lineno, {
        "按表头读取 CSV": True, "按输入顺序返回指定列": column(returned.elt) == result,
        "将筛选列转为整数": numeric,
        "筛选阈值与边界": op is _COMPARISONS[verb] and limit == int(number),
    }
