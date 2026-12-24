"""Static SQL checks. A definition, a grouped query and a committed write are distinct facts."""

from __future__ import annotations

import ast
import re
from dataclasses import dataclass, replace
from decimal import Decimal

from app.tools.code_analyzer import CodeEvidence, ProjectFileSnapshot, _parsed_python
from app.tools.condition_evidence import anchor
from app.tools.python_conditions import _body, _functions
from app.tools.sql_signup import _tables as _visible_tables
from app.tools.sql_signup import assess_signup
from app.tools.test_evidence_conditions import _checks, _route

# Match the role of a table or dimension, not substrings in comments or aliases.
_SUBJECTS = (
    (r"报名|注册|signup|enrol", r"registrations?|sign_?ups?|enroll?ments?|entries|报名"),
    (r"房间", r"rooms?|房间"),
    (r"预约|预订", r"bookings?|reservations?|预约"),
    (r"订单|下单", r"orders?|purchases?|订单"),
    (r"借阅|借书", r"loans?|borrows?|借阅"),
    (r"付款|支付", r"payments?|transactions?|支付"),
    (r"签到", r"attendance|check_?ins?|签到"),
    (r"活动", r"events?|activities|activity|活动"),
    (r"退货", r"returns?|refunds?|退货"),
    (r"包裹", r"parcels?|packages?|shipments?|包裹"),
    (r"读数", r"readings?|measurements?|读数"),
)
_RELATED_SUBJECTS = {
    "时段": r"slots?|periods?|time_slots?|时段",
    "扫描": r"scans?|scan_logs?|扫描",
}
_DIMENSIONS = {
    "活动": r"event|activity|campaign|活动",
    "日期|每日|每天|按天": r"date|day|日期",
    "月份|每月|按月": r"month|月份",
    "商品|产品": r"product|item|sku|goods|商品",
    "门店|店铺|分店": r"store|shop|branch|outlet|门店",
    "用户|学员": r"user|student|member|用户",
    "部门|科室": r"dept|department|部门|科室",
    "地区|区域|片区": r"area|region|zone|地区|区域",
    "类别|分类|品类": r"category|type|class|类别",
    "客户|顾客": r"client|customer|客户",
    "站点|网点|中转站": r"site|hub|station|branch|depot|站点|网点",
    "产线|生产线": r"line|production_line|产线",
    "批次": r"batch|lot|批次",
    "渠道": r"channel|渠道",
}
_METRICS = {
    "min": r"最低|最小|最少|最短|\bmin\b",
    "max": r"最高|最大|最多|最长|\bmax\b",
    "avg": r"平均|均值|均价|\bavg\b",
    "sum": r"合计|求和|总和|总量|总额|总金额|总价|总时长|"
    r"总.{0,6}(?:秒|分钟|小时|重量|里程|升数)|\bsum\b",
    "count": r"总数|数量|计数|次数|人数|记录数|笔数|条数|时段数|\bcount\b",
}
# Match the whole source column. A qualifier on a measure can change what
# is summed, even when the output alias and the last word are identical.
_MEASURES = {
    "金额|销售额|总额": (
        r"(?:(?:total|order|sales)_)?amount(?:_cents?)?"
        r"|(?:total|sales|revenue|price)(?:_(?:amount_)?cents?)?"
        r"|金额"
    ),
    "薪资|工资|薪水": r"pay|salary|wage|wages|工资",
    "时长|耗时|用时|分钟|小时": r"duration|time|(?:duration_)?(?:seconds?|minutes?|hours?)|时长",
    "单价|价格|均价": r"(?:unit_)?price|cost|价格|单价",
    "数量总和|总量|总件数": r"(?:total_)?(?:qty|quantity|units?|volume)|数量",
    "升数|体积": r"(?:total_)?(?:liters?|litres?|volume)|升数|体积",
}
_ZERO_COUNT = re.compile(
    r"(?:为|显示|记作)\s*[零0](?!\d)|(?<!\d)[零0]次|"
    r"没有.{0,8}(?:也|仍|保留).{0,5}(?:显示|列出|保留)|"
    r"(?:保留|包含|包括)没有(?:任何)?(?:记录|数据|关联|报名|订单|预约|时段)"
    r"|无[^，。；]{1,14}也(?:要)?(?:返回|列出|显示)\s*[零0]"
)
_LIMITS = {
    "至少": ">=",
    "不少于": ">=",
    "达到": ">=",
    "超过": ">",
    "多于": ">",
    "至多": "<=",
    "不超过": "<=",
    "少于": "<",
    "等于": "=",
}
_FIELD = r"(?:\w+\.)?[^\W\d]\w*"
_AGGREGATE = re.compile(
    rf"((count|sum|min|max|avg) *\( *(distinct )?({_FIELD}|\*|1) *\))(?: (?:as )?(\w+))?"
)
_SCHEMA = re.compile(r"create table (?:if not exists )?(\w+) *\((.+)\)")
_INSERT = re.compile(r"insert (?:or \w+ )?into (\w+) *(?:\([^()]+\) *)?values *\(.+\)")
_LITERALS = re.compile(r'''--[^\n]*|/\*.*?(?:\*/|\Z)|'(?:''|[^'])*'|"(?:""|[^"])*"''', re.S)


@dataclass(frozen=True)
class Statement:
    file: ProjectFileSnapshot
    line: int
    sql: str
    commit: int | None = None
    params: str = ""
    route: tuple[str, str] | None = None
    call: ast.Call | None = None

    def cite(self, missing, found, *, pending=()):
        note = "，仍缺少" + "、".join(missing) if missing else ""
        if pending:
            note += "。" + "。".join(pending)
        return anchor(
            self.file,
            "SQL",
            "sql_schema" if self.sql.startswith("create") else "sql_query",
            self.line,
            self.line,
            "medium" if missing or pending else "high",
            found + note + "。按源码核对，未执行数据库操作。",
        )


def _contains(fragment, identifier):
    return re.search(rf"(?:^|[\W_])(?:{identifier})(?:$|[\W_])", fragment)


def _mask_sql(text, *, predicates=False):
    def mask(match):
        value = match[0].lower()
        if predicates and value.startswith(("'", '"')):
            # Preserve only single-token constants, with case. A masked expression
            # must not disappear and turn a more complex predicate into a match.
            if re.fullmatch(r"'[\w-]+'", match[0]):
                return match[0]
            return "?" + "\n" * value.count("\n")
        # Keep status constants and ISO dates for WHERE checks, never SQL inside literals.
        if value in {
            "'completed'",
            "'complete'",
            "'已完成'",
            "'cancelled'",
            "'canceled'",
            "'已取消'",
        } or re.fullmatch(r"'\d{4}-\d\d-\d\d'", value):
            return value
        return " " + "\n" * value.count("\n")

    return _LITERALS.sub(mask, text)


def _query_text(text):
    masked = _mask_sql(text, predicates=True)
    return re.sub(r"'[\w-]+'|[A-Z]+", lambda m: m[0] if m[0][0] == "'" else m[0].lower(), masked)


def _sql_files(file):
    # Mask comment and string bodies before splitting. Keep the original first source line.
    text = _query_text("\n".join(file.content.splitlines()))
    line = 1
    for part in text.split(";"):
        start = line + part[: len(part) - len(part.lstrip())].count("\n")
        line += part.count("\n")
        sql = " ".join(part.split())
        if sql and sql.count("(") == sql.count(")"):
            yield Statement(file, start, sql)


def _db_call(stmt):
    if isinstance(stmt, ast.Assign | ast.AnnAssign | ast.Expr | ast.Return):
        node = stmt.value
        if isinstance(node, ast.Await):
            node = node.value
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
            # A cursor read directly chained to execute still has one literal query.
            inner = node.func.value
            if (
                node.func.attr in {"fetchone", "fetchall"} and not node.args and not node.keywords
                and isinstance(inner, ast.Call) and isinstance(inner.func, ast.Attribute)
                and inner.func.attr == "execute" and inner.args
                and isinstance(inner.args[0], ast.Constant)
                and isinstance(inner.args[0].value, str)
                and re.match(r"\s*SELECT\b", inner.args[0].value, re.I)
            ):
                return inner
            return node
    return None


def _python_sql(file, tree):
    # Pair only direct statements on the same receiver in the same block. A commit in
    # another function, an earlier migration, or a quoted example proves nothing.
    owners = {child: parent for parent in ast.walk(tree) for child in ast.iter_child_nodes(parent)}
    volatile = any(
        isinstance(n, ast.Constant)
        and isinstance(n.value, str)
        and (n.value == ":memory:" or "mode=memory" in n.value)
        for n in owners
    )
    for parent in ast.walk(tree):
        body = getattr(parent, "body", None)
        if not isinstance(body, list):
            continue
        commits = {}
        end = next(
            (i + 1 for i, s in enumerate(body) if isinstance(s, ast.Return | ast.Raise)),
            len(body),
        )
        for stmt in reversed(body[:end]):
            # A later commit belongs to a new binding after the receiver is reassigned.
            if commits and isinstance(
                stmt, ast.Assign | ast.AnnAssign | ast.AugAssign | ast.Delete
            ):
                for target in ast.walk(stmt):
                    if isinstance(target, ast.Name | ast.Attribute) and isinstance(
                        target.ctx, ast.Store | ast.Del
                    ):
                        key = ast.unparse(target)
                        for name in list(commits):
                            if name == key or name.startswith(key + "."):
                                del commits[name]
            call = _db_call(stmt)
            if not call:
                continue
            method = call.func.attr
            if not isinstance(call.func.value, ast.Name | ast.Attribute):
                continue
            receiver = ast.unparse(call.func.value)
            if method in {"commit", "rollback", "close"}:
                commits[receiver] = call.lineno if method == "commit" else None
            if method not in {"execute", "executemany"} or not call.args:
                continue
            arg = call.args[0]
            if isinstance(arg, ast.Constant) and isinstance(arg.value, str):
                sql = " ".join(_query_text(arg.value).split()).rstrip(";")
                if ";" in sql or sql.count("(") != sql.count(")"):
                    continue
                params = " ".join(
                    n.attr if isinstance(n, ast.Attribute) else n.id
                    for n in ast.walk(call)
                    if isinstance(n, ast.Attribute | ast.Name)
                )
                fn = parent
                while fn and not isinstance(fn, ast.FunctionDef | ast.AsyncFunctionDef):
                    fn = owners.get(fn)
                if fn and fn.name.startswith("test_"):
                    continue
                decorators = fn.decorator_list if fn else []
                route = next((r for deco in decorators if (r := _route(deco))), None)
                committed = None if volatile else commits.get(receiver)
                yield Statement(
                    file,
                    call.lineno,
                    sql,
                    committed,
                    params.lower(),
                    route,
                    None if volatile else call,
                )


def select_query_line(file: ProjectFileSnapshot, content: str) -> int | None:
    """Anchor a SELECT to one statement. Do not connect fragments across calls."""
    query = re.compile(r"\bselect\s+(?!from\b)(?:(?!\bselect\b).)+?\sfrom\s+[\w(?]")
    if file.path.lower().endswith(".sql"):
        for stmt in _sql_files(ProjectFileSnapshot(file.path, content)):
            if query.search(stmt.sql):
                return stmt.line
        return None

    # Generic source discovery also includes assertions in tests. The stricter
    # business-condition checks in _python_sql still exclude those functions.
    tree = _parsed_python(file.content)
    if not tree:
        return None
    candidates = []
    for node in ast.walk(tree):
        if not (isinstance(node, ast.Call) and node.args and isinstance(node.func, ast.Attribute)
                and node.func.attr in {"execute", "executemany", "read_sql", "read_sql_query"}):
            continue
        arg = node.args[0]
        if not isinstance(arg, ast.Constant) or not isinstance(arg.value, str):
            continue
        text = _query_text(arg.value)
        sql = " ".join(text.split()).rstrip(";")
        if ";" in sql or sql.count("(") != sql.count(")") or not query.match(sql):
            continue
        # Count lines after masking comments. A SELECT in a comment is not the anchor.
        line = arg.lineno + text[:len(text) - len(text.lstrip())].count("\n")
        if line <= (arg.end_lineno or arg.lineno):
            candidates.append(line)
    return min(candidates, default=None)


_IDENT = r"[a-zA-Z][a-zA-Z0-9_]*"
_NUMBER = r"-?\d+(?:\.\d+)?"
_COMPARISONS = {
    "不低于": ">=",
    "大于等于": ">=",
    "高于": ">",
    "大于": ">",
    "不高于": "<=",
    "小于等于": "<=",
    "低于": "<",
    "小于": "<",
    **_LIMITS,
}
_SCALAR = re.compile(rf"({_IDENT}|状态)\s*(?:为|是|等于|=)\s*['‘]([\w-]+)['’]")
_KEEP_ROWS = re.compile(r"逐条|每条都|照常|不去重|保留重复|重复.{0,6}保留|出现几次|每次都")
_OP = rf"({'|'.join(_COMPARISONS)}|>=|<=|<|>|=)"


def _table_name(title):
    match = re.search(rf"({_IDENT})\s*表", title) or re.search(
        rf"(?:从|查询)\s*({_IDENT})\s*(?=中|按)", title
    )
    if match and match[1].lower() != "sql":
        return match[1].lower()
    return None


def _numeric_request(title):
    """Recognize a bound only with its measure. Do not borrow numbers from other clauses."""
    field = rf"({_IDENT}|价格|单价|金额|工资|薪资|分数|年龄)"
    units = r"\s*([分元岁]?)\s*"
    interval = re.search(
        rf"{field}\s*(?:范围|区间|筛选)?\s*(?:在|介于|为|从)?\s*({_NUMBER}){units}"
        rf"(?:至|到|~|～|—|-|和)\s*({_NUMBER}){units}",
        title,
    )
    bracketed = re.search(
        rf"{field}\s*(?:在|介于|为|属于)?\s*(?:(左[开闭]右[开闭]|[开闭])?区间)?\s*"
        rf"(\[|\()\s*({_NUMBER})\s*[,，]\s*({_NUMBER})\s*(\]|\))",
        title,
    )
    if bracketed:
        name, words, start, low, high, end = bracketed.groups()
        unit = ""
        left, right = ("闭" if start == "[" else "开"), ("闭" if end == "]" else "开")
        if words and words not in {f"左{left}右{right}", left if left == right else ""}:
            return None
        bounds = [
            (">=" if start == "[" else ">", Decimal(low)),
            ("<=" if end == "]" else "<", Decimal(high)),
        ]
    elif interval:
        name, low, unit, high, other = interval.groups()
        if unit and other and unit != other:
            return None
        unit = unit or other
        opened = re.search(r"(?<!右)开区间|不含两端|不含端点|不包含两端", title)
        left = ">" if opened or re.search(r"左开|不含下[界限]", title) else ">="
        right = "<" if opened or re.search(r"右开|不含上[界限]", title) else "<="
        bounds = [(left, Decimal(low)), (right, Decimal(high))]
    elif single := re.search(rf"{field}\s*{_OP}\s*({_NUMBER}){units}", title):
        name, op, number, unit = single.groups()
        bounds = [(_COMPARISONS.get(op, op), Decimal(number))]
        tail = title[single.end() :]
        if second := re.match(rf"(?:并且|且|并|同时|，)?\s*{_OP}\s*({_NUMBER}){units}", tail):
            op, number, other = second.groups()
            if unit and other and unit != other:
                return None
            unit = unit or other
            bounds.append((_COMPARISONS.get(op, op), Decimal(number)))
    else:
        return None
    if len(re.findall(rf"{_OP}\s*{_NUMBER}", title)) > (
        0 if interval or bracketed else len(bounds)
    ):
        return None
    money = r"(?:unit_)?price|价格|单价" if name in {"价格", "单价"} else r"amount|金额"
    if name in {"价格", "单价", "金额"}:
        pattern = rf"(?:(?:{money})_)?cents?" if unit == "分" else money
    else:
        pattern = {"工资": "salary|wage", "薪资": "salary|pay", "年龄": "age", "分数": "score"}.get(
            name, name.lower()
        )
    return pattern, sorted(bounds)


def _numeric_column(request, where, owner):
    """Require exactly the requested comparisons, on one field in the current SELECT."""
    pattern, expected = request
    columns, bounds = set(), []
    if between := re.fullmatch(rf"({_FIELD}) between ({_NUMBER}) and ({_NUMBER})", where):
        columns.add(between[1])
        bounds = [(">=", Decimal(between[2])), ("<=", Decimal(between[3]))]
    else:
        for term in where.split(" and "):
            if match := re.fullmatch(rf"({_FIELD}) *(>=|<=|<|>|=) *({_NUMBER})", term):
                column, op, value = match.groups()
            elif match := re.fullmatch(rf"({_NUMBER}) *(>=|<=|<|>|=) *({_FIELD})", term):
                value, op, column = match.groups()
                op = op.translate(str.maketrans("<>", "><"))
            else:
                return None
            columns.add(column.removeprefix(owner + "."))
            bounds.append((op, Decimal(value)))
    if len(columns) == 1 and sorted(bounds) == expected:
        name = columns.pop().removeprefix(owner + ".")
        if re.fullmatch(pattern, name):
            return name
    return None


def _scalar_matches(request, term, owner="", *, qualified=False):
    column = r"(?:status|state|状态)" if request[1] == "状态" else request[1].lower()
    prefix = re.escape(owner) + r"\." if owner else ""
    if prefix and not qualified:
        prefix = f"(?:{prefix})?"
    return re.fullmatch(rf"{prefix}{column} *= *'{re.escape(request[2])}'", term)


def _outputs(title):
    part = re.search(r"(?:返回|列出|输出|显示)\s*([^，。；]+)", title) or re.search(
        r"\d\s*[\])]\s*的([^，。；]+)", title
    )
    if not part:
        return set()
    # Explicit aggregate calls are checked as expressions by _bind_measures.
    fields = re.sub(
        r"\b(?:min|max|sum|avg|count)\s*\([^()]*\)", "", _SCALAR.sub("", part[1]).lower()
    )
    return set(re.findall(_IDENT, fields))


def _read_query(title, stmt, subject, numeric, scalar):
    sql = stmt.sql
    if not sql.startswith("select ") or " from " not in sql:
        return None
    projection, _, source = sql[7:].partition(" from ")
    table, _, where = source.partition(" where ")
    match = re.fullmatch(r"(\w+)(?: (?:as )?(\w+))?", table)
    if not match or (subject and not _contains(match[1], subject)):
        return None
    named = _table_name(title)
    if named and named != match[1]:
        return None
    owner = match[2] or match[1]
    distinct = projection.startswith("distinct ")
    deduplicate = re.search(r"去重|只计一次|只列一次", title) and not _KEEP_ROWS.search(title)
    columns = set()
    for expr in projection.removeprefix("distinct ").split(","):
        item = re.fullmatch(rf"(?:{owner}\.)?([^\W\d]\w*|\*)(?: (?:as )?\w+)?", expr.strip())
        if not item or item[1] in {"null", "true", "false"}:
            return None
        columns.add(item[1])
    checks = {"重复行处理": distinct == bool(deduplicate)}
    filters = _filter_checks(title, sql)
    checks.update(filters)
    if numeric:
        field = _numeric_column(numeric, where, owner)
        checks["筛选字段、数值与边界"] = field and not scalar
        if re.search(r"对应价格|及价格|和价格", title):
            checks["返回筛选使用的价格"] = field in columns
    elif scalar:
        checks["指定字段筛选"] = len(_SCALAR.findall(title)) == 1 and _scalar_matches(
            scalar, where, owner
        )
    elif not filters:
        # A read verb alone cannot establish an arbitrary business predicate.
        checks["查询条件与返回范围"] = False
    if re.search(r"证券代码|股票代码", title):
        checks["证券代码"] = any(
            re.fullmatch(r"symbol|ticker|(?:stock|security|instrument)_(?:symbol|code|ticker)", c)
            for c in columns
        )
    if outputs := _outputs(title):
        checks["返回字段"] = outputs == columns
    return stmt.cite([k for k, ok in checks.items() if not ok], "找到读取数据的查询")


def _projected(projection):
    """Only direct output expressions. A function in a nested SELECT or alias is not a metric."""
    for field in projection.split(","):
        m = _AGGREGATE.fullmatch(field.strip())
        if m and m[4] != "null" and (m[4] not in {"1", "*"} or m[2] == "count" and not m[3]):
            yield m


def _aggregate_names(metrics, function):
    names = set()
    for m in metrics:
        if m[2] == function:
            names.add(m[1].replace(" ", ""))
            if m[5]:
                names.add(m[5])
    return names


def _bind_measures(title, requested, metrics):
    """A matching function on the other measure cannot satisfy a mixed report."""
    functions = [f for f in requested if f != "count"] or ["sum"]
    named = re.findall(r"(min|max|avg|sum)\s*\(\s*([a-z][a-z0-9_]*)\s*\)", title.lower())
    if column := re.search(rf"({_IDENT})\s*(?:的)?(?:总和|合计)", title):
        named.append(("sum", column[1].lower()))
    if column := re.search(r"(?:的|字段)\s*([a-z][a-z0-9_]*)\s*(?:汇总|求和)", title.lower()):
        named.append(("sum", column[1]))
    if column := re.search(
        rf"(?:汇总|求和)(?:[^，。；]{{0,20}}的)?\s*({_IDENT})\s*(?=[，。；,]|$)", title
    ):
        named.append(("sum", column[1].lower()))
    if named:
        checks = {
            f"{f.upper()}({name})": any(m[2] == f and m[4].split(".")[-1] == name for m in metrics)
            for f, name in named
        }
        checks["各聚合函数对应的字段"] = set(functions) == {f for f, _ in named}
        return metrics, checks
    measures = {label: p for label, p in _MEASURES.items() if re.search(label, title)}
    if not measures:
        if len(functions) > 1:
            columns = [{m[4] for m in metrics if m[2] == f} for f in functions]
            if all(columns) and not set.intersection(*columns):
                return metrics, {"各聚合函数对应的字段": False}
        return metrics, {}
    pairs = []
    if len(measures) == 1:
        pairs = [(f, next(iter(measures))) for f in functions]
    else:
        for clause in re.split(r"[、，。；,;+和与及]", title):
            labels = [label for label in measures if re.search(label, clause)]
            if len(labels) == 1:
                pairs.extend(
                    (f, labels[0]) for f in functions if re.search(_METRICS[f], clause, re.I)
                )
    checks = {}
    if {label for _, label in pairs} != set(measures) or {f for f, _ in pairs} != set(functions):
        checks["各聚合函数对应的字段"] = False
    matched = [m for m in metrics if m[2] == "count"]
    for function, label in pairs:
        hits = [
            m
            for m in metrics
            if m[2] == function and re.fullmatch(measures[label], m[4].split(".")[-1])
        ]
        checks[f"{label.split('|')[0]}的 {function.upper()}"] = bool(hits)
        matched.extend(hits)
    return matched, checks


def _group_checks(title, fields):
    by = re.search(
        r"(?:按|[每各][个位台家名]?)(.+?)"
        r"(?:汇总|统计|聚合|分组|关联|状态|列出|同时|取|的|[，。]|$)",
        title,
    )
    checks = {}
    if by or re.search(r"分组|group by", title, re.I):
        checks["分组字段"] = bool(fields)
    target = by[1] if by else ""
    for name in re.findall(r"[a-z][a-z0-9_]*", target.lower()):
        checks[name] = re.search(rf"\b{name}\b", fields)
    for label, pattern in _DIMENSIONS.items():
        if by and re.search(label, by[0]):
            checks[label.split("|")[0]] = _contains(fields, pattern)
    if by and len(checks) > 1 and fields:
        # Extra keys can split a requested group. A bilingual name may describe
        # the same key twice, so check membership rather than counting labels.
        names = re.findall(_IDENT, target.lower())
        patterns = [p for label, p in _DIMENSIONS.items() if re.search(label, target)]
        checks["分组粒度"] = all(
            key in names or any(_contains(key, p) for p in patterns)
            for key in (field.strip().split(".")[-1] for field in fields.split(","))
        )
    return checks


def _filter_checks(title, sql):
    checks = {}
    where = sql.partition(" where ")[2].partition(" group by ")[0]
    terms = re.split(" and ", where) if not re.search(r"\bor\b|\bnot\b(?! null\b)", where) else []

    def matches(pattern):
        return any(re.fullmatch(r"(?:\w+\.)?" + pattern, term) for term in terms)

    if re.search(r"未归还|尚未还|未还书", title):
        checks["未归还筛选"] = matches(
            r"(?:returned_at|return_date|returned_on|return_time) is null"
        )
    if "已完成" in title:
        state = _SCALAR.search(title)
        if state and (
            re.fullmatch(r"(?:order_)?(?:status|state)|状态", state[1], re.I)
            or re.search(r"已完成(?:的)?(?:记录|数据|行|状态)?\s*[（(]\s*$", title[: state.start()])
        ):
            # The requirement may define a project-specific status code verbatim.
            name = r"(?:status|state|状态)" if state[1] == "状态" else state[1].lower()
            checks["状态筛选"] = matches(rf"{name} *= *'{re.escape(state[2])}'")
        else:
            checks["状态筛选"] = matches(r"(?:order_)?(?:status|state) *= *'(?:completed?|已完成)'")
    elif re.search(r"未取消|(?:排除|剔除|不含|去掉).*取消", title):
        checks["排除取消记录"] = matches(
            r"(?:(?:order_)?(?:status|state) *(?:<>|!=) *'(?:cancell?ed|已取消)'"
            r"|(?:is_)?cancell?ed *(?:= *(?:0|false)|is false)|cancell?ed_at is null)"
        )
    month = re.search(r"(\d{4})\s*年\s*(\d{1,2})\s*月", title)
    if month:
        year, number = map(int, month.groups())
        start = f"'{year:04}-{number:02}-01'"
        end = f"'{year + number // 12:04}-{number % 12 + 1:02}-01'"
        lower = {m[1] for t in terms if (m := re.fullmatch(rf"({_FIELD}) *>= *{start}", t))}
        upper = {m[1] for t in terms if (m := re.fullmatch(rf"({_FIELD}) *< *{end}", t))}
        checks["月份范围"] = 1 <= number <= 12 and bool(lower & upper)
    if checks:
        # The month window accounts for two terms, each other filter for one.
        checks["筛选范围"] = len(terms) == len(checks) + ("月份范围" in checks)
    return checks


def _column_rule(tables, refs, table, column):
    """Only an unambiguous inline declaration in this version can prove a column constraint."""
    if table not in tables:
        return ""
    stmt, body = tables[table]
    rules = [c.strip() for c in body.split(",") if c.strip().partition(" ")[0] == column]
    if len(rules) != 1:
        return ""
    if stmt not in refs:
        refs.append(stmt)
    # Text inside CHECK (e.g. x IS NOT NULL OR ...) is not a column constraint.
    return re.split(r"\bcheck *\(", rules[0], maxsplit=1)[0]


def _non_null(tables, refs, table, column):
    return re.search(r"\b(?:not null|primary key)\b", _column_rule(tables, refs, table, column))


def _single_table_checks(title, source, metrics, tables, refs, filters, pending):
    """Prove all-row and non-null counts separately. Additional predicates can remove rows."""
    scalar = _SCALAR.search(title)
    numeric = _numeric_request(title)
    filled = re.search(rf"({_IDENT})\s*(?:不为空|非空|不为\s*null)", title, re.I)
    all_rows = re.search(r"全部|所有|总数|为空|也要计入|包括没有", title)
    if not (scalar or numeric or filled or all_rows or _KEEP_ROWS.search(title)):
        return {}
    relation = re.split(r" (?:group by|having|order by|limit) ", source, maxsplit=1)[0]
    head, _, where = relation.partition(" where ")
    match = re.fullmatch(r"(\w+)(?: (?:as )?(\w+))?", head)
    if not match:
        return {"同表统计范围": False}
    table, owner = match[1], match[2] or match[1]
    checks = {"统计列来源": all("." not in m[4] or m[4].startswith(owner + ".") for m in metrics)}
    terms = where.split(" and ") if where else []
    # Only predicates required by the task can establish a column is non-null
    # for all intended rows. An extra IS NOT NULL can remove a whole group.
    guaranteed = set()
    if scalar:
        wanted = [t for t in terms if _scalar_matches(scalar, t, owner)]
        checks["指定字段与取值"] = len(wanted) == len(_SCALAR.findall(title)) == 1
        if checks["指定字段与取值"]:
            guaranteed.add(wanted[0].partition("=")[0].strip().split(".")[-1])
        terms = [t for t in terms if t not in wanted]
    if numeric:
        target = _numeric_column(numeric, " and ".join(terms), owner)
        checks["数值筛选范围"] = bool(target)
        if target:
            guaranteed.add(target)
        terms = []
    if filled:
        column = filled[1].lower()
        condition = rf"(?:{owner}\.)?{column} is not null"
        filtered = any(re.fullmatch(condition, t) for t in terms)
        terms = [t for t in terms if not re.fullmatch(condition, t)]
    else:
        filtered = False
    if terms and not scalar and not filled and filters:
        # The standard filter checks have validated the full range. Only a
        # comparison against a literal excludes NULL, not e.g. returned_at IS NULL.
        if all(filters.values()):
            for term in terms:
                match = re.fullmatch(rf"(?:{owner}\.)?(\w+) *(?:=|<>|!=|>=|<=|>|<) *'[\w-]+'", term)
                if match:
                    guaranteed.add(match[1])
        terms = []
    for term in terms:
        if not (m := re.fullmatch(rf"(?:{owner}\.)?(\w+) is not null", term)):
            checks["与要求一致的筛选范围"] = False
        elif m[1] not in guaranteed and not _non_null(tables, refs, table, m[1]):
            advice = (
                f"现有表定义无法证明 {table}.{m[1]} 非空，请去掉这项额外筛选"
                if table in tables
                else f"请补充同一版本中 {table}.{m[1]} 的非空约束，或去掉这项额外筛选"
            )
            pending.append(
                f"若分组内的 {m[1]} 全是空值，{m[1]} IS NOT NULL 会滤掉整个分组。{advice}"
            )
    counts = [m[4].split(".")[-1] for m in metrics if m[2] == "count"]
    for col in counts:
        if filled and not filtered:
            if col != column:
                checks["指定列的非空计数"] = False
        elif (
            col not in {"*", "1"}
            and col not in guaranteed
            and not _non_null(tables, refs, table, col)
        ):
            advice = (
                f"现有表定义无法证明 {table}.{col} 非空，请用 COUNT(*) 统计行数"
                if table in tables
                else f"请补充同一版本中 {table}.{col} 的非空约束，或用 COUNT(*) 统计行数"
            )
            pending.append(f"COUNT({col}) 会跳过空值，无法确认全部记录都被计入。{advice}")
    return checks


_RELATION = r"(\w+)(?: (?:as )?(\w+))?"
_LINK = r"(\w+\.\w+ *= *\w+\.\w+)"
_REQUESTED_LINK = re.compile(
    rf"({_IDENT}\.{_IDENT})\s*(?:关联|引用|对应|连接)\s*({_IDENT}\.{_IDENT})"
)


def _linked_keys(title, tables, refs, parent, child, equality, pending):
    """Verify the precise parent key and child reference, not just similar-looking IDs."""
    p, c = parent[1] or parent[0], child[1] or child[0]
    left, right = re.split(" *= *", equality)
    if left.startswith(c + "."):
        left, right = right, left
    if p == c or not left.startswith(p + ".") or not right.startswith(c + "."):
        return None
    pk, fk = left.split(".")[1], right.split(".")[1]
    link = re.search(rf"按\s*({_IDENT})\s*关联\s*({_IDENT})\s*(?:和|与)\s*({_IDENT})", title)
    if link and (
        link[1].lower() != pk or {link[2].lower(), link[3].lower()} != {parent[0], child[0]}
    ):
        return None
    for label, pattern in _RELATED_SUBJECTS.items():
        if label in title and not _contains(child[0], pattern):
            return None
    needed = []
    if not re.search(r"\bprimary key\b", _column_rule(tables, refs, parent[0], pk)):
        needed.append(f"{parent[0]}.{pk} 是否有主键约束保证唯一")
    if not re.search(
        rf"\breferences {parent[0]} *\( *{pk} *\)", _column_rule(tables, refs, child[0], fk)
    ):
        needed.append(f"{child[0]}.{fk} 是否有指向 {parent[0]}.{pk} 的外键")
    if needed:
        pending.append("请补充同一版本的表结构，核对 " + "，以及 ".join(needed))
    return left, right


def _counts_zero(title, sql, fields, metrics, tables, refs, pending):
    # COUNT(*) also counts the synthetic row. Count a key on the nullable side.
    source = sql.partition(" from ")[2].partition(" group by ")[0]
    join = re.fullmatch(
        rf"{_RELATION} left (?:outer )?join {_RELATION} on {_LINK}(?: and (.+))?", source
    )
    if not join or " having " in sql:
        return False
    parent, child = join[2] or join[1], join[4] or join[3]
    scalar = _SCALAR.search(title)
    if scalar or join[1] in tables or join[3] in tables:
        keys = _linked_keys(
            title, tables, refs, join.group(1, 2), join.group(3, 4), join[5], pending
        )
        if not keys:
            return False
        left, right = keys
    else:
        left, right = re.split(" *= *", join[5])
        if left.startswith(child + "."):
            left, right = right, left
    groups = {field.strip() for field in fields.split(",")}
    if (
        parent == child
        or not left.startswith(parent + ".")
        or not right.startswith(child + ".")
        or left not in groups
        or not all(re.fullmatch(rf"{re.escape(parent)}\.\w+", col) for col in groups)
    ):
        return False
    pk = left.split(".")[1]
    if join[1] in tables and any(
        not _column_rule(tables, refs, join[1], col.split(".")[1]) for col in groups
    ):
        return False
    if groups != {left} and not re.search(
        r"\bprimary key\b", _column_rule(tables, refs, join[1], pk)
    ):
        pending.append(f"请核对 {join[1]}.{pk} 的主键约束，避免其他分组列拆分同一对象")
    link = _REQUESTED_LINK.search(title.lower())
    if link:
        actual = {f"{join[1]}.{pk}", f"{join[3]}.{right.split('.')[1]}"}
        projection = sql[7:].partition(" from ")[0]
        if (
            actual != set(link.groups())
            or not re.fullmatch(
                rf"{re.escape(left)} *, *count *\( *\w+\.\w+ *\)(?: (?:as )?\w+)?", projection
            )
            or not re.search(rf"每(?:个|位|家)?[^，。；]*?{re.escape(join[1])}\s*的", title, re.I)
        ):
            return False
    # A successful equality match guarantees the child join column is
    # non-null. A required equality on that side has the same property.
    guaranteed = {right}
    if scalar:
        projection = sql[7:].partition(" from ")[0]
        if not re.fullmatch(rf"{re.escape(left)} *, *count *\(.+\)(?: (?:as )?\w+)?", projection):
            return False
        case = re.search(r"count *\( *case when (.+?) then 1 end *\)", projection)
        condition = case[1] if case else join[6]
        if not condition or not _scalar_matches(scalar, condition, child, qualified=True):
            return False
        status = condition.partition("=")[0].strip()
        if join[3] in tables and not _column_rule(tables, refs, join[3], status.split(".")[1]):
            return False
        guaranteed.add(status)
        if case:
            if pending:
                pending.insert(0, "LEFT JOIN 保留未匹配行，CASE 只计入符合条件的记录")
            return not join[6]
    elif join[6]:
        return False
    for m in metrics:
        if m[2] != "count" or not m[4].startswith(child + ".") or m[3]:
            continue
        column = m[4].split(".")[1]
        # A task can explicitly state the non-null premise. An actual schema,
        # if present, must substantiate it for the same table and column.
        premise = (
            link
            and join[3] not in tables
            and re.search(
                rf"(?<![a-z0-9_.]){join[3]}\.{column}\s*(?:非空|不为空|not null)", title, re.I
            )
        )
        if m[4] not in guaranteed and not premise and not _non_null(tables, refs, join[3], column):
            pending.append(
                f"COUNT({m[4]}) 会漏掉计数列为空的匹配行。请核对 {join[3]}.{column} "
                f"的非空约束，或改用 COUNT({right}) 统计匹配行"
            )
        if pending:
            pending.insert(0, "LEFT JOIN 保留未匹配行")
        return True
    return False


def _once_per_key(title, stmt, subject, tables, refs, pending):
    """A semijoin preserves each parent. DISTINCT on the measure does not."""
    projection, _, source = stmt.sql[7:].partition(" from ")
    metric = _AGGREGATE.fullmatch(projection)
    if not metric or metric[2] != "sum" or metric[3]:
        return False
    _, checks = _bind_measures(title, ["sum"], [metric])
    if not checks or not all(checks.values()):
        return False
    exists = re.fullmatch(
        rf"{_RELATION} where exists *\( *select (?:1|\*) from {_RELATION}"
        rf" where {_LINK} and (.+) *\)",
        source,
    )
    distinct_key = None
    if exists:
        parent, child = exists.group(1, 2), exists.group(3, 4)
        link, condition = exists[5], exists[6].strip()
    else:
        join = re.fullmatch(
            rf"{_RELATION} (?:inner )?join \( *select distinct (\w+) from (\w+) where (.+?) *\)"
            rf" (?:as )?(\w+) on {_LINK}",
            source,
        )
        if not join:
            return False
        distinct_key = join[3]
        parent, child = join.group(1, 2), join.group(4, 6)
        link, condition = join[7], join[5]
    if subject and not _contains(parent[0], subject):
        return False
    keys = _linked_keys(title, tables, refs, parent, child, link, pending)
    if not keys or (distinct_key and distinct_key != keys[1].split(".")[1]):
        return False
    unit = re.search(rf"(?:每个?|同一)\s*({_IDENT})\s*只(?:计|算)一次", title)
    if unit and unit[1].lower() != keys[0].split(".")[1]:
        return False
    alias = parent[1] or parent[0]
    if not metric[4].startswith(alias + "."):
        return False
    if parent[0] in tables and not _column_rule(tables, refs, parent[0], metric[4].split(".")[1]):
        return False
    scalar = _SCALAR.search(title)
    owner = (child[1] or child[0]) if exists else child[0]
    if pending:
        method = "使用 EXISTS" if exists else "先用 DISTINCT 去重再关联"
        pending.insert(0, f"{method}，可避免因子表多次匹配而重复求和")
    return bool(
        scalar
        and len(_SCALAR.findall(title)) == 1
        and not _numeric_request(title)
        and _scalar_matches(scalar, condition, owner, qualified=bool(exists))
        and (
            child[0] not in tables
            or _column_rule(tables, refs, child[0], condition.split("=")[0].strip().split(".")[-1])
        )
    )


_DIGITS = "零一二三四五六七八九"
_QUANTITY = rf"\d+|[{_DIGITS}]?十[{_DIGITS}]?|[{_DIGITS}]"
_TOP_ROWS = re.compile(
    rf"({_IDENT})\s*(最高|最低|最大|最小)的?\s*({_QUANTITY})\s*条(?:记录)?的?"
    rf"(?:编号|标识|代码)?\s*({_IDENT})"
)


def _quantity(value):
    if "十" in value:
        tens, _, units = value.partition("十")
        return str(_DIGITS.index(tens or "一") * 10 + _DIGITS.index(units or "零"))
    return str(_DIGITS.index(value)) if value in _DIGITS else value


def _count_limit(title):
    limit = re.search(
        rf"({'|'.join(_LIMITS)})\s*({_QUANTITY})\s*[条次笔人本个]", title.replace("两", "二")
    )
    if limit:
        return _LIMITS[limit[1]], _quantity(limit[2])
    return None


def _ordered_rows(title, request, stmt, tables):
    """Take N rows in the requested order, distinct from a scalar MIN/MAX."""
    query = re.fullmatch(rf"select (.+?) from {_RELATION} order by (.+?) limit (\d+)", stmt.sql)
    if not query or query[2] != _table_name(title):
        return None
    projection, table, alias, ordering, limit = query.groups()
    owner = alias or table
    measure, extreme, quantity, output = request.groups()
    primary = "desc" if extreme in {"最高", "最大"} else "asc"
    tie = re.search(rf"(?:相同|并列|相等)时?按\s*({_IDENT})\s*(升序|降序)", title.lower())
    wanted = [(measure, primary)]
    if tie:
        wanted.append((tie[1], "asc" if tie[2] == "升序" else "desc"))
    actual = []
    for term in ordering.split(","):
        match = re.fullmatch(rf"(?:{owner}\.)?(\w+)(?: (asc|desc))?", term.strip())
        if not match:
            return None
        actual.append((match[1], match[2] or "asc"))
    checks = {
        "返回字段": re.fullmatch(rf"(?:{owner}\.)?{output}(?: (?:as )?{output})?", projection),
        "排序字段与同值顺序": actual == wanted and (tie or not re.search(r"相同|并列|相等", title)),
        "记录条数": limit == _quantity(quantity),
        "筛选范围": not (
            _SCALAR.search(title) or _numeric_request(title) or _filter_checks(title, stmt.sql)
        ),
    }
    refs = []
    if table in tables:
        checks["排序列非空"] = _non_null(tables, refs, table, measure)
    else:
        checks["排序列非空"] = re.search(
            rf"(?<![a-z0-9_.]){measure}\s*(?:非空|不为空|not null)", title, re.I
        )
    main = stmt.cite([k for k, ok in checks.items() if not ok], "找到按字段排序取前几条记录的查询")
    return [main, *(replace(s.cite([], "核对排序列非空约束"), strength="medium") for s in refs)]


def _sort_names(prefix, metrics, requested):
    """Resolve the clause immediately before the direction to one projected expression."""
    target = re.split(r"[，。；,;]|按(?:照)?|根据", prefix)[-1].strip().lower()
    functions = [f for f in requested if re.search(_METRICS[f], target)] or requested
    candidates = [m for m in metrics if not functions or m[2] in functions]
    if _AGGREGATE.fullmatch(target):
        candidates = [m for m in candidates if m[1].replace(" ", "") == target.replace(" ", "")]
    else:
        for label, pattern in _MEASURES.items():
            if re.search(label, target):
                candidates = [m for m in candidates if re.fullmatch(pattern, m[4].split(".")[-1])]
    expressions = {m[1].replace(" ", "") for m in candidates}
    if len(expressions) != 1:
        return set()
    aliases = {m[5] for m in candidates if m[5]}
    conflicts = {m[5] for m in metrics if m[1].replace(" ", "") not in expressions}
    return expressions | (aliases - conflicts)


def _result_constraints(title, sql, metrics, requested, threshold):
    checks = {}
    if threshold:
        having = sql.partition(" having ")[2].partition(" order by ")[0].partition(" limit ")[0]
        bound = re.fullmatch(r"([^<>=]+) *(>=|<=|>|<|=) *(\d+)", having)
        counts = _aggregate_names(metrics, "count") or {"count(*)", "count(1)"}
        checks["分组计数门槛"] = (
            " group by " in sql
            and bound
            and bound[1].replace(" ", "") in counts
            and (bound[2], bound[3]) == threshold
        )
    order = re.search(r"降序|从高到低|从大到小|升序|从低到高|从小到大", title)
    if order:
        field = sql.partition(" order by ")[2].partition(" limit ")[0].split(",")[0].strip()
        sort = re.fullmatch(r"(.+?)(?: (desc|asc))?", field)
        direction = "desc" if order[0] in {"降序", "从高到低", "从大到小"} else "asc"
        names = _sort_names(title[: order.start()], metrics, requested)
        checks["聚合值排序"] = (
            sort and (sort[2] or "asc") == direction and sort[1].replace(" ", "") in names
        )
    return checks


def _statistics_evidence(stmt, missing, refs, pending):
    # A structural mismatch needs a query change, not merely a schema attachment.
    main = stmt.cite(missing, "找到业务统计查询", pending=() if missing else pending)
    citations = [
        replace(s.cite([], "表定义用于核对关联键或非空约束"), strength="medium")
        for s in refs
        if not missing and not pending
    ]
    return [main, *citations]


def _aggregation(title, stmt, subject, requested, threshold, definitions):
    sql = stmt.sql
    refs = []
    pending = []
    projection, _, source = sql.removeprefix("select ").partition(" from ")
    if not sql.startswith("select ") or not source:
        return None
    if re.search(r"只计一次|只算一次", title) and re.search(r"至少有?\s*[一1]\s*[次条]", title):
        if requested != ["sum"] or not _AGGREGATE.fullmatch(projection):
            return None
        complete = _once_per_key(title, stmt, subject, definitions, refs, pending)
        return _statistics_evidence(
            stmt, [] if complete else ["按关联条件每个主键只汇总一次"], refs, pending
        )
    if re.search(r"\bselect\b", sql[7:]):
        return None
    tables = source.partition(" where ")[0].partition(" group by ")[0]
    named = _table_name(title)
    if named and tables.split()[0] != named:
        return None
    table_names = re.findall(r"(?:^| join )(\w+)", tables)
    subject_mismatch = bool(subject) and not any(
        _contains(table, subject) for table in table_names
    )
    metrics = list(_projected(projection))
    zero = _ZERO_COUNT.search(title)
    if zero and not metrics and _SCALAR.search(title):
        # Treat conditional COUNT as a candidate only. Its full CASE and join
        # predicate are checked against the original SQL by _counts_zero.
        metrics = list(_projected(re.sub(r"case when .+? then 1 end", "1", projection)))
    group = re.search(r"\bgroup by (.+?)(?: order by | limit | having |$)", sql)
    if not metrics and not group:
        return None
    fields = group[1] if group else ""
    # In "每个…<table> 的编号…", the name denotes a table, not a GROUP BY
    # expression. _counts_zero resolves the explicitly stated join through aliases.
    dimensions = (
        {"分组字段": bool(fields)}
        if zero and _REQUESTED_LINK.search(title)
        else _group_checks(title, fields)
    )
    metrics, bindings = _bind_measures(title, requested, metrics)
    constraints = _result_constraints(title, sql, metrics, requested, threshold)
    conditions = {"聚合函数": bool(metrics or constraints.get("分组计数门槛")), **dimensions}
    for function in requested:
        conditions[function.upper()] = any(m[2] == function for m in metrics)
    # No requested operation or dimension in this query. A coincidental GROUP BY
    # cannot establish even part of the requirement.
    if (
        requested
        and not subject
        and not any(m[2] in requested for m in metrics)
        and not any(ok for name, ok in dimensions.items() if name != "分组字段")
    ):
        return None
    conditions.update(bindings)
    filters = _filter_checks(title, sql)
    conditions.update(filters)
    if zero:
        conditions["保留零计数组与关联条件"] = _counts_zero(
            title, sql, fields, metrics, definitions, refs, pending
        )
    else:
        conditions.update(
            _single_table_checks(title, source, metrics, definitions, refs, filters, pending)
        )
    conditions.update(constraints)
    projected = {c.strip().split(".")[-1] for c in projection.split(",")}
    if outputs := _outputs(title):
        conditions["返回指定字段"] = outputs <= projected
    if output := re.search(r"(?:返回|列出|输出)([^，。；]+)", title):
        for label, pattern in _DIMENSIONS.items():
            if re.search(label, output[1]) and _contains(fields, pattern):
                conditions["返回" + label.split("|")[0]] = any(
                    key.strip().split(".")[-1] in projected and _contains(key, pattern)
                    for key in fields.split(",")
                )
    if re.search(r"\b(?:limit|offset|union|except|intersect)\b", sql) or (
        " having " in sql and not threshold
    ):
        conditions["完整统计范围"] = False
    distinct = [m for m in metrics if m[3] and (not requested or m[2] in requested)]
    if _KEEP_ROWS.search(title):
        conditions["重复记录逐条计入"] = not distinct
    elif re.search(r"去重|重复|只计一次", title):
        if re.search(r"(?:同一|每(?:笔|个)?).{1,10}只计一次", title):
            # The unit is a business key. DISTINCT on a value like amount loses
            # different entities with equal values.
            unit = title.split("只计一次")[0].split("同一")[-1]
            keys = [p for label, p in _DIMENSIONS.items() if re.search(label, unit)]
            conditions["按指定对象去重"] = bool(keys) and any(
                m[2] == "count" and _contains(m[4].split(".")[-1], keys[-1]) for m in distinct
            )
        else:
            conditions["去重"] = bool(distinct)
    elif distinct:
        conditions["保留全部记录"] = False
    if re.search(r"空值|缺失", title) and not re.search(r"包含|包括|也要计入", title):
        conditions["空值处理"] = re.search(r"coalesce *\(|ifnull *\(|is (not )?null\b", sql)
    if "未签到" in title:
        conditions["未签到记录"] = "left join " in sql or "not exists" in sql
    missing = [key for key, ok in conditions.items() if not ok]
    if subject_mismatch:
        money = "金额|销售额|总额"
        monetary = bool(re.search(money, title)) and any(
            metric[2] == "sum"
            and re.fullmatch(_MEASURES[money], metric[4].split(".")[-1])
            for metric in metrics
        )
        requested_dimensions = {
            name: ok for name, ok in dimensions.items() if name != "分组字段"
        }
        if not monetary or (requested_dimensions and not any(requested_dimensions.values())):
            return None
        term = re.search(subject, title, re.I)
        subject_label = term[0] if term else subject
        uncertainty = (
            f"查询表 {'、'.join(dict.fromkeys(table_names))} 与要求中的“{subject_label}”"
            "对应关系尚未确认"
        )
        if missing:
            missing.append(uncertainty)
        else:
            pending.append(uncertainty)
    return _statistics_evidence(stmt, missing, refs, pending)


def _latest(title, stmt, subject):
    """Bind one ROW_NUMBER expression to its own outer query and rank predicate."""
    sql = stmt.sql
    if cte := re.match(r"with (\w+) as \( *select ", sql):
        inner, _, outer = sql[cte.end() :].partition(") select ")
        output, _, tail = outer.partition(f" from {cte[1]} ")
    elif sql.startswith("select ") and " from (select " in sql:
        output, _, subquery = sql[7:].partition(" from (select ")
        inner, _, tail = subquery.rpartition(") ")
    else:
        return None
    projection, _, source = inner.partition(" from ")
    window = re.search(
        r"(?:^|, *)row_number *\( *\) over *\( *partition by ([^()]+?) order by ([^()]+?) *\)"
        r" (?:as )?(\w+)(?:,|$)",
        projection,
    )
    if not window or not source or (subject and not _contains(source.split()[0], subject)):
        return None
    ordering = [s.strip() for s in window[2].split(",")]
    checks = _group_checks(title, window[1])
    keys = {key.strip().split(".")[-1] for key in window[1].split(",")}
    columns = {column.strip().split(".")[-1] for column in output.split(",")}
    checks["分组列与查询结果关联"] = "*" in columns or keys <= columns
    checks["时间降序"] = re.fullmatch(rf"{_FIELD} desc", ordering[0]) and _contains(
        ordering[0], "at|on|date|time|timestamp|ts|日期|时间"
    )
    if re.search(r"并列|相同|相等|同一时间", title):
        direction = "asc" if re.search(r"最小|升序", title) else "desc"
        checks["同一时间的编号排序"] = (
            len(ordering) > 1
            and re.fullmatch(rf"{_FIELD} {direction}", ordering[1])
            and _contains(ordering[1], "id|no|number|编号")
        )
    checks["仅取每组首行"] = bool(output) and re.fullmatch(
        rf"(?:(?:as )?\w+ )?where (?:\w+\.)?{window[3]} *= *1", tail
    )
    return stmt.cite([key for key, ok in checks.items() if not ok], "找到分组编号查询")


def _reopen_test(trees, endpoint):
    for file, tree in trees:
        for fn in ast.walk(tree):
            if not isinstance(fn, ast.FunctionDef | ast.AsyncFunctionDef) or not fn.name.startswith(
                "test_"
            ):
                continue
            for route, facts, line in _checks(fn):
                if route == endpoint and "重建" in facts:
                    return anchor(
                        file,
                        "SQL",
                        "sql_query",
                        line,
                        line,
                        "medium",
                        "有重建应用后重发请求并检查冲突的断言，未核对执行结果。",
                    )
    return None


def _storage_and_read(title, statements, trees, subject):
    """Keep the schema, INSERT and SELECT on one table; never infer a successful write."""
    reachable = {
        node for file, _ in trees for fn, _, _ in _functions(file)
        for node in _body(fn) if isinstance(node, ast.Call)
    }
    statements = [
        s for s in statements if s.file.path.lower().endswith(".sql") or s.call in reachable
    ]
    definitions = [(m[1], s, m[2]) for s in statements if (m := _SCHEMA.fullmatch(s.sql))]
    tables = _visible_tables(definitions, statements, trees)
    named = _table_name(title)
    options = []
    for write in statements:
        insert = re.fullmatch(r"insert into (\w+) *\(([\w, ]+)\) *values *\(([?, ]+)\)", write.sql)
        if not insert or not write.call or len(write.call.args) != 2:
            continue
        table = insert[1]
        if (subject and not _contains(table, subject)) or (named and table != named):
            continue
        columns = tuple(c.strip() for c in insert[2].split(","))
        values = write.call.args[1]
        if (
            not isinstance(values, ast.Tuple | ast.List)
            or len(columns) != len(set(columns)) or len(columns) != len(values.elts)
            or [v.strip() for v in insert[3].split(",")] != ["?"] * len(columns)
        ):
            continue
        read = next((
            s for s in statements
            if re.match(rf"select [\w, .*]+ from {re.escape(table)}(?: |$)", s.sql)
            and _read_query(title, s, subject, None, None)
        ), None)
        schema = tables.get(table)
        missing = []
        found = ["参数化写入"]
        if read:
            found.append("同表查询")
        else:
            missing.append("对应表的查询")
        key = schema.keys.get(tuple(sorted(columns))) if schema else None
        if (
            key and len(columns) >= 2
            and all(re.search(r"\bnot null\b", schema.columns.get(c, "")) for c in columns)
        ):
            found.append("写入字段的非空联合唯一约束")
        else:
            missing.append("对应写入字段的非空联合唯一约束")
        pending = [] if write.commit else ["写入是否成功提交需结合运行记录核实"]
        evidence = [write.cite(missing, "找到" + "、".join(found), pending=pending)]
        if schema:
            definition = (key or schema.stmt).cite([], "找到对应表的定义")
            evidence.append(replace(definition, strength="medium"))
        if read:
            query = read.cite([], "找到同表查询语句")
            if len(evidence) == 2:
                # Use the reserved retrieval slot instead of increasing the direct quota.
                query = replace(query, evidence_type="retrieved_context", strength="low")
            evidence.append(query)
        options.append((len(missing), evidence))
    return min(options, key=lambda row: row[0])[1] if options else []


def assess_sql(
    title: str, files: list[ProjectFileSnapshot], detected: list[CodeEvidence]
) -> list[CodeEvidence] | None:
    """Evaluate one portfolio version. None preserves generic detector behavior."""
    latest = re.search(r"最新|最近一条", title) and re.search(r"按|每|分组", title)
    requested = [key for key, pattern in _METRICS.items() if re.search(pattern, title, re.I)]
    # A requested entity count (e.g. "返回部门和工单数") needs COUNT, even if
    # the prompt never uses the literal words 数量 or 总数.
    if not requested and re.search(
        r"(?:统计|返回|列出|输出)[^，。；]{1,40}(?<![读参数函数数据导指变])"
        r"数(?=[，。；、和与及并]|$)",
        title,
    ):
        requested.append("count")
    if (
        "sum" in requested
        and "count" in requested
        and not re.search(r"记录数|总数|计数|次数|人数|笔数|条数|\bcount\b", title, re.I)
    ):
        requested.remove("count")
    threshold = _count_limit(title)
    aggregate = (
        threshold
        or _ZERO_COUNT.search(title)
        or re.search(r"分组|汇总|聚合|统计|group by", title, re.I)
    )
    numeric = _numeric_request(title)
    scalar = _SCALAR.search(title)
    read = (
        numeric
        or scalar
        or re.search(
            r"查询(?!优化)|查找|读表|读取|查出|筛选|筛出|选出|列出|检索|返回|显示|输出|\bselect\b|\bwhere\b",
            title,
            re.I,
        )
    )
    schema = re.search(r"建表|(?:创建|设计|定义|建立).{0,15}表|create\s+table", title, re.I)
    if not read:
        schema = schema or re.search(r"数据表|关系表|表结构", title)
    persist = re.search(r"持久|写入|落库|入库|提交事务", title)
    signup = re.search(r"报名|活动.{0,8}注册|sign_?up|enrol", title, re.I)
    prevent_duplicate = re.search(r"重复|唯一|防重|去重", title)
    if signup and prevent_duplicate and not (read or aggregate or requested):
        schema = True
    if not (latest or requested or aggregate or schema or persist or read):
        return None
    subject = next((pattern for label, pattern in _SUBJECTS if re.search(label, title, re.I)), None)
    trees = [
        (f, tree)
        for f in files
        if f.path.lower().endswith(".py") and (tree := _parsed_python(f.content)) is not None
    ]
    statements = [s for f in files if f.path.lower().endswith(".sql") for s in _sql_files(f)]
    statements.extend(
        s for f, tree in trees if "execute" in f.content for s in _python_sql(f, tree)
    )
    if (
        read and re.search(r"唯一|防重|防止重复|重复.{0,12}约束", title)
        and (persist or "保存" in title)
        and not (latest or aggregate or requested or numeric or scalar or signup)
    ):
        return _storage_and_read(title, statements, trees, subject)
    if read and not (latest or aggregate or requested or persist):
        reads = [
            hit
            for stmt in statements
            if (hit := _read_query(title, stmt, subject, numeric, scalar))
        ]
        return sorted(reads, key=lambda h: h.strength != "high")[:3]
    top_rows = _TOP_ROWS.search(title.lower().replace("两", "二")) if read else None
    if latest or aggregate or (requested and not (persist or schema)):
        definitions = {}
        for s in statements:
            if m := _SCHEMA.fullmatch(s.sql):
                definitions[m[1]] = (s, m[2]) if m[1] not in definitions else None
        definitions = {t: rule for t, rule in definitions.items() if rule}
        hits = []
        for stmt in statements:
            if top_rows and not aggregate:
                rows = _ordered_rows(title, top_rows, stmt, definitions)
                if rows:
                    hits.append(rows)
            elif latest:
                hit = _latest(title, stmt, subject)
                if hit:
                    hits.append([hit])
            else:
                group = _aggregation(title, stmt, subject, requested, threshold, definitions)
                if group:
                    hits.append(group)
        hits.sort(key=lambda group: group[0].strength != "high")
        return [h for group in hits for h in group][:3]

    definitions = [(m[1], s, m[2]) for s in statements if (m := _SCHEMA.fullmatch(s.sql))]
    if signup and schema and (prevent_duplicate or persist):
        return assess_signup(
            title,
            _table_name(title),
            definitions,
            statements,
            trees,
            unique=bool(prevent_duplicate),
            persist=bool(persist),
        )
    tables = {name: (stmt, body) for name, stmt, body in definitions}
    writes = [
        (m[1], s)
        for s in statements
        if (m := _INSERT.match(s.sql)) and s.file.path.lower().endswith(".py")
    ]
    if subject:
        writes = [(t, s) for t, s in writes if _contains(t, subject)]
    writes.sort(key=lambda pair: pair[1].commit is None)
    if not schema:
        if not writes:
            return []
        _, write = writes[0]
        missing = [] if write.commit else ["同一持久连接上的事务提交"]
        if "接口" in title and not write.route:
            missing.append("接口调用关系")
        if "用户" in title and not _contains(
            write.params + " " + write.sql, _DIMENSIONS["用户|学员"]
        ):
            missing.append("用户标识")
        if "活动" in title and not _contains(write.params + " " + write.sql, _DIMENSIONS["活动"]):
            missing.append("活动标识")
        test = None
        if re.search(r"重新打开|重启|重建", title):
            test = _reopen_test(trees, write.route)
            if not test:
                missing.append("重新打开后的验证")
        return [write.cite(missing, "找到数据库写入调用")] + ([test] if test else [])

    results = []
    named_table = _table_name(title)
    for table, (stmt, body) in tables.items():
        if named_table and table != named_table:
            continue
        if subject and not _contains(table, subject):
            continue
        missing = []
        refs = []
        if "关系" in title or "关联" in title:
            parent = next(
                (
                    p
                    for p in re.findall(r"\breferences +(\w+)", body)
                    if p != table
                    and p in tables
                    and ("活动" not in title or _contains(p, "events?|activity|activities"))
                ),
                None,
            )
            if parent:
                refs.append(tables[parent][0].cite([], "找到关联表定义"))
            else:
                missing.append("关联表与外键")
        if re.search(r"重复|唯一|防重", title):
            keys = re.findall(r"(?:primary key|unique) *\(([^)]+)\)", body)
            if not any(
                "," in k
                and ("活动" not in title or _contains(k, "event|activity"))
                and ("报名" not in title or _contains(k, "user|member|student|participant|account"))
                for k in keys
            ):
                missing.append("业务联合唯一约束")
        if persist:
            write = next((s for t, s in writes if t == table and s.commit), None)
            if write:
                refs.insert(0, write.cite([], "找到对应表的写入与提交"))
            else:
                missing.append("对应表的写入与提交")
        if "事务" in title:
            missing.append("事务失败回滚验证")
        main = stmt.cite(missing, "找到相关表定义")
        results.append([main, *(replace(ref, strength="medium") for ref in refs)])
    return min(results, key=lambda r: r[0].strength != "high", default=[])
