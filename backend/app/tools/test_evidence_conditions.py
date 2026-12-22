"""Static checks for pytest assertions. Never execute a submitted test."""

import ast
import re
from collections import defaultdict

from app.tools.code_analyzer import (
    CodeEvidence,
    ProjectFileSnapshot,
    _has_python_behavior,
    _parsed_python,
    _python_function_nodes,
)
from app.tools.condition_evidence import anchor
from app.tools.pytest_requests import (
    capacity_response,
    comparison_pairs,
    request_helpers,
    resolve_request,
)

_DOMAINS = {
    "报名": r"sign[-_]?ups?|registrations?|register|enrol(?:l(?:ment)?)?s?|entries|报名",
    "预约": r"bookings?|reservations?|reserve|预约",
    "订单": r"orders?|checkout|订单",
    "支付": r"payments?|pay|支付",
    "登录": r"log[-_]?in|sessions?|登录",
}
_METHODS = {"post", "get", "put", "delete", "patch"}
_CASE_RESULT = re.compile(
    r"^\s*(\S+\.py)::(?:\w+::)?(test_\w+)(?:\[.*?\])?\s+(PASSED|FAILED|ERROR)\b"
)


def _route(call):
    if not (
        isinstance(call, ast.Call)
        and isinstance(call.func, ast.Attribute)
        and call.func.attr in _METHODS
        and call.args
    ):
        return None
    path = call.args[0]
    if isinstance(path, ast.Constant) and isinstance(path.value, str):
        return call.func.attr, path.value.split("?")[0].rstrip("/")
    return None


def _response(call, assigned, helpers):
    if isinstance(call, ast.Name):
        call = assigned.get(call.id)
    if isinstance(call, ast.Await):
        call = call.value
    if isinstance(call, ast.Call) and isinstance(call.func, ast.Name) and call.func.id in assigned:
        return None
    call, helper = resolve_request(call, helpers)
    if route := _route(call):
        receiver = call.func.value
        if isinstance(receiver, ast.Name):
            if receiver.id in assigned:
                if not _client_factory(assigned[receiver.id]):
                    return None
            elif not re.search(r"client$|^(?:requests|httpx)$", receiver.id, re.I):
                return None
        elif not _client_factory(receiver):
            return None
        return route, call, helper
    return None


def _http_checks(expr, assigned, helpers):
    """Bind each expected status or error detail to its own response."""
    for observed, expected in comparison_pairs(expr):
        if (
            isinstance(observed, ast.Attribute) and observed.attr == "status_code"
            and type(expected) is int
        ):
            call = observed.value
        else:
            call = capacity_response(observed, expected)
            expected = None
        if call and (result := _response(call, assigned, helpers)):
            yield *result, expected


def _assertion(expr, assigned):
    return next((
        (route, call, status)
        for route, call, _, status in _http_checks(expr, assigned, {})
        if status is not None
    ), None)


def _client_factory(call):
    if not isinstance(call, ast.Call):
        return False
    name = call.func
    return (name.id if isinstance(name, ast.Name) else getattr(name, "attr", "")) in {
        "Client",
        "AsyncClient",
        "TestClient",
    }


def _statements(body, assigned):
    # Traverse only straight-line client scopes, never nested defs or speculative branches.
    for stmt in body:
        if isinstance(stmt, ast.With | ast.AsyncWith):
            for item in stmt.items:
                if _client_factory(item.context_expr) and isinstance(item.optional_vars, ast.Name):
                    assigned[item.optional_vars.id] = item.context_expr
                    yield from _statements(stmt.body, assigned)
                    break
        else:
            yield stmt


def _asserted(stmt):
    if isinstance(stmt, ast.Assert):
        return stmt.test
    if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call):
        call = stmt.value
        if (
            isinstance(call.func, ast.Attribute)
            and call.func.attr == "assertTrue"
            and isinstance(call.func.value, ast.Name)
            and call.func.value.id == "self"
            and call.args
        ):
            return call.args[0]
    return None


def _checks(function, helpers=None, references=None):
    # Pair a repeated operation with its own earlier success, never another test's.
    assigned, successful = {}, {}
    parameters = {p.arg for p in function.args.args + function.args.kwonlyargs}
    helpers = {k: v for k, v in (helpers or {}).items() if k not in parameters}
    attempted = defaultdict(dict)
    for stmt in _statements(function.body, assigned):
        if isinstance(stmt, ast.Return | ast.Raise):
            break
        if isinstance(stmt, ast.Assign):
            for target in stmt.targets:
                if isinstance(target, ast.Name):
                    assigned[target.id] = stmt.value
                elif isinstance(target, ast.Subscript | ast.Attribute):
                    successful.clear()  # Payload mutation, cannot assume the same input.
            continue
        if isinstance(stmt, ast.Expr) and (made := _response(stmt.value, assigned, helpers)):
            route, call, _ = made
            attempted[route, ast.dump(call.func.value)][ast.dump(call)] = call.lineno
        for route, call, helper, status in _http_checks(_asserted(stmt), assigned, helpers):
            client = call.func.value
            previous = attempted[route, ast.dump(client)]
            if status is None:
                # A literal "full" alone is not a capacity test. Require a distinct
                # earlier submission to this operation within this same test.
                if route[0] not in {"post", "put"} or not any(
                    key != ast.dump(call) and line < call.lineno for key, line in previous.items()
                ):
                    continue
                facts = {"满员"}
            else:
                facts = {str(status)}
                payload = (*call.args[1:], *call.keywords)
                inputs = tuple(
                    assigned.get(n.id) for arg in payload for n in ast.walk(arg)
                    if isinstance(n, ast.Name)
                )
                key = route, tuple(map(ast.dump, payload)), inputs
                setup = assigned.get(client.id) if isinstance(client, ast.Name) else None
                if 200 <= status < 300:
                    successful[key] = (call, setup)
                    previous[ast.dump(call)] = call.lineno
                    facts.add("正常")
                if 400 <= status < 600:
                    facts.add("异常")
                if status in (400, 422) and key not in successful:
                    facts.add("无效输入")
                if status in (400, 409) and key in successful:
                    earlier, original = successful[key]
                    same_client = (
                        ast.dump(earlier.func.value) == ast.dump(client) and original is setup
                    )
                    same_factory = (
                        isinstance(setup, ast.Call) and isinstance(original, ast.Call)
                        and ast.dump(original) == ast.dump(setup)
                    )
                    if earlier.lineno < call.lineno and (same_client or same_factory):
                        facts.add("重复")
                        # A new wrapper on the same application is not a restart.
                        if (
                            isinstance(setup, ast.Call)
                            and setup.args
                            and isinstance(setup.args[0], ast.Call)
                            and same_factory
                            and earlier.lineno < setup.lineno < call.lineno
                        ):
                            facts.add("重建")
            if references is not None and helper:
                references[stmt.lineno] = helper
            yield route, facts, stmt.lineno


def _required(title):
    facts = set(re.findall(r"(?<!\d)[245]\d\d(?!\d)", title))
    for label, pattern in (
        ("正常", "正常|成功路径"),
        ("重复", "重复(?!执行)|防重|再次"),
        ("满员", "满员|满额|名额已满|容量已满"),
        ("无效输入", "无效|非法|不合法|参数错误"),
        ("异常", "异常|错误响应"),
        ("重建", "重建|重启|重新打开"),
    ):
        if re.search(pattern, title):
            facts.add(label)
    if "重建" in facts:
        facts.discard("重复")  # Only a repeat across an application restart qualifies.
    return facts


def _log_index(files):
    # Join by unambiguous project-relative node id, not by a substring of a test name.
    records = {}
    test_paths = defaultdict(list)
    for file in files:
        path = file.path.replace("\\", "/")
        if path.endswith(".py"):
            test_paths[path.rsplit("/", 1)[-1]].append("/" + path)
    for file in files:
        if not file.path.lower().endswith((".txt", ".log")):
            continue
        for line, text in enumerate(file.content.splitlines(), 1):
            if match := _CASE_RESULT.match(text):
                path, test, status = match.groups()
                suffix = "/" + path.replace("\\", "/").removeprefix("./")
                paths = test_paths.get(suffix.rsplit("/", 1)[-1], ())
                matching = [p for p in paths if p.endswith(suffix)]
                if len(matching) != 1:
                    continue
                key = (matching[0][1:], test)
                if status != "PASSED":
                    records[key] = None
                else:
                    records.setdefault(key, (file, line))
    return records


def _example_rows(title):
    """Read explicit numeric examples, including several inputs sharing one outcome."""
    number = r"(?<![A-Za-z0-9_])-?\d+(?:\.\d+)?"
    result = re.compile(
        rf"(?:时|应?返回|应?得到|收费|应收|结果为|=>|→)[^，、,；;。\n\d-]{{0,12}}({number})"
    )
    rows = set()
    for clause in re.split(r"[，,；;。\n]", title):
        start = 0
        for match in result.finditer(clause):
            values = re.findall(number, clause[start:match.start()])
            rows.update((float(value), float(match[1])) for value in values)
            start = match.end()
    return rows


def _subject_matches(title, name, file=None):
    explicit = re.search(
        r"(?:函数|测试|验证|针对|为(?=\s+[a-zA-Z_]\w*\s*编写))\s*"
        r"[\x60“'\"]?([a-zA-Z_][a-zA-Z0-9_.]*)", title
    )
    if explicit and explicit[1].lower() not in {"pytest", "monkeypatch", "tmp_path", "http"}:
        target = explicit[1]
        if not target.endswith(("Error", "Exception")):
            return name == target or name.endswith("." + target)
    if file and re.search("库存|存货|数量阈值", title):
        # Use the called symbol's module, never the test filename or a comment.
        tree = _parsed_python(file.content)
        for stmt in tree.body if tree else ():
            if isinstance(stmt, ast.ImportFrom) and stmt.module:
                for alias in stmt.names:
                    if (alias.asname or alias.name) == name:
                        name = f"{stmt.module}.{alias.name}"
                        break
        # An inventory module can also contain unrelated helpers such as pricing.
        if "阈值" in title and not re.search(
            r"threshold|limit|stock|inventory|qty|quantity|库存|存货|数量|阈值",
            name.rsplit(".", 1)[-1],
            re.I,
        ):
            return False
    subjects = (
        (r"运费|包邮|邮费", r"ship|freight|postage|delivery|运费|邮费"),
        (r"折扣|优惠", r"discount|coupon|rebate|折扣|优惠"),
        (r"税额|税率", r"tax|税"),
        (r"解析", r"parse|decode|read|split|解析"),
        (r"库存|存货", r"stock|inventory|库存|存货"),
        (r"数量阈值", r"stock|inventory|qty|quantity|库存|数量"),
    )
    return name and all(
        not re.search(term, title) or re.search(pattern, name, re.I) for term, pattern in subjects
    )


_UNKNOWN = object()


def _value(node, row):
    if isinstance(node, ast.Name):
        return row.get(node.id, _UNKNOWN)
    if isinstance(node, ast.Constant) and type(node.value) in (int, float, str, bool, type(None)):
        return node.value
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        number = _value(node.operand, row)
        if type(number) in (int, float):
            return -number
    return _UNKNOWN


def _rows(fn):
    """Resolve only literal tables. No fixture execution, indirect values or products."""
    mark = None
    for d in fn.decorator_list:
        decorator = d.func if isinstance(d, ast.Call) else d
        if isinstance(decorator, ast.Attribute) and decorator.attr in {"skip", "skipif", "xfail"}:
            return
        if isinstance(d, ast.Call) and ast.unparse(d.func) == "pytest.mark.parametrize":
            if mark or len(d.args) != 2 or any(k.arg == "indirect" for k in d.keywords):
                return
            mark = d
    if not mark:
        yield fn.lineno, {}
        return
    names, table = mark.args
    if not isinstance(table, ast.Tuple | ast.List):
        return
    if isinstance(names, ast.Tuple | ast.List):
        columns = [_value(n, {}) for n in names.elts]
    elif isinstance(raw := _value(names, {}), str):
        columns = [col.strip() for col in raw.split(",")]
    else:
        return
    if len(set(columns)) != len(columns) or not set(columns) <= {p.arg for p in fn.args.args}:
        return
    for item in table.elts:
        if len(columns) == 1:
            values = [item]
        elif isinstance(item, ast.List | ast.Tuple) and len(item.elts) == len(columns):
            values = item.elts
        else:
            continue
        row = {col: _value(n, {}) for col, n in zip(columns, values, strict=True)}
        if _UNKNOWN not in row.values():
            yield mark.lineno, row


def _equal(stmt):
    expr = _asserted(stmt)
    if isinstance(expr, ast.Compare) and len(expr.ops) == 1 and isinstance(expr.ops[0], ast.Eq):
        return expr.left, expr.comparators[0]
    return None, None


def _unit_checks(fn, row):
    """Link one invocation to its equality or raises block, never via a test name."""
    assigned = {}
    for i, stmt in enumerate(fn.body):
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
            target = stmt.targets[0]
            if not isinstance(target, ast.Name) or target.id in row:
                break
            assigned[target.id] = stmt.value
            continue
        if isinstance(stmt, ast.With) and len(stmt.items) == len(stmt.body) == 1:
            ctx = stmt.items[0].context_expr
            if (
                isinstance(ctx, ast.Call)
                and ast.unparse(ctx.func) == "pytest.raises"
                and len(ctx.args) == 1
                and isinstance(ctx.args[0], ast.Name)
                and isinstance(stmt.body[0], ast.Expr)
                and isinstance(stmt.body[0].value, ast.Call)
            ):
                yield stmt.body[0].value, ctx.args[0].id, None, i, None
            continue
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call):
            call = stmt.value
            if ast.unparse(call.func) == "pytest.raises":
                if (
                    len(call.args) >= 2
                    and isinstance(call.args[0], ast.Name)
                    and isinstance(call.args[1], ast.Name | ast.Attribute)
                ):
                    target = ast.Call(func=call.args[1], args=call.args[2:], keywords=call.keywords)
                    yield target, call.args[0].id, None, i, None
                continue
            # Mutating calls have no result assertion. Require a linked state check below.
            yield call, None, None, i, None
            continue
        left, right = _equal(stmt)
        if left is None:
            if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant):
                continue
            break
        for actual, expected in ((left, right), (right, left)):
            field = None
            if isinstance(actual, ast.Subscript):
                field = _value(actual.slice, row)
                if not isinstance(field, str):
                    continue
                actual = actual.value
            if isinstance(actual, ast.Name):
                actual = assigned.get(actual.id)
            if isinstance(actual, ast.Call) and (
                _value(expected, row) is not _UNKNOWN
                or isinstance(expected, ast.List)
                and all(_value(item, row) is not _UNKNOWN for item in expected.elts)
            ):
                yield actual, None, expected, i, field


def _inputs(call, local, row):
    """Preserve argument positions. A zero in another field cannot satisfy a named input."""
    names = [p.arg for p in (*local.args.posonlyargs, *local.args.args)] if local else []
    inputs = {
        names[i] if i < len(names) else i: _value(arg, row) for i, arg in enumerate(call.args)
    }
    for k in call.keywords:
        if k.arg is None or k.arg in inputs:
            return {}
        inputs[k.arg] = _value(k.value, row)
    return inputs


def _input_facts(inputs, local):
    values = list(inputs.values())
    facts = set()
    if len(values) == 1:
        value = values[0]
        if type(value) in (int, float):
            facts.add(value)
            if value < 0:
                facts.add("负数")
        if isinstance(value, str):
            if not value:
                facts.add("空输入")
            elif not value.strip():
                facts.add("空白")
            elif any(
                part.strip() and not re.fullmatch(r"[+-]?\d+(\.\d+)?", part.strip())
                for part in value.split(",")
            ):
                facts.add("非数字")
    if local and len(inputs) == 2 and all(type(v) is int for v in values):
        # Require the divisor actually used by the target, independent of keyword order.
        for stmt in local.body:
            node = stmt.value if isinstance(stmt, ast.Return) else None
            if (
                isinstance(node, ast.BinOp)
                and isinstance(node.op, ast.FloorDiv | ast.Mod | ast.Div)
                and isinstance(node.right, ast.Name)
                and (divisor := inputs.get(node.right.id))
                and any(
                    isinstance(n, ast.Name) and n.id in inputs and n.id != node.right.id
                    for n in ast.walk(node.left)
                )
            ):
                dividend = next(v for k, v in inputs.items() if k != node.right.id)
                facts.add("有余数" if dividend % divisor else "整除")
    return facts


def _state_check(fn, index, call, definitions, row, error):
    """Check a state transition on the exact fixture passed to the operation."""
    if index != 0 or len(fn.body) < 2 or len(call.args) != 2:
        return set(), None
    obj, change = call.args
    if not isinstance(obj, ast.Name) or obj.id not in {p.arg for p in fn.args.args}:
        return set(), None
    fixture = definitions.get(obj.id)
    if not (
        fixture
        and any(
            ast.unparse(d) in {"pytest.fixture", "pytest.fixture()"} for d in fixture.decorator_list
        )
        and len(fixture.body) == 1
        and isinstance(fixture.body[0], ast.Return)
        and isinstance(data := fixture.body[0].value, ast.Dict)
    ):
        return set(), None
    field, expected = _equal(fn.body[1])
    if not (
        isinstance(field, ast.Subscript)
        and isinstance(field.value, ast.Name)
        and field.value.id == obj.id
    ):
        return set(), None
    initial = {_value(k, {}): _value(v, {}) for k, v in zip(data.keys, data.values, strict=True)}
    field_name = _value(field.slice, {})
    if not isinstance(field_name, str) or not re.search(
        "used|usage|count|size|occupied|amount|占用|用量|数量", field_name, re.I
    ):
        return set(), None
    current = initial.get(field_name, _UNKNOWN)
    result = _value(expected, row)
    if not all(type(v) in (int, float) for v in (current, result)) or (error and current != result):
        return set(), None
    facts = {"不变"} if error else set()
    amount = _value(change, row)
    limits = [
        v
        for k, v in initial.items()
        if isinstance(k, str) and re.search("capacity|limit|max|quota|容量|上限", k, re.I)
    ]
    if len(limits) == 1 and all(type(v) in (int, float) for v in (limits[0], amount)):
        limit = limits[0]
        if amount > 0 and 0 <= current <= limit:
            if error and current + amount > limit:
                facts.add("超限")
            if not error and current + amount == result == limit:
                facts.add("恰好达到上限")
    return facts, fixture


def _fixtures(fn, definitions, dependency):
    for arg in fn.args.args:
        source = definitions.get(arg.arg)
        if (
            source
            and dependency in {p.arg for p in source.args.args}
            and any(
                ast.unparse(d) in {"pytest.fixture", "pytest.fixture()"}
                for d in source.decorator_list
            )
        ):
            yield source


def _text_file(fn, definitions, call, expected, index):
    """Verify literal text and the result list for the same temporary path."""
    if not (
        isinstance(expected, ast.List)
        and len(call.args) == 1
        and isinstance(arg := call.args[0], ast.Name)
    ):
        return set(), None
    fixture = next((f for f in _fixtures(fn, definitions, "tmp_path") if f.name == arg.id), None)
    if fixture and index == 0:
        if not isinstance(fixture.body[-1], ast.Return):
            return set(), None
        setup, path = fixture.body[:-1], fixture.body[-1].value
    elif "tmp_path" in {p.arg for p in fn.args.args}:
        setup, path = fn.body[:index], arg
    else:
        return set(), None
    match setup:
        case [
            ast.Assign(
                targets=[ast.Name(id=target)],
                value=ast.BinOp(
                    left=ast.Name(id="tmp_path"), op=ast.Div(), right=ast.Constant(value=str(leaf))
                ),
            ),
            ast.Expr(
                value=ast.Call(
                    func=ast.Attribute(value=ast.Name(id=writer), attr="write_text"),
                    args=[ast.Constant(value=str(text))],
                )
            ),
        ] if (
            isinstance(path, ast.Name)
            and target == writer == path.id
            and leaf not in {"", ".", ".."}
            and not re.search(r"[/\\:]", leaf)
        ):
            lines = text.splitlines()
            clean = [s.strip() for s in lines if s.strip()]
            if clean and clean == [_value(v, {}) for v in expected.elts]:
                facts = {"临时文件"}
                if any(s.strip() and s.strip() != s for s in lines):
                    facts.add("首尾空白")
                if len(clean) < len(lines):
                    facts.add("空白行")
                return facts, fixture
    return set(), None


def _patch_fixture(fn, definitions, local, field, expected):
    """A replacement counts only if the returned field calls the patched function."""
    if not field or not local or len(local.body) != 1 or not isinstance(local.body[0], ast.Return):
        return None
    result = local.body[0].value
    if not isinstance(result, ast.Dict):
        return None
    entries = {_value(k, {}): v for k, v in zip(result.keys, result.values, strict=True)}
    for fixture in _fixtures(fn, definitions, "monkeypatch"):
        match fixture.body:
            case [
                ast.Expr(
                    value=ast.Call(
                        func=ast.Attribute(value=ast.Name(id="monkeypatch"), attr="setitem"),
                        args=[
                            ast.Attribute(value=ast.Name(id=name), attr="__globals__"),
                            ast.Constant(value=str(target)),
                            ast.Lambda(body=value),
                        ],
                    )
                )
            ]:
                called = entries.get(field)
                if (
                    name == local.name
                    and target not in {p.arg for p in local.args.args}
                    and isinstance(called, ast.Call)
                    and isinstance(called.func, ast.Name)
                    and called.func.id == target
                    and not called.args
                    and not called.keywords
                    and _value(value, {}) is not _UNKNOWN
                    and _value(value, {}) == _value(expected, {})
                ):
                    return fixture
    return None


def _unit_requirements(title):
    required = {
        label
        for label, pattern in (
            ("空输入", "空输入|空字符串|输入为空"),
            ("空白", "(?<!首尾)空白(?!行)|全空格|只含空格"),
            ("临时文件", "tmp_path"),
            ("首尾空白", "首尾空白|首尾空格|去除两端空白"),
            ("空白行", "空白行|丢弃空行|跳过空行"),
            ("替换值", "monkeypatch"),
            ("非数字", "非数字|非数值"),
            ("整除", "(?<!不)整除"),
            ("有余数", "有余数|不整除"),
            ("负数", "负数|负值|小于零"),
            ("不变", "不变|未改变|未变化"),
            ("超限", "超容量|超过上限|超出容量"),
            ("恰好达到上限", "(恰好|刚好).*?(上限|容量)"),
        )
        if re.search(pattern, title)
    }
    required.update(float(n) for n in re.findall(r"(?<![A-Za-z0-9_])-?\d+(?:\.\d+)?", title))
    if re.search("为零|等于零", title):
        required.add(0)
    return required


def _named_input(title):
    fields = {"宽度": "width", "长度": "length", "分母": "denominator", "除数": "divisor"}
    field = re.search(
        r"(宽度|长度|分母|除数|[A-Za-z_][A-Za-z0-9_]*)\s*(?:为|等于|=)\s*(?=零|-?\d)", title
    )
    if field:
        return fields.get(field[1], field[1])
    return None


def _unit_rows(title, files):
    """Expand pytest rows within each test's own source file."""
    for file in files:
        if not file.path.endswith(".py"):
            continue
        functions = _python_function_nodes(file.content)
        definitions = {f.name: f for f in functions}
        for fn in functions:
            if fn.name.startswith("test_"):
                for start, row in _rows(fn):
                    if row or "参数化" not in title:
                        yield file, definitions, fn, start, row


_MESSAGE = re.compile(
    r"""(?:提示|消息|文案|信息)\s*(?:应?包含|应?含有|应为|[为是：:])?\s*"""
    r"""(?:["“'\x60]([^"”'\x60]+)["”'\x60]|([^，,。；;\n]+))"""
)


def _message_asserted(fn, i, row, text):
    """Check the message on this raises invocation, never the implementation text."""
    stmt = fn.body[i]
    if not isinstance(stmt, ast.With):
        return False
    context = stmt.items[0]
    for arg in context.context_expr.keywords:
        if arg.arg != "match":
            continue
        pattern = _value(arg.value, row)
        if isinstance(pattern, str):
            literal = pattern.removeprefix("^").removesuffix("$")
            if literal == re.escape(text) or (
                literal == text and not re.search(r"[.^$*+?{}\[\]\\|()]", text)
            ):
                return True
    if not isinstance(context.optional_vars, ast.Name) or i + 1 == len(fn.body):
        return False
    expr = _asserted(fn.body[i + 1])
    if not (
        isinstance(expr, ast.Compare) and len(expr.ops) == 1
        and isinstance(expr.ops[0], ast.In | ast.Eq) and _value(expr.left, row) == text
    ):
        return False
    message = expr.comparators[0]
    return (
        isinstance(message, ast.Call) and isinstance(message.func, ast.Name)
        and message.func.id == "str" and len(message.args) == 1
        and isinstance(message.args[0], ast.Attribute) and message.args[0].attr == "value"
        and isinstance(message.args[0].value, ast.Name)
        and message.args[0].value.id == context.optional_vars.id
    )


def _unit_tests(title, files, *, receipt=False):
    exceptions = set(re.findall(r"[A-Z][a-zA-Z0-9_]*(?:Error|Exception)", title))
    raises = bool(exceptions or re.search("抛出|引发|报错|异常(?:场景)?测试", title))
    paired = _example_rows(title) if not raises else set()
    message = _MESSAGE.search(title) if raises else None
    required = paired or _unit_requirements(_MESSAGE.sub("", title) if message else title)
    if raises and message:
        required.add("异常提示")
    fields = set(re.findall(r"`([a-zA-Z_]\w*)`", title)) if "字段" in title else set()
    if "字段" in title:
        required = fields | (required & {"替换值"})
        if len(fields) < 2 and re.search(r"分别|多个|两[个项]|[二三四五2-9]个", title):
            required.add("多个字段")
            if "替换值" not in required:
                required.add("字段断言")
    if not required and not raises:
        # Preserve skill-only requests. Unrecognized behavior must not fall through to green.
        residue = re.sub(
            r"pytest|掌握|熟悉|了解|使用|编写|实现|完成后端开发|可复现|自动化|单元|行为|测试|用例|断言|基础|能力|[与和及的、，。\s]",
            "",
            title,
            flags=re.I,
        )
        if not residue:
            return None
    named = _named_input(title)
    groups = defaultdict(dict)
    outcomes = defaultdict(dict)
    messages = defaultdict(set)
    conflicts = set()
    uncertain = set()
    for file, definitions, fn, start, row in _unit_rows(title, files):
        for call, error, expected, i, field in _unit_checks(fn, row):
            if bool(error) != raises or (exceptions and error not in exceptions):
                continue
            name = ast.unparse(call.func)
            args = [*call.args, *(k.value for k in call.keywords)]
            columns = {a.id for a in args if isinstance(a, ast.Name) and a.id in row}
            if row and not columns:
                continue
            local = definitions.get(name)
            inputs = _inputs(call, local, row)
            key = file.path, name, error
            if not _subject_matches(title, name, file):
                # A local comparison against a requested boundary establishes a
                # partial input match, never the business meaning of the result.
                if paired or not (
                    row
                    and local
                    and any(
                        isinstance(n, ast.Compare)
                        and isinstance(n.left, ast.Name)
                        and n.left.id in inputs
                        and _value(n.comparators[0], {}) in required
                        for n in ast.walk(local)
                    )
                ):
                    continue
                uncertain.add(key)
            fixture = None
            if "替换值" in required:
                key = file.path, name, call
                fixture = _patch_fixture(fn, definitions, local, field, expected)
                facts = {field} if field in fields else set()
                if fixture and (not fields or field in fields):
                    facts.add("替换值")
            elif "字段" in title:
                if not field:
                    continue
                key = file.path, name, call
                facts = {field}
                if "多个字段" in required:
                    facts.add("字段断言")
            elif "临时文件" in required:
                facts, fixture = _text_file(fn, definitions, call, expected, i)
            elif paired:
                if len(inputs) != 1 or (
                    row and (not isinstance(expected, ast.Name) or expected.id in columns)
                ):
                    continue
                value = next(iter(inputs.values()))
                result = _value(expected, row)
                if not all(type(v) in (int, float) for v in (value, result)):
                    continue
                if outcomes[key].setdefault(value, result) != result:
                    conflicts.add(key)
                facts = {(value, result)}
            elif required.intersection({"不变", "恰好达到上限", "超限"}):
                facts, fixture = _state_check(fn, i, call, definitions, row, error)
            elif error or expected is not None:
                if named:
                    inputs = {named: inputs.get(named)}
                facts = _input_facts(inputs, local) if required else {"断言"}
            else:
                continue
            if error and message and _message_asserted(
                fn, i, row, message[1] or message[2].strip()
            ):
                messages[key].update(facts)
                if required - {"异常提示"} <= messages[key]:
                    facts.add("异常提示")
            for fact in facts:
                if not required or fact in required:
                    groups[key].setdefault(fact, (file, start, fn, fixture))
    if not groups:
        return []
    best = max(groups, key=lambda key: (len(groups[key]), key not in conflicts))
    hits = groups[best]
    complete = (
        required
        and required <= hits.keys()
        and best not in conflicts | uncertain
        and len(exceptions) <= 1
    )
    strength = "high" if complete else "medium"
    reason = (
        f"测试断言覆盖 {len(hits)}/{len(required)} 项输入或预期。"
        if required
        else "存在测试断言，具体业务分支仍需核对。"
    )
    if missing := sorted(map(str, required - hits.keys())):
        reason += "尚未确认" + "、".join(missing) + "。"
    if best in conflicts:
        reason += "同一输入的预期值存在冲突。"
    if best in uncertain:
        reason += "已找到边界比较，计算对象仍需核对。"
    if len(exceptions) > 1:
        reason += "多种异常与各自的输入条件仍需核对。"
    logs = []
    if receipt:
        records = _log_index(files)
        wanted = {(f.path.replace("\\", "/"), fn.name) for f, _, fn, _ in hits.values()}
        logs = [records[key] for key in sorted(wanted) if records.get(key)]
        if len(logs) < len(wanted):
            strength = "medium"
            reason += "尚未确认对应用例的通过记录。"
    reason += "未执行测试。"
    evidence = []
    for file, start, fn, fixture in dict.fromkeys(hits.values()):
        evidence.append(
            anchor(file, "pytest", "pytest_test", start, fn.end_lineno, strength, reason)
        )
        if fixture:
            evidence.append(
                anchor(
                    file,
                    "pytest",
                    "pytest_fixture",
                    fixture.lineno,
                    fixture.end_lineno,
                    strength,
                    reason,
                )
            )
    for log, line in logs:
        evidence.append(anchor(
            log, "pytest", "pytest_output", line, line, strength,
            "材料中存在对应用例的通过记录，未执行测试。",
        ))
    return evidence


def _list_items(node):
    """Typed literals only. Equality between True and 1 is not a type check."""
    if not isinstance(node, ast.List):
        return None
    values = [_value(item, {}) for item in node.elts]
    if _UNKNOWN in values:
        return None
    return tuple((type(value), value) for value in values)


def _list_after_call(fn, call, i, before):
    """Find the original list and a later assertion, stopping at mutation or rebinding."""
    if len(call.args) != 1 or call.keywords or not isinstance(call.args[0], ast.Name):
        return None
    name = call.args[0].id
    initialized = invoked = checked = False
    for pos, stmt in enumerate(fn.body):
        if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
            target = stmt.targets[0]
            if invoked or not isinstance(target, ast.Name):
                break
            if target.id == name:
                initialized = _list_items(stmt.value) == before
            elif stmt.value is call:
                invoked = True
            continue
        if not isinstance(stmt, ast.Assert):
            break
        if pos == i:
            if not invoked and not any(node is call for node in _equal(stmt)):
                return None
            invoked = True
            continue
        left, right = _equal(stmt)
        if isinstance(right, ast.Name):
            left, right = right, left
        if invoked and isinstance(left, ast.Name) and left.id == name:
            checked = _list_items(right) == before
            if not checked:
                break
    return checked if initialized and invoked else None


def _list_tests(title, files):
    """Check the returned value and the post-call state in this invocation alone."""
    examples = re.findall(r"\[[^\[\]\n]{0,240}]", title)
    if len(examples) < 2:
        return []
    try:
        values = [_list_items(ast.parse(s, mode="eval").body) for s in examples]
    except SyntaxError:
        return []
    before, after = values[:2]
    if before is None or after is None or any(v != before for v in values[2:]):
        return []
    best = []
    for file, _, fn, start, row in _unit_rows(title, files):
        for call, error, expected, i, field in _unit_checks(fn, row):
            if error or field or not _subject_matches(title, ast.unparse(call.func)):
                continue
            same = _list_after_call(fn, call, i, before)
            if same is None:
                continue
            missing = []
            if _list_items(expected) != after:
                missing.append("指定返回列表")
            if not same:
                missing.append("调用后原列表不变")
            text = "测试调用传入了指定列表。"
            if missing:
                text += "尚未确认" + "、".join(missing) + "。"
            else:
                text += "分别断言了返回值和调用后原列表的内容。"
            proof = anchor(
                file, "pytest", "pytest_test", start, fn.end_lineno,
                "medium" if missing else "high", text + "未执行测试。",
            )
            if not missing:
                return [proof]
            best = [proof]
    return best


def _same_route(actual, implemented):
    if actual[0] != implemented[0]:
        return False
    parts, template = actual[1].split("/"), implemented[1].split("/")
    return len(parts) == len(template) and all(
        value == part or (value and re.fullmatch(r"\{[a-zA-Z_]\w*}", part))
        for value, part in zip(parts, template, strict=True)
    )


def _json_boolean(expr, assigned, field, expected):
    """Resolve a strict Boolean assertion to the response object that produced it."""
    if not (
        isinstance(expr, ast.Compare) and len(expr.ops) == 1 and isinstance(expr.ops[0], ast.Is)
    ):
        return None
    actual, value = expr.left, expr.comparators[0]
    if isinstance(actual, ast.Constant):
        actual, value = value, actual
    if not isinstance(value, ast.Constant) or value.value is not expected:
        return None
    if isinstance(actual, ast.Subscript):
        data, key = actual.value, actual.slice
    elif (
        isinstance(actual, ast.Call) and isinstance(actual.func, ast.Attribute)
        and actual.func.attr == "get" and len(actual.args) == 1 and not actual.keywords
    ):
        data, key = actual.func.value, actual.args[0]
    else:
        return None
    if _value(key, {}) != field or not (
        isinstance(data, ast.Call) and isinstance(data.func, ast.Attribute)
        and data.func.attr == "json" and not data.args and not data.keywords
        and isinstance(data.func.value, ast.Name)
    ):
        return None
    response = assigned.get(data.func.value.id)
    return response.value if isinstance(response, ast.Await) else response


def _json_tests(title, files, route, field, status, expected, receipt):
    """Status and JSON value must be checked on the same request in the same test."""
    implemented = set()
    for f in files:
        if not f.path.endswith(".py"):
            continue
        for fn in _python_function_nodes(f.content):
            if fn.decorator_list and any(_has_python_behavior(s) for s in fn.body):
                implemented.update(r for d in fn.decorator_list if (r := _route(d)))
    exists = any(_same_route(route, r) for r in implemented)
    logs = _log_index(files) if receipt else {}
    best = []
    for file, _, fn, _, _ in _unit_rows(title, files):
        assigned = {}
        observed, statuses, fields = set(), set(), set()
        for stmt in _statements(fn.body, assigned):
            if isinstance(stmt, ast.Assign) and len(stmt.targets) == 1:
                target = stmt.targets[0]
                if not isinstance(target, ast.Name):
                    break
                assigned[target.id] = stmt.value
                continue
            expr = _asserted(stmt)
            if not expr:
                break
            check = _assertion(expr, assigned)
            if check and check[0] == route:
                observed.add(check[1])
                if check[2] == status:
                    statuses.add(check[1])
            if call := _json_boolean(expr, assigned, field, expected):
                fields.add(call)
        if not observed:
            continue
        match = statuses & fields
        missing = []
        if not statuses:
            missing.append(f"指定状态码 {status}")
        if not match:
            missing.append("同一响应的 JSON 布尔值断言")
        if not exists:
            missing.append("对应接口实现")
        log = logs.get((file.path.replace("\\", "/"), fn.name))
        if receipt and not log:
            missing.append("对应用例的通过记录")
        request = min(match or statuses or observed, key=lambda n: n.lineno)
        text = "已找到目标请求和状态码断言。"
        text += "尚未确认" + "、".join(missing) + "。" if missing else "同一响应有指定布尔值断言。"
        strength = "medium" if missing else "high"
        evidence = [anchor(
            file, "pytest", "pytest_test", request.lineno, fn.end_lineno,
            strength, text + "未执行测试。",
        )]
        if log:
            evidence.append(anchor(
                log[0], "pytest", "pytest_output", log[1], log[1], strength,
                "材料中存在对应用例的通过记录，未执行测试。",
            ))
        if not missing:
            return evidence
        best = evidence
    return best


def assess_tests(
    title: str, files: list[ProjectFileSnapshot], detected: list[CodeEvidence]
) -> list[CodeEvidence] | None:
    """Match assertion scenarios per operation, preserving generic pytest detection."""
    domains = [pattern for label, pattern in _DOMAINS.items() if label in title]
    receipt = bool(re.search(r"(运行|执行)(记录|结果|日志|回执)|测试已通过", title))
    if not receipt and "原列表" in title and "返回" in title and re.search("不变|未改变", title):
        return _list_tests(title, files)
    request = re.search(r"(GET|POST|DELETE|PUT|PATCH)\s+(/[a-zA-Z0-9_./-]+)", title, re.I)
    if request and re.search("JSON", title, re.I) and "字段" in title:
        field = re.search(
            r"""[\x60"'“]?([a-zA-Z_][a-zA-Z_0-9]*)[\x60"'”]?\s*字段\s*(?:为|是|==?)"""
            r"\s*(?:布尔值?)?\s*(True|False)", title, re.I,
        )
        status = re.search(r"(?:HTTP|状态码)\s*[为是:：]?\s*([2-5]\d\d)", title, re.I)
        if not field or not status:
            return []
        route = request[1].lower(), request[2].rstrip("/")
        return _json_tests(
            title, files, route, field[1], int(status[1]), field[2].lower() == "true", receipt,
        )
    if (
        "参数化" in title
        and not receipt
        and not re.search(r"接口|HTTP|状态码", title, re.I)
        and _example_rows(title)
    ):
        return _unit_tests(title, files)
    api_task = domains or re.search(r"接口测试|API\s*测试|HTTP|状态码|接口正常", title, re.I)
    if not api_task and (not receipt or re.search("单元测试|异常(?:场景)?测试|边界值?测试", title)):
        return _unit_tests(title, files, receipt=receipt)

    required = _required(title)
    records = _log_index(files) if receipt else {}
    need_test = not receipt or bool(re.search(r"编写|代码|脚本|实现|断言", title))
    routes = set()
    groups = defaultdict(list)
    for file in files:
        if not file.path.endswith(".py") or not (tree := _parsed_python(file.content)):
            continue
        for node in ast.walk(tree):
            if (
                isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef)
                and node.decorator_list
                and any(_has_python_behavior(stmt) for stmt in node.body)
            ):
                routes.update(r for d in node.decorator_list if (r := _route(d)))
        helpers = request_helpers(tree)
        for fn in _python_function_nodes(file.content):
            if not fn.name.startswith("test_"):
                continue
            references = {}
            for route, facts, line in _checks(fn, helpers, references):
                if domains and not any(
                    re.search(rf"(?:^|[/_-])(?:{p})(?:$|[/_-])", route[1], re.I) for p in domains
                ):
                    continue
                groups[route].append((file, fn.name, line, facts, references.get(line)))

    best = []
    for route, checks in groups.items():
        covered, sources, logs = set(), {}, {}
        wrappers = {}
        for file, name, line, facts, helper in checks:
            record = records.get((file.path.replace("\\", "/"), name))
            if receipt and not record and not need_test:
                continue
            if required and not (required - covered).intersection(facts):
                continue
            if record:
                logs[(file.path, name)] = record
            sources[(file.path, name)] = (file, line)
            if helper:
                wrappers[file.path, helper.name] = (file, helper.lineno)
            covered.update(facts)
        if not sources:
            continue
        missing = sorted(required - covered)
        if not any(_same_route(route, r) for r in routes):
            missing.append("对应接口实现")
        if receipt and len(logs) < len(sources):
            missing.append("对应用例的通过记录")
        strength = "medium" if missing else "high"
        reason = (
            "已找到接口请求与响应断言。" if "满员" in covered else "已找到接口请求与状态码断言。"
        )
        if logs:
            reason += "材料中有对应的测试通过记录。"
        if missing:
            reason += "尚未确认：" + "、".join(missing) + "。"
        reason += "未在此执行测试。"
        # Preserve output evidence even for large suites within the bounded context.
        evidence = [
            anchor(file, "pytest", kind, line, line, strength, reason)
            for kind, matches in [("pytest_test", sources), ("pytest_output", logs)]
            for file, line in list(matches.values())[:6]
        ]
        for file, line in list(wrappers.values())[:1]:
            evidence.append(anchor(
                file, "pytest", "retrieved_context", line, line, "low",
                "断言调用的请求函数，仅用于核对请求参数和路径。",
            ))
        if not missing:
            return evidence
        if not best:
            best = evidence
    return best
