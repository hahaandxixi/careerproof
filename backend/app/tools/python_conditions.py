"""Check related Python behavior in one version. Never execute project source."""

from __future__ import annotations

import ast
import re
from dataclasses import replace

from app.tools.code_analyzer import CodeEvidence, ProjectFileSnapshot, _parsed_python
from app.tools.condition_evidence import anchor
from app.tools.python_numeric import (
    REVERSE_COMPARISON,
    affine,
    signed_number,
    temperature_formula,
    temperature_return,
)
from app.tools.python_sequence_conditions import check_sequence, sequence_task

_FUNCTION = (ast.FunctionDef, ast.AsyncFunctionDef)
_DOMAINS = (
    (r"报名|注册|参会|signup|enrol|registr", r"sign_?up|registr|register|enrol|entr(?:y|ies)|报名"),
    (r"预约|预订|预定|booking|reservation", r"book|reserv|预约|预订"),
    (r"订单|下单|order", r"order|checkout|订单"),
)
_WRITE = {"add", "append", "insert", "save", "create", "store", "register", "reserve", "book"}
_PERFORMANCE = re.compile(r"高并发|性能优化|优化性能|压测|吞吐|performance", re.I)


def _body(fn):
    """Don't count the body of another handler nested in an app factory."""
    stack = list(fn.body)
    while stack:
        n = stack.pop()
        if not isinstance(n, (*_FUNCTION, ast.ClassDef, ast.Lambda)):
            yield n
            stack.extend(ast.iter_child_nodes(n))


def _name(node):
    return getattr(node, "attr", getattr(node, "id", ""))


def _writes(call):
    name = _name(call.func).lower()
    if name in _WRITE:
        return True
    return (
        name in {"execute", "executemany"}
        and call.args
        and isinstance(call.args[0], ast.Constant)
        and bool(re.search(r"\b(?:insert|update|replace)\b", str(call.args[0].value), re.I))
    )


def _functions(file):
    if not file.path.lower().endswith(".py") or re.search(
        r"(?:^|[/\\])(?:tests?[/\\]|test_[^/\\]*\.py$|[^/\\]+_test\.py$)", file.path, re.I
    ):
        return
    tree = _parsed_python(file.content)
    if not tree:
        return
    imports = {}
    for n in ast.walk(tree):
        if isinstance(n, ast.Import) or (isinstance(n, ast.ImportFrom) and n.module == "fastapi"):
            imports.update({a.asname or a.name: a.name for a in n.names})
    for scope in ast.walk(tree):
        if not isinstance(scope, (ast.Module, ast.ClassDef, *_FUNCTION)):
            continue
        receivers = set()
        for n in scope.body:
            if isinstance(n, ast.Assign) and isinstance(n.value, ast.Call):
                func = n.value.func
                if isinstance(func, ast.Name):
                    valid = imports.get(func.id) in {"FastAPI", "APIRouter"}
                else:
                    valid = (
                        isinstance(func, ast.Attribute)
                        and func.attr in {"FastAPI", "APIRouter"}
                        and imports.get(_name(func.value)) == "fastapi"
                    )
                for target in n.targets:
                    if valid:
                        receivers.add(_name(target))
                    else:
                        receivers.discard(_name(target))
            if isinstance(n, _FUNCTION) and not n.name.startswith("test_"):
                yield n, receivers, id(scope)


def _route(fn, receivers):
    for d in fn.decorator_list:
        if (
            isinstance(d, ast.Call)
            and isinstance(d.func, ast.Attribute)
            and _name(d.func.value) in receivers
            and d.func.attr in {"get", "post", "put", "patch", "delete", "head", "options", "trace"}
            and d.args
            and isinstance(d.args[0], ast.Constant)
        ):
            yield d, d.func.attr, _name(d.func.value), str(d.args[0].value)


_ISOLATION = re.compile(
    r"隔离|分离|另存|分流|单独(?:保存|归档|收集|记录|存放|输出)|"
    r"(?:无效|非法|不合[规格]|异常|坏行|错误|失败|不通过|脏数据).{0,18}"
    r"(?:归档|收集|保存|写入|送到|转入|放入|单独|队列|文件|错误表)"
)
_TARGETS = {
    "table": (r"(?:错误|异常|拒收|坏行|无效|失败|隔离|单独|独立)(?:记录|数据)?表", "写入错误表"),
    "queue": (r"队列", "送入队列"),
    "file": (r"(?:单独|独立|另一|错误|异常|拒收|另存.{0,8})文件", "另存到文件"),
}


def _row_sink(stmt, bindings):
    if not isinstance(stmt, ast.Expr) or not isinstance(stmt.value, ast.Call):
        return None
    call = stmt.value
    func = call.func
    if not isinstance(func, ast.Attribute):
        return None
    receiver = func.value
    key = (
        bindings.get(receiver.id, receiver.id)
        if isinstance(receiver, ast.Name) else ast.dump(receiver)
    )
    if func.attr == "execute" and len(call.args) > 1 and isinstance(call.args[0], ast.Constant):
        sql = str(call.args[0].value)
        insert = re.match(r'(?i)\s*INSERT\s+INTO\s+["\x60]?([\w.]+)["\x60]?\s*(?:\(|VALUES\b)', sql)
        if insert and re.search(r"[:?%$]", sql):
            return "table", insert[1].lower()
    if func.attr in {"put", "put_nowait"}:
        return "queue", key
    if func.attr in {"writerow", "write"}:
        if isinstance(key, ast.Call) and _name(key.func) in {"writer", "DictWriter"} and key.args:
            dest = key.args[0]
            key = bindings.get(dest.id, dest.id) if isinstance(dest, ast.Name) else dest
        if isinstance(key, ast.Call) and _name(key.func) == "open":
            mode = key.args[1] if len(key.args) > 1 else next(
                (k.value for k in key.keywords if k.arg == "mode"), None
            )
            if key.args and re.search("[wax+]", str(getattr(mode, "value", ""))):
                return "file", ast.dump(key.args[0])
        return "stream", key
    if func.attr == "append":
        return "collection", key
    return None


def _archives_row(body, row, accepted, bindings):
    """Only credit a separate write of this record followed by a reachable continue."""
    saved = None
    for stmt in body:
        if isinstance(stmt, ast.Continue):
            return saved
        sink = _row_sink(stmt, bindings)
        if not sink or sink[1] in accepted:
            return None
        args = stmt.value.args
        index = 1 if sink[0] == "table" else 0
        if len(args) > index and isinstance(args[index], ast.Name) and args[index].id == row:
            saved = sink[0]
    return None


def _normal_outputs(loop, bindings):
    """Writes on the normal path must be separate from rejected records."""
    for stmt in loop.body:
        branches = [stmt]
        if isinstance(stmt, ast.Try):
            branches = stmt.body + stmt.orelse
        while isinstance(stmt, ast.If):
            branches = stmt.orelse
            stmt = branches[0] if len(branches) == 1 else None
        for item in branches:
            if sink := _row_sink(item, bindings):
                yield item, sink
            elif isinstance(item, ast.Expr) and isinstance(item.value, ast.Yield):
                yield item, ("yield", None)


def _row_checks(loop, bindings):
    row = loop.target.id
    aliases = {}
    written = False
    accepted = {sink[1] for _, sink in _normal_outputs(loop, bindings)}

    def archived(branch):
        return not written and _archives_row(branch.body, row, accepted, bindings)

    def uses_field(expr):
        return any(
            isinstance(n, ast.Name)
            and n.id in aliases
            or isinstance(n, ast.Subscript | ast.Attribute)
            and isinstance(n.value, ast.Name)
            and n.value.id == row
            for n in ast.walk(expr)
        )

    for stmt in loop.body:
        if isinstance(stmt, ast.Try) and any(uses_field(s) for s in stmt.body):
            if stmt.finalbody:
                yield stmt, stmt.lineno, False
                return
            for handler in stmt.handlers:
                yield handler, stmt.body[0].lineno, archived(handler)
            statements = stmt.body
        else:
            statements = [stmt]
        for part in statements:
            if isinstance(part, ast.Continue | ast.Break | ast.Return | ast.Raise):
                yield part, part.lineno, False
                return
            if _row_sink(part, bindings) and (
                uses_field(part)
                or any(isinstance(n, ast.Name) and n.id == row for n in ast.walk(part))
            ):
                written = True
            if isinstance(part, ast.Assign):
                related = uses_field(part.value)
                for target in part.targets:
                    if isinstance(target, ast.Name):
                        if related:
                            aliases[target.id] = part.lineno
                        else:
                            aliases.pop(target.id, None)
            while isinstance(part, ast.If):
                if uses_field(part.test):
                    start = min(
                        (
                            aliases[n.id]
                            for n in ast.walk(part.test)
                            if isinstance(n, ast.Name) and n.id in aliases
                        ),
                        default=part.lineno,
                    )
                    yield part, start, archived(part)
                part = part.orelse[0] if len(part.orelse) == 1 else None


def _data_locations(file, reader, checks):
    """Keep short guards as exact lines, packing adjacent lines within the citation budget."""
    lines = file.content.splitlines()
    points = {reader.lineno}
    for check, start, _ in checks:
        points.add(start)
        points.add(check.lineno)
        points.update(stmt.lineno for stmt in getattr(check, "body", ()))
    spans = []
    for line in sorted(points):
        if len(points) > 3 and spans:
            start = spans[-1][1]
            if line - start < 4 and len("\n".join(lines[start - 1 : line]).strip()) <= 240:
                spans[-1] = (file, start, line)
                continue
        spans.append((file, line, line))
    if len(spans) > 3:
        # Reserve both the failed check and its outcome when the evidence is spread out.
        failed = next((check for check, _, ok in checks if not ok), checks[-1][0])
        relevant = [s for s in spans if s[1] <= failed.end_lineno and s[2] >= failed.lineno]
        required = {spans[0][1], relevant[0][1], relevant[-1][1]}
        selected = sorted(spans, key=lambda s: s[1] not in required)[:3]
        return sorted(selected, key=lambda s: s[1])
    return spans


def _data_check(file, fn, nodes, title):
    """Require an actual record-processing loop, and a separate path for rejected rows."""
    readers = [
        n
        for n in nodes
        if isinstance(n, ast.Call)
        and _name(n.func) in {"DictReader", "reader", "read_csv", "read_json", "loads", "load"}
    ]
    if not readers:
        return None
    fields = {
        n.slice.value
        for n in nodes
        if isinstance(n, ast.Subscript)
        and isinstance(n.slice, ast.Constant)
        and isinstance(n.slice.value, str)
    }
    if re.search(r"订单|order", title, re.I) and not (
        re.search(r"order|订单", fn.name, re.I) or {"amount", "order_id", "订单号"} & fields
    ):
        return None
    bindings = {}
    reader, checks, outputs = readers[-1], [], []
    for stmt in sorted(nodes, key=lambda n: getattr(n, "lineno", 0)):
        if isinstance(stmt, ast.With):
            for item in stmt.items:
                if isinstance(item.optional_vars, ast.Name):
                    bindings[item.optional_vars.id] = item.context_expr
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name):
                    value = stmt.value
                    bindings[target.id] = (
                        bindings.get(value.id, value.id) if isinstance(value, ast.Name) else value
                    )
        if isinstance(stmt, ast.For) and isinstance(stmt.target, ast.Name):
            source = bindings.get(stmt.iter.id) if isinstance(stmt.iter, ast.Name) else stmt.iter
            if source in readers and (branches := list(_row_checks(stmt, bindings))):
                reader, checks = source, branches
                outputs = [
                    (item, sink[0]) for item, sink in _normal_outputs(stmt, bindings)
                    if any(
                        isinstance(n, ast.Name) and n.id == stmt.target.id for n in ast.walk(item)
                    )
                ]
                break
    facts = {"解析数据": True}
    if re.search("校验|验证|检查", title):
        facts["字段校验"] = any(isinstance(c, ast.If | ast.ExceptHandler) for c, _, _ in checks)
    if _ISOLATION.search(title):
        isolated = bool(checks) and all(ok for _, _, ok in checks)
        facts["隔离无效记录"] = isolated
        for dest, (pattern, label) in _TARGETS.items():
            if re.search(pattern, title):
                facts[label] = isolated and all(kind == dest for _, _, kind in checks)
        if re.search(r"继续|仍需处理|接着处理|其余|下一行|不中断", title):
            facts["继续处理后续记录"] = isolated and bool(outputs)
        if re.search(r"入库|存入数据库", title):
            facts["正常记录入库"] = any(kind == "table" for _, kind in outputs)
    return _result(_data_locations(file, reader, checks), "Python", facts)


def _result(locations, skill, facts):
    found = [name for name, ok in facts.items() if ok]
    missing = [name for name, ok in facts.items() if not ok]
    text = "代码中找到" + "、".join(found) + "。"
    if missing:
        text += "尚未确认" + "、".join(missing) + "。"
    kind = "fastapi_route" if skill == "FastAPI" else "python_code"
    strength = "medium" if missing else "high"
    return [
        anchor(file, skill, kind, line, end[0] if end else line, strength, text)
        for file, line, *end in locations
    ]


def _uses_input(fn, nodes, calls):
    """Track request fields through simple assignments, e.g. payload -> key -> add(key)."""
    names = {a.arg for a in fn.args.args + fn.args.kwonlyargs} - {"self", "cls"}

    def depends(node):
        return any(isinstance(n, ast.Name) and n.id in names for n in ast.walk(node))

    for n in sorted((n for n in nodes if isinstance(n, ast.Assign)), key=lambda n: n.lineno):
        if depends(n.value):
            names.update(t.id for t in n.targets if isinstance(t, ast.Name))
    return any(depends(c) for c in calls)


def _grouped_sum(fn, nodes, title):
    """Check a direct key-based accumulator from a single loop over the input."""
    inputs = {a.arg for a in fn.args.args}
    outputs = {_name(n.value) for n in nodes if isinstance(n, ast.Return)}
    dimensions = {
        "班级": {"class_name", "class_id", "grade_class", "班级"},
        "门店": {"store", "store_id", "shop_id", "门店"},
        "用户": {"user", "user_id", "uid", "用户"},
        "部门": {"department", "dept_id", "department_id", "部门"},
    }
    group = next((fields for dim, fields in dimensions.items() if dim in title), set())
    for loop in fn.body:
        if not (
            isinstance(loop, ast.For)
            and isinstance(loop.target, ast.Name)
            and isinstance(loop.iter, ast.Name)
            and loop.iter.id in inputs
        ):
            continue

        def field(node, row=loop.target.id):
            if isinstance(node, ast.Subscript) and _name(node.value) == row:
                return getattr(node.slice, "value", None)
            if isinstance(node, ast.Attribute) and _name(node.value) == row:
                return node.attr
            return None

        aliases = {}
        filtered = False
        for stmt in loop.body:
            if isinstance(stmt, ast.If) and isinstance(stmt.body[0], ast.Continue):
                expr = stmt.test
                if (
                    isinstance(expr, ast.UnaryOp)
                    and isinstance(expr.op, ast.Not)
                    and field(expr.operand) in ("paid", "is_paid", "已缴费")
                ):
                    filtered = True
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
                target = stmt.targets[0]
                if isinstance(target, ast.Name):
                    aliases[target.id] = field(stmt.value)
                    continue
                if not (isinstance(stmt.value, ast.BinOp) and isinstance(stmt.value.op, ast.Add)):
                    continue
                increment, prior = stmt.value.right, stmt.value.left
                if not (
                    isinstance(target, ast.Subscript)
                    and isinstance(prior, ast.Call)
                    and isinstance(prior.func, ast.Attribute)
                    and prior.func.attr == "get"
                    and _name(prior.func.value) == _name(target.value)
                    and prior.args
                    and ast.dump(prior.args[0]) == ast.dump(target.slice)
                ):
                    continue
            elif isinstance(stmt, ast.AugAssign) and isinstance(stmt.op, ast.Add):
                target, increment = stmt.target, stmt.value
            else:
                continue
            if not isinstance(target, ast.Subscript) or _name(target.value) not in outputs:
                continue
            key = field(target.slice) or aliases.get(_name(target.slice))
            amount = field(increment) or aliases.get(_name(increment))
            checks = {"分组字段": key in group, "累加金额": amount in ("amount", "fee", "金额")}
            if re.search("缴费|付款|已付|支付", title):
                checks["只计已付记录"] = filtered
            return checks
    return {}


def _sorted_projection(ret, title):
    call = ret.value
    if not isinstance(call, ast.Call) or _name(call.func) != "sorted" or not call.args:
        return call, False
    keywords = {k.arg: k.value for k in call.keywords}
    reverse = keywords.get("reverse", ast.Constant(False))
    descending = bool(re.search("降序|从多到少|从大到小", title))
    key = keywords.get("key")
    valid = isinstance(reverse, ast.Constant) and reverse.value is descending
    if "库存" in title:
        if not isinstance(key, ast.Lambda) or not key.args.args:
            return call.args[0], False
        item = key.args.args[0].arg
        expr = key.body
        valid &= (
            isinstance(expr, ast.Subscript | ast.Attribute)
            and _name(expr.value) == item
            and (
                expr.attr if isinstance(expr, ast.Attribute) else getattr(expr.slice, "value", None)
            )
            in ("stock", "inventory", "quantity")
        )
    return call.args[0], valid


def _filter_checks(fn, nodes, title):
    """For a list projection, require predicates on the same input record."""
    for ret in nodes:
        if not isinstance(ret, ast.Return):
            continue
        query, sorted_correctly = _sorted_projection(ret, title)
        if not isinstance(query, ast.ListComp) or len(query.generators) != 1:
            continue
        generator = query.generators[0]
        if not generator.ifs or not isinstance(generator.target, ast.Name):
            continue
        row = generator.target.id

        def field(node, row=row):
            if isinstance(node, ast.Attribute) and _name(node.value) == row:
                return node.attr
            if isinstance(node, ast.Subscript) and _name(node.value) == row:
                return getattr(node.slice, "value", "")
            if (
                isinstance(node, ast.Call)
                and isinstance(node.func, ast.Attribute)
                and node.func.attr == "get"
                and _name(node.func.value) == row
                and node.args
            ):
                return getattr(node.args[0], "value", "")
            return ""

        def terms(expr):
            if isinstance(expr, ast.BoolOp) and isinstance(expr.op, ast.And):
                for value in expr.values:
                    yield from terms(value)
            elif isinstance(expr, ast.Compare) and len(expr.ops) == 1:
                yield field(expr.left), expr.ops[0], getattr(expr.comparators[0], "value", None)

        tests = [term for expr in generator.ifs for term in terms(expr)]
        facts = {"输入筛选": bool(tests)}
        if re.search("已付|已支付|支付成功", title):
            facts["支付状态"] = any(
                key in ("payment_status", "status", "state")
                and isinstance(op, ast.Eq)
                and value in ("paid", "已支付", "已付款")
                for key, op, value in tests
            )
        if re.search("大于零|大于0|正数|> ?0", title):
            facts["正数金额"] = any(
                key in ("amount", "price", "total") and isinstance(op, ast.Gt) and value == 0
                for key, op, value in tests
            )
        if re.search("编号|ID", title, re.I):
            facts["返回标识"] = field(query.elt) in ("id", "order_id", "number", "order_no")
        if "库存" in title:
            threshold = re.search(r"(低于|小于|高于|大于|不超过|不少于)\s*(\d+)", title)
            ops = {
                "低于": ast.Lt,
                "小于": ast.Lt,
                "高于": ast.Gt,
                "大于": ast.Gt,
                "不超过": ast.LtE,
                "不少于": ast.GtE,
            }
            facts["库存阈值"] = bool(threshold) and any(
                key in ("stock", "inventory", "quantity")
                and isinstance(op, ops[threshold[1]])
                and value == int(threshold[2])
                for key, op, value in tests
            )
        if re.search("排序|升序|降序|从少到多|从多到少|从大到小|从小到大", title):
            facts["结果排序"] = sorted_correctly
        # Don't equate an arbitrary predicate with unspecified business semantics.
        if (
            len(facts) == 1
            or not isinstance(generator.iter, ast.Name)
            or not any(a.arg == generator.iter.id for a in fn.args.args)
        ):
            facts["具体过滤条件与输入来源"] = False
        return facts
    return {}


def _interval_checks(fn, nodes, same_room):
    """Compare both ends of the requested interval, tied to the same existing record."""
    args = {arg.arg for arg in fn.args.args + fn.args.kwonlyargs}
    ordered, conflict = False, False
    for stmt in nodes:
        if not isinstance(stmt, ast.If) or not any(isinstance(s, ast.Raise) for s in stmt.body):
            continue
        test = stmt.test
        if (
            isinstance(test, ast.Call)
            and _name(test.func) == "any"
            and test.args
            and isinstance(test.args[0], ast.GeneratorExp)
        ):
            test = test.args[0].elt
        terms = (
            test.values if isinstance(test, ast.BoolOp) and isinstance(test.op, ast.And) else [test]
        )
        pairs, rooms = set(), set()
        for cond in terms:
            if (
                isinstance(cond, ast.Compare)
                and len(cond.ops) == 1
                and isinstance(left := cond.left, ast.Attribute)
                and isinstance(right := cond.comparators[0], ast.Attribute)
                and isinstance(left.value, ast.Name)
                and isinstance(right.value, ast.Name)
            ):
                op = cond.ops[0]
                if isinstance(op, ast.Eq) and left.attr == right.attr in {"room", "room_id"}:
                    rooms.add(frozenset((left.value.id, right.value.id)))
                if not isinstance(op, ast.Lt | ast.LtE | ast.Gt | ast.GtE):
                    continue
                if isinstance(op, ast.Gt | ast.GtE):
                    left, right = right, left
                a, b = left.value.id, right.value.id
                if a == b and a in args and (left.attr, right.attr) == ("end", "start"):
                    ordered |= isinstance(op, ast.LtE | ast.GtE) and len(terms) == 1
                if a != b and (left.attr, right.attr) == ("start", "end"):
                    pairs.add((a, b))
        conflict |= any(
            a in args and (b, a) in pairs and (not same_room or frozenset((a, b)) in rooms)
            for a, b in pairs
        )
    return ordered, conflict


# Match whole path segments so /profiles cannot satisfy a file requirement.
_API_TOPICS = (
    ("报名|注册|参会", "registrations?|register|signup|enroll?|entries"),
    ("预约|预订", "bookings?|reservations?|reserve"),
    ("订单|下单", "orders?|checkout"),
    ("用户", "users?|members?"),
    ("商品|产品", "products?|items?|goods"),
    ("图书|书籍", "books?"),
    ("文章", "posts?|articles?"),
    ("任务", "tasks?|jobs?"),
    ("文件", "files?"),
    ("活动", "events?|activity|activities"),
    ("健康检查|探活", "healthz?|ping|ready"),
)
_API_METHOD = re.compile(
    r"(?<![a-z0-9_/])(get|post|put|delete|patch|head|options|trace)(?![a-z0-9_])", re.I
)
_API_RANGE = re.compile(r"(-?\d+)\s*(?:到|至|[-~～–—,，]|\.\.)\s*(-?\d+)")
_API_MIN = re.compile(r"(?:最小值?|最少|下限|不低于|不少于)\s*[为是:：]?\s*(\d+)")
_API_MAX = re.compile(r"(?:最大值?|最多|上限|不高于|不超过)\s*[为是:：]?\s*(\d+)")
_API_PATH = re.compile(r"(?<![a-zA-Z0-9_])/[a-zA-Z0-9_./{}:-]*")
_API_FIELD = re.compile(r"([A-Za-z_][A-Za-z0-9_]*)\s*字段")
_FACTOR = re.compile(
    r"(?:乘以?|[×*])\s*(\d{1,9})(?![\d.])|(?<![.\d])([一二两三四五六七八九十]|\d{1,9})\s*倍"
)
_API_GENERAL = re.compile(
    r"(?:FastAPI|RESTful|HTTP|API|使用|采用|编写|具备|掌握|熟悉|实践|经验|能力|有|用|"
    r"完成|实现|开发|设计|提供|接口|服务|路由|后端|相关|项目|材料|请求|处理|测试|和|与|及|的|"
    r"[，。,.、\s])+",
    re.I,
)


def _parameters(fn, kind, *, plain=False):
    """Index declarations by their public name while retaining the Python binding."""
    args = fn.args
    positional = args.posonlyargs + args.args
    defaults = [None] * (len(positional) - len(args.defaults)) + args.defaults
    for arg, value in zip(positional + args.kwonlyargs, defaults + args.kw_defaults, strict=True):
        annotation = arg.annotation
        if (
            isinstance(annotation, ast.Subscript)
            and _name(annotation.value) == "Annotated"
            and isinstance(annotation.slice, ast.Tuple)
            and len(annotation.slice.elts) == 2
        ):
            annotation, value = annotation.slice.elts
        if plain and value is None and _name(annotation) in {"int", "str", "float", "bool"}:
            yield arg.arg, (arg.arg, _name(annotation), {})
            continue
        if not isinstance(value, ast.Call) or _name(value.func) != kind:
            continue
        options = {k.arg: getattr(k.value, "value", None) for k in value.keywords}
        yield options.get("alias", arg.arg), (arg.arg, _name(annotation), options)


def _returned_filter(fn, result, limit):
    """Follow the returned slice back to a direct list comprehension."""
    assigned = {
        _name(s.targets[0]): s.value for s in fn.body
        if isinstance(s, ast.Assign) and s.lineno < result.lineno
    }
    result = assigned.get(_name(result), result)
    if isinstance(result, ast.Subscript) and isinstance(result.slice, ast.Slice):
        span = result.slice
        if limit and (_name(span.upper) != limit or span.lower or span.step):
            return set()
        result = assigned.get(_name(result.value), result.value)
    elif limit:
        return set()
    if not isinstance(result, ast.ListComp) or len(result.generators) != 1:
        return set()
    loop = result.generators[0]
    names = set()
    for condition in loop.ifs:
        terms = condition.values if isinstance(condition, ast.BoolOp) and isinstance(
            condition.op, ast.And
        ) else [condition]
        for term in terms:
            if not isinstance(term, ast.Compare) or len(term.ops) != 1:
                continue
            left, right = term.left, term.comparators[0]
            if not isinstance(left, ast.Subscript | ast.Attribute) or not isinstance(
                right, ast.Name
            ):
                continue
            if _name(left.value) != _name(loop.target):
                continue
            if right.id.startswith("min_") and not isinstance(term.ops[0], ast.Gt | ast.GtE):
                continue
            if right.id.startswith("max_") and not isinstance(term.ops[0], ast.Lt | ast.LtE):
                continue
            names.add(right.id)
    return names


def _range_guard(fn, variable, title):
    """Recognize a rejected outside range, tied to this input and its own exception."""
    for stmt in fn.body:
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant):
            continue
        if not isinstance(stmt, ast.If) or not isinstance(stmt.body[0], ast.Raise) or stmt.orelse:
            return {}
        exc = stmt.body[0].exc
        if not isinstance(exc, ast.Call) or _name(exc.func) != "HTTPException":
            return {}
        status = re.search(r"(?:越界|超出范围|非法).{0,8}?([45]\d\d)", title)
        if status and _status(exc) != int(status[1]):
            return {}
        test = stmt.test
        negated = isinstance(test, ast.UnaryOp) and isinstance(test.op, ast.Not)
        if negated:
            test = test.operand
        if negated and isinstance(test, ast.Compare) and len(test.ops) == 2:
            left, middle, right = test.left, *test.comparators
            terms = [(left, test.ops[0], middle), (middle, test.ops[1], right)]
        elif (
            isinstance(test, ast.BoolOp) and isinstance(test.op, ast.And if negated else ast.Or)
            and len(test.values) == 2
            and all(isinstance(t, ast.Compare) and len(t.ops) == 1 for t in test.values)
        ):
            terms = [(t.left, t.ops[0], t.comparators[0]) for t in test.values]
        else:
            return {}
        bounds = {}
        for a, op, b in terms:
            kind = type(op)
            if signed_number(a) is not None:
                a, b = b, a
                kind = REVERSE_COMPARISON.get(kind)
            value = signed_number(b)
            if not isinstance(a, ast.Name) or a.id != variable or type(value) is not int:
                return {}
            operators = (
                {ast.Lt: "lt", ast.LtE: "le", ast.Gt: "gt", ast.GtE: "ge"} if negated
                else {ast.Lt: "ge", ast.LtE: "gt", ast.Gt: "le", ast.GtE: "lt"}
            )
            bounds[operators.get(kind)] = value
        return bounds
    return {}


def _parameter_checks(fn, title, path_args, returns):
    identifier = r"[A-Za-z_][A-Za-z0-9_]*"
    if re.search("路径参数|路由参数", title):
        declarations = dict(_parameters(fn, "Path"))
        target = [n for n in path_args if n in title] or list(path_args)
        if len(target) != 1 or target[0] not in declarations:
            return {"路径参数校验": False}
        _, kind, options = declarations[target[0]]
        length = re.search(r"(?:恰好|正好|固定为|长度为)\s*(\d+|[一二三四五六七八九十])", title)
        if not length:
            return {"路径参数校验": True, "具体约束": False}
        size = int(length[1]) if length[1].isdigit() else "零一二三四五六七八九十".index(length[1])
        return {
            "字符串路径参数": kind == "str",
            f"最少 {size} 个字符": options.get("min_length") == size,
            f"最多 {size} 个字符": options.get("max_length") == size,
        }

    limit = re.search(rf"前\s*({identifier})\s*条", title)
    field = _API_FIELD.search(title)
    declarations = {
        name: spec for name, spec in _parameters(fn, "Query", plain=bool(field))
        if spec[0] not in path_args
    }
    plain = _API_METHOD.sub("", _API_PATH.sub("", _API_FIELD.sub("", title)))
    names = {
        n for n in re.findall(identifier, plain)
        if n.lower() not in {"fastapi", "http", "api", "query", "int"}
    }
    if not names and len(declarations) == 1:
        names = set(declarations)
    if not names or not names.intersection(declarations):
        return {"查询参数": False}
    checks = {}
    for name in sorted(names):
        checks[f"查询参数 {name}"] = name in declarations
        if name not in declarations:
            continue
        local, kind, options = declarations[name]
        integer = kind == "int"
        prefix = f"{name} " if len(names) > 1 else ""
        if "整数" in title:
            checks[prefix + "整数类型"] = integer
        minimum, maximum = _API_MIN.search(title), _API_MAX.search(title)
        low = int(minimum[1]) if minimum else None
        high = int(maximum[1]) if maximum else None
        if bounds := _API_RANGE.search(title):
            low, high = map(int, bounds.groups())
            if field and not (options.keys() & {"ge", "gt", "le", "lt"}):
                options = _range_guard(fn, local, title)
        elif not (minimum or maximum) and re.search("拒绝|报错|不允许", title):
            if reject := re.search(rf"{name}\s*(小于|低于|大于|高于)\s*(\d+)", title):
                if reject[1] in {"小于", "低于"}:
                    low = int(reject[2])
                else:
                    high = int(reject[2])
            else:
                checks[prefix + "拒绝条件"] = False
        elif not (minimum or maximum) and re.search(
            "限制|允许|范围|上限|下限|大于|小于|最大|最小|最多|最少|取值|不超过", title
        ):
            checks[prefix + "参数范围"] = False
        for label, value, inclusive, exclusive, delta in (
            ("下限", low, "ge", "gt", -1), ("上限", high, "le", "lt", 1)
        ):
            if value is None:
                continue
            if exclusive in options:
                ok = integer and inclusive not in options and options[exclusive] == value + delta
            else:
                ok = options.get(inclusive) == value
            checks[f"{prefix}{label} {value}"] = ok
        if re.search("筛选|过滤", title):
            sliced = declarations.get(limit[1], (None,))[0] if limit else None
            used = _returned_filter(fn, returns[0], sliced) if returns else set()
            checks[prefix + "筛选后截取" if limit else prefix + "参与筛选"] = (
                bool(used) if local == sliced else local in used
            )
    return checks


def _status(call, default=None):
    value = next((k.value for k in call.keywords if k.arg == "status_code"), None)
    if value is None and _name(call.func) == "HTTPException" and call.args:
        value = call.args[0]
    if _name(call.func).endswith("Response") and len(call.args) >= 2:
        if value is not None:
            return None
        value = call.args[1]
    if value is None:
        return default
    if isinstance(value, ast.Constant) and isinstance(value.value, int):
        return value.value
    if (
        isinstance(value, ast.Attribute)
        and _name(value.value) == "status"
        and (code := re.fullmatch(r"HTTP_(\d{3})_[A-Z_]+", value.attr))
    ):
        return int(code[1])
    return None


def _missing_lookup(fn, test, returns, *, deleting=False):
    """The rejection must test the same record returned on success."""
    if not isinstance(test, ast.Compare) or len(test.ops) != 1:
        return False
    key, other = test.left, test.comparators[0]
    if isinstance(test.ops[0], ast.NotIn) and _uses_input(fn, fn.body, [key]):
        if deleting:
            removed = False
            for stmt in fn.body:
                if isinstance(stmt, ast.Return | ast.Raise):
                    break
                if stmt.lineno <= test.lineno:
                    continue
                if not isinstance(stmt, ast.Expr) or removed:
                    return False
                call = stmt.value
                if (
                    isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
                    and call.func.attr in {"remove", "discard", "pop"} and call.args
                    and ast.dump(call.func.value) == ast.dump(other)
                    and ast.dump(call.args[0]) == ast.dump(key)
                ):
                    removed = True
            return removed
        return any(
            isinstance(r, ast.Subscript)
            and ast.dump(r.value) == ast.dump(other)
            and ast.dump(r.slice) == ast.dump(key)
            for response in returns
            for r in (response.values if isinstance(response, ast.Dict) else [response])
        )
    if not (
        isinstance(test.ops[0], ast.Is)
        and isinstance(other, ast.Constant)
        and other.value is None
        and any(ast.dump(r) == ast.dump(key) for r in returns)
    ):
        return False
    return any(
        isinstance(stmt, ast.Assign)
        and stmt.lineno < test.lineno
        and _name(stmt.targets[0]) == _name(key)
        and isinstance(stmt.value, ast.Call)
        and _name(stmt.value.func) == "get"
        and _uses_input(fn, fn.body, stmt.value.args)
        for stmt in fn.body
    )


def _response_checks(fn, decorator, title, codes, returns):
    # A returned Response supplies its own status, overriding the route default.
    success = set()
    empty = True
    for result in returns:
        if isinstance(result, ast.Call) and _name(result.func).endswith("Response"):
            success.add(_status(result, 200))
            empty &= (
                _name(result.func) == "Response"
                and not result.args
                and not any(k.arg == "content" for k in result.keywords)
            )
        else:
            success.add(_status(decorator, 200))
            empty &= (
                isinstance(result, ast.Constant)
                and result.value is None
                and _status(decorator) == 204
            )
    errors = set()
    missing = re.search(r"不存在|找不到|未找到|查无|未查到|没有找到", title)
    detail = re.search(r"""detail\s*(?:为|是|[:：=])?\s*["'“‘]([^"'”’]+)""", title, re.I)
    detail_codes = set()
    for stmt in fn.body:
        if isinstance(stmt, ast.Return | ast.Raise):
            break
        if not isinstance(stmt, ast.If) or not isinstance(stmt.body[0], ast.Raise):
            continue
        exc = stmt.body[0].exc
        if not isinstance(exc, ast.Call) or _name(exc.func) != "HTTPException":
            continue
        if missing and not _missing_lookup(fn, stmt.test, returns, deleting="删除" in title):
            continue
        errors.add(_status(exc))
        if detail:
            message = next((k.value for k in exc.keywords if k.arg == "detail"), None)
            if len(exc.args) > 1:
                message = exc.args[1]
            if isinstance(message, ast.Constant) and message.value == detail[1]:
                detail_codes.add(_status(exc))
    checks = {
        f"HTTP {code}": (success == {code} if code < 400 else code in errors)
        for code in sorted(codes)
    }
    if not codes and "状态码" in title:
        checks["明确响应状态码"] = _status(decorator) is not None
    if missing and not any(c >= 400 for c in codes):
        checks["不存在时的错误返回"] = bool(errors)
    if re.search(r"detail", title, re.I):
        checks["错误详情"] = bool(detail_codes & (codes or errors))
    if re.search("空响应|无响应体|不返回内容|无内容", title):
        checks["空响应体"] = empty
    return checks


_PLAIN_TEXT = re.compile(
    r"""(?:纯文本|text/plain)(?:响应体?|内容|正文)?\s*(?:为|是|[:：=])?\s*"""
    r"""(?:["'“‘]([^"'”’]+)["'”’]|([A-Za-z0-9_-]+)(?![/\w-]))""",
    re.I,
)


def _text_body(fn, response, direct):
    """Read the actual body, not a status, header, nested function or discarded literal."""
    if direct:
        if _name(response.func) not in {"PlainTextResponse", "Response"}:
            return None
        contents = response.args[:1] + [k.value for k in response.keywords if k.arg == "content"]
        if len(contents) != 1 or any(k.arg is None for k in response.keywords):
            return None
        response = contents[0]
    literals = {}
    for stmt in fn.body:
        if isinstance(stmt, ast.Return):
            break
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name):
                    literals[target.id] = stmt.value
        elif not isinstance(stmt, ast.Expr) or not isinstance(stmt.value, ast.Constant):
            return None
    if isinstance(response, ast.Name):
        response = literals.get(response.id)
    return response.value if isinstance(response, ast.Constant) else None


def _response_metadata(fn, decorator, title, returns):
    result = returns[0] if returns else None
    direct = isinstance(result, ast.Call) and _name(result.func).endswith("Response")
    checks = {}
    mime = re.search(r"(?:text|application|image|audio|video)/[a-z0-9.+-]+", title, re.I)
    if mime or "纯文本" in title:
        cls = _name(result.func) if direct else next(
            (_name(k.value) for k in decorator.keywords if k.arg == "response_class"), ""
        )
        media = {
            "PlainTextResponse": "text/plain", "HTMLResponse": "text/html",
            "JSONResponse": "application/json",
        }.get(cls)
        if direct:
            if len(result.args) >= 4:
                media = getattr(result.args[3], "value", None)
            for k in result.keywords:
                if k.arg == "media_type":
                    media = getattr(k.value, "value", None)
                if k.arg == "headers" and isinstance(k.value, ast.Dict):
                    for key, value in zip(k.value.keys, k.value.values, strict=True):
                        if str(getattr(key, "value", "")).lower() == "content-type":
                            media = str(getattr(value, "value", "")).split(";")[0].strip().lower()
        expected = mime[0].lower() if mime else "text/plain"
        checks[f"媒体类型 {expected}"] = media == expected
        if expected == "text/plain" and (match := _PLAIN_TEXT.search(title)):
            wanted = match[1] or match[2]
            checks["纯文本正文"] = _text_body(fn, result, direct) == wanted
    if "响应头" in title:
        header = re.search(r"([A-Za-z][\w-]*)\s*[:：]\s*([^\s。；，]+)", title, re.ASCII)
        values = {}
        if direct:
            for k in result.keywords:
                if k.arg == "headers" and isinstance(k.value, ast.Dict):
                    for key, value in zip(k.value.keys, k.value.values, strict=True):
                        if isinstance(key, ast.Constant):
                            values[str(key.value).lower()] = getattr(value, "value", None)
        else:
            params = {a.arg for a in fn.args.args if _name(a.annotation) == "Response"}
            for stmt in fn.body:
                if isinstance(stmt, ast.Return | ast.Raise):
                    break
                if not isinstance(stmt, ast.Assign):
                    continue
                t = stmt.targets[0]
                if (
                    isinstance(t, ast.Subscript) and _name(t.value) == "headers"
                    and isinstance(t.value, ast.Attribute) and _name(t.value.value) in params
                    and isinstance(t.slice, ast.Constant)
                ):
                    values[str(t.slice.value).lower()] = getattr(stmt.value, "value", None)
        checks["响应头"] = bool(header) and values.get(header[1].lower()) == header[2]
    return checks


def _output_checks(fn, returns, title, path_args):
    """A response key must contain the requested value, in the route that returned it."""
    match = _API_FIELD.search(title)
    if not match or not re.search("返回|输出|响应", title):
        return {}
    field = match[1]
    label = "返回字段 " + field
    if len(returns) != 1 or not isinstance(returns[0], ast.Dict):
        return {label: False}
    response = returns[0]
    if not all(isinstance(k, ast.Constant) for k in response.keys):
        return {label: False}
    values = [
        v for k, v in zip(response.keys, response.values, strict=True)
        if k.value == field
    ]
    if len(values) != 1:
        return {label: False}
    value = values[0]
    checks = {label: True}
    if factor := _FACTOR.search(title):
        raw = factor[1] or factor[2]
        n = int(raw) if raw.isdigit() else "零一二三四五六七八九十".index(raw.replace("两", "二"))
        names = [
            local for name, (local, _, _) in _parameters(fn, "Query", plain=True)
            if name in title and local not in path_args
        ]
        straight = all(
            isinstance(s, ast.Return) or (
                isinstance(s, ast.If) and not s.orelse and isinstance(s.body[0], ast.Raise)
            )
            for s in fn.body
        )
        checks["按输入计算字段值"] = (
            len(names) == 1 and straight and sum(1 for _ in ast.walk(value)) <= 128
            and affine(value, {names[0]: (1, 0)}) == (n, 0)
        )
    elif "删除" in title and path_args:
        checks["返回删除对象的标识"] = isinstance(value, ast.Name) and value.id in path_args
    elif re.search("查询(?!参数)|获取|读取", title):
        checks["返回查询结果"] = _uses_input(fn, fn.body, [value])
    elif "值为" in title or "查询参数" in title:
        checks["返回值计算方式"] = False
    return checks


def _line_spans(file, first, last):
    """Keep guards and returned expressions visible within the excerpt size limit."""
    lines = file.content.splitlines()
    spans = []
    while first <= last:
        end = first
        while end < last and end - first < 3:
            if len("\n".join(lines[first - 1:end + 1]).strip()) > 240:
                break
            end += 1
        spans.append((file, first, end))
        first = end + 1
    return spans if len(spans) <= 3 else [spans[0], spans[1], spans[-1]]


def _health_response_explained(fn, returns):
    """Require the same handler to explain its actual positive health flag."""
    doc = ast.get_docstring(fn)
    if not doc or len(fn.body) != 2 or not isinstance(fn.body[-1], ast.Return):
        return False
    if len(returns) != 1 or not isinstance(returns[0], ast.Dict):
        return False
    body = returns[0]
    if len(body.keys) != 1 or not isinstance(body.keys[0], ast.Constant):
        return False
    key, value = body.keys[0].value, body.values[0]
    if key not in ("ok", "healthy", "ready") or not isinstance(value, ast.Constant):
        return False
    if value.value is not True:
        return False
    # Limit the supported format to an explicit statement, with no negation,
    # conditional behaviour or unrelated text elsewhere in the docstring.
    return bool(re.fullmatch(
        rf"""(?:返回|响应(?:体)?(?:为)?)?\s*\{{?\s*["']?{key}["']?\s*(?:[:：=]|为)\s*true\s*\}}?"""
        r"\s*[，,]?\s*(?:表示|说明|代表)服务(?:可用|正常|健康|已就绪)[。.]?",
        doc.strip(), re.I,
    ))


def _api_checks(fn, decorator, path, method, title, methods, paths, subject):
    if (methods and method not in methods) or (paths and path.rstrip("/") not in paths):
        return None
    if not paths and subject and not re.search(
        rf"(?:^|[/_-])(?:{subject})(?=$|[/_-])", path + "/" + fn.name, re.I
    ):
        return None
    # Examine reachable outer statements only. A mutation in a nested handler
    # or after an unconditional return does not establish this endpoint's work.
    nodes = []
    for stmt in fn.body:
        if isinstance(stmt, ast.Raise):
            return None
        if isinstance(stmt, ast.Assign | ast.Expr | ast.Return | ast.Delete):
            nodes.extend(ast.walk(stmt))
        if isinstance(stmt, ast.Return):
            break
    writes = [n for n in nodes if isinstance(n, ast.Call) and _writes(n)]
    returns = [n.value for n in nodes if isinstance(n, ast.Return) and n.value]
    if not (writes or returns or ("删除" in title and _status(decorator) == 204)):
        return None
    checks = {f"{method.upper()} {path}": True}
    by_id = re.search(r"按(?:照)?(?:编号|ID)|单个", title, re.I)
    path_args = set(re.findall(r"{(\w+)", path))

    def keyed(expressions):
        if not by_id or not path_args:
            return _uses_input(fn, nodes, expressions)
        return any(
            isinstance(n, ast.Name) and n.id in path_args
            for expr in expressions
            for n in ast.walk(expr)
        )

    if len(methods) > 1 or len(paths) > 1:
        checks["全部路由的协作关系"] = False
    query = re.search("查询参数|路径参数|路由参数|筛选|过滤", title)
    if query:
        checks.update(_parameter_checks(fn, title, path_args, returns))
    if re.search("查询(?!参数)|查找|读取|获取", title):
        if method != "get" and not methods:
            return None
        checks["按输入查询"] = _uses_input(fn, nodes, returns)
        if by_id:
            checks["按编号读取"] = keyed(
                [
                    n
                    for n in nodes
                    if isinstance(n, ast.Subscript)
                    or isinstance(n, ast.Call) and _name(n.func) in {"get", "find", "lookup"}
                ]
            )
    if "删除" in title:
        if method != "delete" and not methods:
            return None
        keys = [
            n.args[0]
            for n in nodes
            if isinstance(n, ast.Call)
            and _name(n.func) in {"pop", "delete", "remove", "discard"} and n.args
        ]
        keys.extend(
            n.slice for n in nodes if isinstance(n, ast.Subscript) and isinstance(n.ctx, ast.Del)
        )
        checks["按输入删除"] = keyed(keys)
        if not returns and checks["按输入删除"]:
            returns = [ast.Constant(None)]
    if re.search("保存|写入|创建|新增|修改|更新", title):
        update = re.search("修改|更新", title)
        if not methods and method not in ({"put", "patch"} if update else {"post", "put"}):
            return None
        assignments = [
            t
            for n in nodes
            if isinstance(n, ast.Assign) and _uses_input(fn, nodes, [n.value])
            for t in n.targets
            if isinstance(t, ast.Subscript | ast.Attribute)
        ]
        checks["保存请求数据"] = bool(assignments) or _uses_input(fn, nodes, writes)
        if update and by_id:
            checks["按编号更新"] = keyed(assignments + writes)
        if update and "名称" in title:
            checks["修改名称"] = any(
                (
                    _name(t) == "name"
                    or isinstance(t, ast.Subscript) and getattr(t.slice, "value", "") == "name"
                )
                and (not by_id or keyed([t]))
                for t in assignments
            )
        if re.search(r"返回.{0,6}(?:编号|ID)", title, re.I):
            keys = {
                ast.dump(t.slice)
                for t in assignments
                if isinstance(t, ast.Subscript) and not isinstance(t.slice, ast.Constant)
            }
            checks["返回新增编号"] = any(
                isinstance(k, ast.Constant)
                and re.search(r"(?:^|_)id$|编号", str(k.value), re.I)
                and ast.dump(v) in keys
                for r in returns
                if isinstance(r, ast.Dict)
                for k, v in zip(r.keys, r.values, strict=True)
            )
    # Numeric query limits are not HTTP codes. Require a response marker in mixed requests.
    prefix = r"(?:HTTP|状态码?|响应|返回|报错)\s*[为是:：]?\s*" if query else r"(?<![\d/])"
    codes = {int(c) for c in re.findall(prefix + r"([2-5]\d\d)(?!\d)", title, re.I)}
    checks.update(_response_checks(fn, decorator, title, codes, returns))
    checks.update(_response_metadata(fn, decorator, title, returns))
    checks.update(_output_checks(fn, returns, title, path_args))
    if re.search(r"健康检查|探活", title) and "说明响应" in title:
        checks["响应含义说明"] = _health_response_explained(fn, returns)
        base = _API_PATH.sub("", _API_METHOD.sub("", title))
        rest = re.sub(r"健康检查|探活|(?:并)?说明响应", "", base)
        if rest.strip() and not _API_GENERAL.fullmatch(rest):
            checks["其他业务条件"] = False
    if len(checks) == 1:
        rest = _API_METHOD.sub("", _API_PATH.sub("", title))
        for topic, _ in _API_TOPICS:
            rest = re.sub(topic, "", rest)
        if rest.strip() and not _API_GENERAL.fullmatch(rest):
            checks["具体业务处理"] = False
    if not (methods or paths or subject or any(list(checks.values())[1:])):
        return None
    return checks


def assess_python(
    skill: str, title: str, files: list[ProjectFileSnapshot], detected: list[CodeEvidence]
) -> list[CodeEvidence] | None:
    if skill not in {"Python", "FastAPI"}:
        return None
    api = skill == "FastAPI"
    filter_task = (
        not api
        and re.search("筛选|筛出|过滤", title)
        and (re.search("库存|订单|已付|已支付", title))
    )
    resource = next((tokens for query, tokens in _DOMAINS if re.search(query, title, re.I)), None)
    if api:
        # This detector checks route handlers, never the behavior of their tests.
        unverified = {"接口测试": False} if "测试" in title else {}
        methods = {m.lower() for m in _API_METHOD.findall(title)}
        paths = {p.rstrip("/") for p in _API_PATH.findall(title)}
        subject = next((s for q, s in _API_TOPICS if re.search(q, title)), resource)
        specific_api = (
            methods
            or paths
            or re.search(r"(?<!\d)[2-5]\d\d(?!\d)|查询|查找|读取|获取|修改|删除|更新", title)
            or (not resource and not _API_GENERAL.fullmatch(title))
        )
    data = (
        not api
        and (re.search(r"解析|导入|清洗|读取", title) or _ISOLATION.search(title))
        and re.search(r"订单|记录|数据|CSV|字段|坏行|无效行|错误行", title, re.I)
    )
    grouped_sum = not api and re.search("汇总|合计|求和", title) and "金额" in title
    conversion = not api and temperature_formula(title)
    sequence = not api and sequence_task(title)
    if not api and not (data or resource or filter_task or grouped_sum or conversion or sequence):
        return None
    if _PERFORMANCE.search(title):
        return [
            replace(e, strength="medium", explanation="存在性能相关线索，尚需负载与延迟实测。")
            for e in detected
            if re.search(r"\bcache|lru_cache|bulk_|batch_", e.snippet)
        ]
    options, generic = [], []
    companions = {}
    actions = []
    for file in files:
        for fn, receivers, scope in _functions(file):
            if sequence:
                if proof := check_sequence(fn, sequence, title):
                    first, last, facts = proof
                    options.append(_result(_line_spans(file, first, last), skill, facts))
                continue
            if conversion:
                if proof := temperature_return(fn, conversion):
                    returned, facts = proof
                    if re.search("四舍五入|保留|取整|校验|批量|异常", title):
                        facts["换算以外的处理要求"] = False
                    locations = [(file, returned.lineno, returned.end_lineno)]
                    options.append(_result(locations, skill, facts))
                continue
            nodes = list(_body(fn))
            if grouped_sum:
                if facts := _grouped_sum(fn, nodes, title):
                    options.append(_result([(file, fn.lineno)], skill, facts))
                continue
            if data:
                if evidence := _data_check(file, fn, nodes, title):
                    options.append(evidence)
                continue
            calls = [n for n in nodes if isinstance(n, ast.Call)]
            writes = [c for c in calls if _writes(c)]
            returns = [n.value for n in nodes if isinstance(n, ast.Return) and n.value]
            rejects = any(isinstance(n, ast.Raise) for n in nodes)
            validates = rejects and any(isinstance(n, ast.If) for n in nodes)
            if not api:
                if filter_task:
                    if facts := _filter_checks(fn, nodes, title):
                        options.append(_result([(file, fn.lineno)], skill, facts))
                    continue
                if not writes or not fn.args.args:
                    continue
                if re.search("cancel|取消", fn.name, re.I):
                    companions[scope] = (file, fn.lineno)
                elif re.search(resource, fn.name, re.I):
                    checks = {"业务写入": True, "关联输入": _uses_input(fn, nodes, writes)}
                    if re.search(r"校验|验证|边界|异常|无效", title):
                        checks["输入检查"] = validates
                    actions.append((scope, (file, fn.lineno), checks))
                continue
            for d, method, receiver, path in _route(fn, receivers):
                if specific_api:
                    facts = _api_checks(fn, d, path, method, title, methods, paths, subject)
                    if facts:
                        facts.update(unverified)
                        locations = [(file, d.lineno)]
                        if _API_FIELD.search(title) or "响应含义说明" in facts:
                            locations = _line_spans(file, d.lineno, fn.end_lineno)
                        elif "纯文本正文" in facts:
                            reply = next((s for s in fn.body if isinstance(s, ast.Return)), None)
                            if reply:
                                locations.append((file, reply.lineno))
                        options.append(_result(locations, skill, facts))
                    continue
                if not resource:
                    if (writes or returns) and len(generic) < 6:
                        generic.append((file, d.lineno))
                    # Context retrieval includes every decorator on the same handler.
                    break
                key = file.path, scope, receiver
                target = path + " " + fn.name
                dynamic = ast.Call | ast.Name | ast.Attribute | ast.Await | ast.ListComp
                if (
                    method == "get"
                    and re.search(r"event|activit|活动", target, re.I)
                    and any(isinstance(v, dynamic) for v in returns)
                ):
                    companions[key] = (file, d.lineno)
                if (
                    method not in {"post", "put"}
                    or not writes
                    or not re.search(resource, target, re.I)
                ):
                    continue
                if re.search("cancel|取消", target, re.I):
                    continue
                checks = {
                    "业务接口": True,
                    "关联输入": _uses_input(fn, nodes, writes),
                    **unverified,
                }
                if re.search("校验|验证", title):
                    checks["请求校验"] = validates
                if re.search("重叠|时间冲突|时段冲突|时间段冲突", title):
                    ordered, conflict = _interval_checks(fn, nodes, "同一会议室" in title)
                    if re.search("晚于|早于|先后", title):
                        checks["起止顺序"] = ordered
                    checks["拒绝重叠时段"] = conflict
                if "状态码" in title:
                    checks["状态码"] = any(k.arg == "status_code" for k in d.keywords)
                if re.search("异常|错误", title):
                    checks["错误返回"] = rejects and any(
                        _name(c.func) == "HTTPException" for c in calls
                    )
                actions.append((key, (file, d.lineno), checks))
    for key, location, facts in actions:
        locations = [location]
        if (api and re.search("列表|活动和|活动与|list", title, re.I)) or (
            not api and "取消" in title
        ):
            facts["活动列表" if api else "取消处理"] = key in companions
            if key in companions:
                locations.append(companions[key])
        options.append(_result(locations, skill, facts))
    if api and not resource and not specific_api:
        if generic:
            return _result(generic, skill, {"FastAPI 路由": True, **unverified}) + [
                e for e in detected if e.evidence_type != "fastapi_route"
            ]
        # Preserve incomplete route clues alongside their own app constructor.
        setup = {e.file_path for e in detected if e.evidence_type == "fastapi_app"}
        return [
            replace(e, strength="low", explanation="仅有配置或路由线索，未确认接口实现。")
            for e in detected
            if e.evidence_type == "fastapi_dependency" or e.file_path in setup
        ]
    return max(options, key=lambda group: group[0].strength == "high", default=[])
