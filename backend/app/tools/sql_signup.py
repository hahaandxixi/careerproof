"""Static proof for signup tables, their event/member key and one committed INSERT.

Only inspect syntax. Ambiguous DDL, value expressions and control flow stay pending.
"""

from __future__ import annotations

import ast
import re
from collections import Counter, defaultdict
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from app.tools.condition_evidence import anchor

if TYPE_CHECKING:
    from app.tools.sql_conditions import Statement

_EVENT = re.compile(r"(?:event|activity|campaign|活动)(?:_?(?:id|no|key|编号))?|eid")
_PERSON = re.compile(
    r"(?:user|participant|member|student|account|attendee|用户|学员)(?:_?(?:id|no|key|code|编号))?|uid"
)
_SIGNUP = re.compile(r"(?:^|_)(?:registrations?|sign_?ups?|enroll?ments?|entries|报名)(?:_|$)")
_ACTION = re.compile(r"(?:^|_)(?:register|sign_?up|enroll?|报名)(?:_|$)")
_PARENT = re.compile(r"(?:^|_)(?:events?|activity|activities|campaigns?|活动)(?:_|$)")
_KEY = re.compile(r"(?:unique|primary key) *\(([^()]+)\)")
_INDEX = re.compile(r"create unique index (?:if not exists )?(\w+) on (\w+) *\(([^()]+)\)")
_REFERENCE = re.compile(r"\breferences (\w+) *\( *(\w+) *\)")
_INSERT = re.compile(
    r"insert into (\w+) *(?:\(([^()]+)\) *)?values *\(([^()]+)\)"
    r"(?: on conflict *\(([^()]+)\) do nothing)?"
)


def _clauses(body):
    """Separate column declarations from constraints without splitting key lists."""
    start = depth = 0
    for i, char in enumerate(body + ","):
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
        elif char == "," and not depth:
            yield re.sub(r"^constraint \w+ ", "", body[start:i].strip())
            start = i + 1


def _names(text):
    return tuple(c.strip() for c in text.split(","))


@dataclass
class _Table:
    stmt: Statement
    columns: dict[str, str]
    keys: dict[tuple[str, ...], Statement]
    links: dict[str, tuple[str, str]]


def _table(stmt, body):
    table = _Table(stmt, {}, {}, {})
    for clause in _clauses(body):
        if key := _KEY.fullmatch(clause):
            table.keys[tuple(sorted(_names(key[1])))] = stmt
        elif fk := re.match(r"foreign key *\( *(\w+) *\) ", clause):
            if ref := _REFERENCE.match(clause, fk.end()):
                table.links[fk[1]] = ref.groups()
        elif not clause.startswith(("check", "foreign key", "primary key", "unique")):
            column, _, rule = clause.partition(" ")
            if column in table.columns or not re.fullmatch(r"\w+", column):
                return None
            # A predicate inside CHECK(...) is not a NOT NULL declaration.
            rule = re.split(r"\bcheck *\(", rule, maxsplit=1)[0]
            table.columns[column] = rule
            if ref := _REFERENCE.search(rule):
                table.links[column] = ref.groups()
            if re.search(r"\b(?:primary key|unique)\b", rule):
                table.keys[(column,)] = stmt
    return table


def _tables(definitions, statements, trees):
    # Only direct schema calls count. In particular, don't borrow a unique index
    # hidden in a dead branch of unrelated Python.
    schema_calls = set()
    for _, tree in trees:
        for scope in (tree, *(f for f in tree.body if isinstance(f, ast.FunctionDef))):
            for stmt in scope.body:
                if isinstance(stmt, ast.Return | ast.Raise | ast.If | ast.Try | ast.While):
                    break
                if call := _call(stmt):
                    schema_calls.add(call)

    def visible(stmt):
        return stmt.file.path.lower().endswith(".sql") or stmt.call in schema_calls

    counts = Counter(name for name, _, _ in definitions)
    tables = {}
    for name, stmt, body in definitions:
        if counts[name] == 1 and visible(stmt) and (table := _table(stmt, body)):
            tables[name] = table
    indexes = Counter()
    for stmt in statements:
        if change := re.match(r"(?:alter|drop) table (?:if exists )?(\w+)", stmt.sql):
            tables.pop(change[1], None)
        if index := re.match(
            r"(?:create (?:unique )?|drop )index (?:if (?:not )?exists )?(\w+)", stmt.sql
        ):
            indexes[index[1]] += 1
    for stmt in statements:
        if (
            (m := _INDEX.fullmatch(stmt.sql))
            and m[2] in tables
            and indexes[m[1]] == 1
            and visible(stmt)
        ):
            names = [re.sub(r" (?:asc|desc)$", "", c) for c in _names(m[3])]
            tables[m[2]].keys[tuple(sorted(names))] = stmt
    return tables


def _role(name):
    if _EVENT.fullmatch(name.lower()):
        return "event"
    if _PERSON.fullmatch(name.lower()):
        return "user"
    return None


def _pair(table):
    events = [c for c in table.columns if _role(c) == "event"]
    users = [c for c in table.columns if _role(c) == "user"]
    if len(events) == len(users) == 1:
        return events[0], users[0]
    return None


def _parent(tables, table, pair):
    if pair and pair[0] in table.links:
        name, field = table.links[pair[0]]
        parent = tables.get(name)
        if (
            parent
            and parent is not table
            and _PARENT.search(name)
            and field in parent.columns
            and (field,) in parent.keys
        ):
            return parent.stmt
    return None


def _call(stmt):
    if isinstance(stmt, ast.Expr | ast.Assign | ast.AnnAssign | ast.Return):
        value = stmt.value
        if isinstance(value, ast.Await):
            value = value.value
        if isinstance(value, ast.Call):
            return value
    return None


def _body(fn):
    return [
        s
        for s in fn.body
        if not isinstance(s, ast.Pass)
        and not (isinstance(s, ast.Expr) and isinstance(s.value, ast.Constant))
    ]


def _guard(stmt):
    return (
        isinstance(stmt, ast.If)
        and isinstance(stmt.test, ast.Compare)
        and isinstance(stmt.test.left, ast.Name | ast.Attribute)
        and not stmt.orelse
        and len(stmt.body) == 1
        and isinstance(stmt.body[0], ast.Raise | ast.Return)
    )


def _write_block(fn):
    """A validation exit before the write, or a no-row exit, leaves a success path."""
    body = _body(fn)
    local = None
    if len(body) == 1 and isinstance(body[0], ast.With | ast.AsyncWith):
        block = body[0]
        if len(block.items) != 1 or not isinstance(block.items[0].optional_vars, ast.Name):
            return [], None
        local = block.items[0].optional_vars.id
        body = _body(block)
    if body and _guard(body[0]) and isinstance(body[0].test.ops[0], ast.In | ast.NotIn):
        body = body[1:]
    if body and isinstance(body[0], ast.Assign):
        targets = body[0].targets
        if len(targets) != 1 or not isinstance(targets[0], ast.Name):
            return [], None
        if len(body) > 2 and _guard(body[1]):
            test = body[1].test
            if (
                isinstance(test.left, ast.Attribute)
                and isinstance(test.left.value, ast.Name)
                and test.left.value.id == targets[0].id
                and test.left.attr == "rowcount"
                and len(test.ops) == 1
                and isinstance(test.ops[0], ast.Eq)
                and isinstance(test.comparators[0], ast.Constant)
                and test.comparators[0].value == 0
            ):
                body = [body[0], *body[2:]]
    return body, local


def _arguments(fn):
    return [a.arg for a in (*fn.args.posonlyargs, *fn.args.args, *fn.args.kwonlyargs)]


def _forward(fn, call, names):
    """Map a direct undecorated helper's arguments back to the caller's inputs."""
    params = _arguments(fn)
    if fn.decorator_list or len(call.args) > len(fn.args.posonlyargs) + len(fn.args.args):
        return None
    values = dict(zip(params, call.args, strict=False))
    for kw in call.keywords:
        if kw.arg in values or kw.arg not in params or kw.arg in params[: len(fn.args.posonlyargs)]:
            return None
        values[kw.arg] = kw.value
    if set(params) != values.keys() or not all(
        isinstance(v, ast.Name) and v.id in names for v in values.values()
    ):
        return None
    return {name: names[arg.id] for name, arg in values.items()}


@dataclass
class _Path:
    arguments: dict[str, str]
    function: str
    caller_line: int | None


def _paths(tree):
    """Accept a straight-line write then commit, optionally through a one-write helper."""
    functions = [
        f
        for f in tree.body
        if isinstance(f, ast.FunctionDef | ast.AsyncFunctionDef) and not f.name.startswith("test_")
    ]
    counts = Counter(fn.name for fn in functions)
    for n in ast.walk(tree):
        if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store | ast.Del):
            counts[n.id] += 1
        elif isinstance(n, ast.alias):
            counts[n.asname or n.name.partition(".")[0]] += 1
    unique = {fn.name: fn for fn in functions if counts[fn.name] == 1}
    handlers = []
    for factory in unique.values():
        for stmt in factory.body:
            if isinstance(stmt, ast.Return | ast.Raise):
                break
            if isinstance(stmt, ast.FunctionDef | ast.AsyncFunctionDef) and stmt.decorator_list:
                handlers.append(stmt)
    for fn in [*unique.values(), *handlers]:
        body, local = _write_block(fn)
        if len(body) < 2 or not isinstance(body[0], ast.Expr | ast.Assign):
            continue
        call, commit = _call(body[0]), _call(body[1])
        if not (
            call
            and commit
            and isinstance(commit.func, ast.Attribute)
            and commit.func.attr == "commit"
            and isinstance(commit.func.value, ast.Name)
            and not commit.args
            and not commit.keywords
        ):
            continue
        if isinstance(body[0], ast.Assign) and body[0].targets[0].id == commit.func.value.id:
            continue
        names = {name: name for name in _arguments(fn)}
        if local:
            names[local] = local
        caller_line = None
        if isinstance(call.func, ast.Name):
            helper = unique.get(call.func.id)
            if not helper or helper.name in names or helper is fn:
                continue
            if isinstance(helper, ast.AsyncFunctionDef) != isinstance(body[0].value, ast.Await):
                continue
            names = _forward(helper, call, names)
            steps = _body(helper)
            if not names or len(steps) != 1:
                continue
            caller_line = commit.lineno
            call = _call(steps[0])
        if (
            call
            and isinstance(call.func, ast.Attribute)
            and call.func.attr == "execute"
            and isinstance(call.func.value, ast.Name)
            and names.get(call.func.value.id) == commit.func.value.id
        ):
            inputs = {k: v for k, v in names.items() if v != commit.func.value.id}
            yield call, _Path(inputs, fn.name, caller_line)


def _values(call, slots):
    if len(call.args) != 2 or call.keywords or re.search(r"""['"]""", call.args[0].value):
        return None
    params = call.args[1]
    if (
        isinstance(params, ast.Tuple | ast.List)
        and len(slots) == len(params.elts)
        and set(slots) in ({"?"}, {"%s"})
    ):
        return params.elts
    if isinstance(params, ast.Dict) and all(re.fullmatch(r":\w+", s) for s in slots):
        # SQL keywords are folded upstream. Named bindings are case-sensitive.
        raw_slots = re.findall(r":(\w+)", call.args[0].value)
        if [":" + s.lower() for s in raw_slots] != list(slots):
            return None
        bound = {
            k.value: v
            for k, v in zip(params.keys, params.values, strict=True)
            if isinstance(k, ast.Constant) and isinstance(k.value, str)
        }
        if len(bound) == len(params.keys) and all(s in bound for s in raw_slots):
            return [bound[s] for s in raw_slots]
    return None


def _bound(table, pair, stmt, path):
    insert = _INSERT.fullmatch(stmt.sql)
    if not pair or not insert:
        return False
    if insert[4] and sorted(_names(insert[4])) != sorted(pair):
        return False
    columns = _names(insert[2]) if insert[2] else tuple(table.columns)
    values = _values(stmt.call, _names(insert[3]))
    if (
        not values
        or len(columns) != len(values)
        or len(set(columns)) != len(columns)
        or not set(pair) <= set(columns) <= table.columns.keys()
    ):
        return False
    for column in table.columns.keys() - set(columns):
        rule = table.columns[column]
        if "not null" in rule and "default" not in rule and "integer primary key" not in rule:
            return False
    bound = dict(zip(columns, values, strict=True))
    event, user = (bound[c] for c in pair)
    if isinstance(event, ast.Attribute) and isinstance(user, ast.Attribute):
        return (
            isinstance(event.value, ast.Name)
            and isinstance(user.value, ast.Name)
            and event.value.id == user.value.id
            and event.value.id in path.arguments
            and (event.attr, user.attr) == pair
        )
    return all(
        isinstance(bound[c], ast.Name) and _role(path.arguments.get(bound[c].id, "")) == _role(c)
        for c in pair
    )


def _write_evidence(table, pair, writes, paths):
    best = None
    for stmt in writes:
        for path in paths.get(stmt.call, ()):
            if _bound(table, pair, stmt, path):
                return stmt, path, ""
            best = stmt
    if best:
        return best, None, "活动、用户列与写入参数的一一对应"
    if writes:
        return writes[0], None, "可达的写入及同一连接上的提交"
    return None, None, "对应表的写入与提交"


def assess_signup(title, named, definitions, statements, trees, *, unique, persist):
    tables = _tables(definitions, statements, trees)
    writes = defaultdict(list)
    paths = defaultdict(list)
    for stmt in statements:
        if stmt.call and (m := re.match(r"insert (?:or \w+ )?into (\w+)", stmt.sql)):
            writes[m[1]].append(stmt)
    for _, tree in trees:
        for call, path in _paths(tree):
            paths[call].append(path)

    results = []
    for name, table in tables.items():
        if named and name != named:
            continue
        pair = _pair(table)
        parent = _parent(tables, table, pair)
        # A differently named join table needs an actual signup operation, not just
        # the same two identifiers (likes and comments can have that shape too).
        if not _SIGNUP.search(name) and not (
            parent
            and any(
                _ACTION.search(path.function.lower())
                for stmt in writes[name]
                for path in paths.get(stmt.call, ())
            )
        ):
            continue
        missing, refs = [], []
        found = ["报名表定义"]
        if "关系" in title or "关联" in title or "活动" in title:
            if parent:
                found.append("活动外键")
            else:
                missing.append("活动列指向活动表主键或唯一列的外键")
        if unique:
            key = table.keys.get(tuple(sorted(pair))) if pair else None
            if not key:
                missing.append("只含活动和用户两列的联合唯一约束")
            elif any(not re.search(r"\bnot null\b", table.columns[c]) for c in pair):
                missing.append("活动和用户两列的非空约束")
            else:
                found.append("活动和用户的非空联合唯一键")
            if key and key is not table.stmt:
                refs.append(key.cite([], "找到对应表的独立唯一索引"))
        if persist:
            write, path, reason = _write_evidence(table, pair, writes[name], paths)
            if reason:
                missing.append(reason)
            elif path.caller_line:
                found.append("参数对应的写入和上层提交")
            else:
                found.append("参数对应的写入和同一连接上的提交")
            if write:
                refs.insert(0, write.cite([reason] if reason else [], "找到对应表的写入调用"))
            if path and path.caller_line:
                refs.append(
                    anchor(
                        write.file,
                        "SQL",
                        "sql_query",
                        path.caller_line,
                        path.caller_line,
                        "medium",
                        "上层函数传入同一连接，在调用写入函数后提交。仅核对源码。",
                    )
                )
        if parent:
            refs.append(parent.cite([], "找到活动表定义"))
        if "事务" in title:
            missing.append("事务失败回滚验证")
        main = table.stmt.cite(missing, "找到" + "、".join(found))
        results.append([main, *(replace(ref, strength="medium") for ref in refs)])
    return min(results, key=lambda r: r[0].strength != "high", default=[])
