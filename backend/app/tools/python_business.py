"""Relate a business write to its own guards and directly connected request handler."""

import ast
import re
from dataclasses import replace

from app.tools.code_analyzer import _parsed_python
from app.tools.condition_evidence import anchor
from app.tools.python_conditions import _DOMAINS, _body, _functions, _name, _route, _writes


def _depends(expr, names):
    return any(isinstance(n, ast.Name) and n.id in names for n in ast.walk(expr))


def _checked(fn, write, names):
    """Only follow inputs via simple bindings before the write, not unrelated raises."""
    for node in _body(fn):
        if node is write:
            break
        if isinstance(node, ast.Assign):
            bound = {n.id for t in node.targets for n in ast.walk(t) if isinstance(n, ast.Name)}
            if _depends(node.value, names):
                names.update(bound)
            else:
                names.difference_update(bound)
        if (
            isinstance(node, ast.If) and _depends(node.test, names)
            and isinstance(node.body[0], ast.Raise) and node.body[0].exc
        ):
            return True
    return False


def _conflict(nodes, write):
    return any(
        isinstance(block, ast.Try)
        and any(write in ast.walk(s) for s in block.body)
        and any(
            _name(h.type) == "IntegrityError" and isinstance(h.body[0], ast.Raise)
            for h in block.handlers
        )
        for block in nodes
    )


def _field_model(tree, fn, expressions):
    """Only report Field constraints on a typed parameter actually used here."""
    imports = {
        a.asname or a.name: a.name
        for stmt in tree.body if isinstance(stmt, ast.ImportFrom) and stmt.module == "pydantic"
        for a in stmt.names
    }
    for arg in fn.args.args:
        if not isinstance(arg.annotation, ast.Name):
            continue
        fields = {
            n.attr for expr in expressions for n in ast.walk(expr)
            if isinstance(n, ast.Attribute) and isinstance(n.value, ast.Name)
            and n.value.id == arg.arg
        }
        for model in tree.body:
            if not (
                isinstance(model, ast.ClassDef) and model.name == arg.annotation.id
                and any(imports.get(_name(base)) == "BaseModel" for base in model.bases)
            ):
                continue
            for field in model.body:
                if (
                    isinstance(field, ast.AnnAssign) and _name(field.target) in fields
                    and isinstance(field.value, ast.Call)
                    and imports.get(_name(field.value.func)) == "Field"
                    and any(
                        kw.arg in {"ge", "le", "gt", "lt", "min_length", "max_length", "pattern"}
                        and isinstance(kw.value, ast.Constant) and kw.value.value is not None
                        for kw in field.value.keywords
                    )
                ):
                    return field
    return None


def _delegates(handlers, target, resource, written):
    """Follow one local return call only when a handler input reaches a written argument."""
    for handler, receivers, _ in handlers:
        inputs = {p.arg for p in handler.args.args}
        if target.name in inputs or any(
            isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store) and n.id == target.name
            for n in _body(handler)
        ):
            continue
        for decorator, method, _, path in _route(handler, receivers):
            if method not in {"post", "put"} or not re.search(resource, path, re.I):
                continue
            for stmt in _body(handler):
                if not isinstance(stmt, ast.Return) or not isinstance(stmt.value, ast.Call):
                    continue
                call = stmt.value
                if not isinstance(call.func, ast.Name) or call.func.id != target.name:
                    continue
                if call.keywords or len(call.args) != len(target.args.args):
                    continue
                bound = [
                    value for arg, value in zip(target.args.args, call.args, strict=True)
                    if arg.arg in written and _depends(value, inputs)
                ]
                if bound:
                    yield handler, decorator, bound


def business_evidence(skill, title, files):
    """A partial source finding. Never turn a control-flow hint into a runtime guarantee."""
    resource = next((p for query, p in _DOMAINS if re.search(query, title, re.I)), None)
    if not resource or re.search(r"压测|性能|并发|测试|优化|[A-Z]+ /", title):
        return []
    api = skill == "FastAPI"
    if not api and not re.search(r"重复|防重|唯一", title):
        return []
    for file in files:
        functions = list(_functions(file))
        if not functions:
            continue
        tree = _parsed_python(file.content)
        for fn, _, _ in functions:
            nodes = list(_body(fn))
            for write in nodes:
                if not isinstance(write, ast.Call) or not _writes(write):
                    continue
                values = [*write.args, *(kw.value for kw in write.keywords)]
                if _name(write.func) in {"execute", "executemany"}:
                    match = re.match(
                        r"\s*(?:insert\s+(?:or\s+\w+\s+)?into|update|replace\s+into)\s+(\w+)",
                        str(write.args[0].value), re.I,
                    )
                    if not match or not re.search(resource, match[1], re.I):
                        continue
                written = {p.arg for p in fn.args.args if any(_depends(v, {p.arg}) for v in values)}
                if not written:
                    continue
                unique = fn in tree.body and sum(f.name == fn.name for f, _, _ in functions) == 1
                delegate = (
                    next(_delegates(functions, fn, resource, written), None) if unique else None
                )
                if not delegate and not re.search(rf"(?:^|_)(?:{resource})", fn.name, re.I):
                    continue
                if api:
                    if not delegate:
                        continue
                    _, decorator, _ = delegate
                    reason = "接口将请求参数传给本文件的业务写入函数。"
                    if "示例" in title:
                        reason += "尚未核实请求和响应示例。"
                    reason += "仅核对源码，未运行接口。"
                    return [
                        anchor(file, skill, "fastapi_route", line, line, "medium", reason)
                        for line in (decorator.lineno, write.lineno)
                    ]
                guards = _checked(fn, write, written.copy())
                conflict = _conflict(nodes, write)
                if not (guards or conflict):
                    continue
                facts = ["业务写入", "按输入检查并拒绝请求" if guards else "数据库约束异常处理"]
                sources = [write.lineno]
                if delegate:
                    handler, decorator, values = delegate
                    sources.append(decorator.lineno)
                else:
                    handler = fn
                field = _field_model(tree, handler, values)
                if field:
                    sources.append(field.lineno)
                    facts.append("请求字段约束")
                reason = "源码中找到" + "、".join(facts) + "。具体分支与运行结果仍需核对。"
                evidence = [
                    anchor(file, skill, "python_code", line, line, "medium", reason)
                    for line in sources
                ]
                if len(evidence) == 3:
                    evidence[2] = replace(
                        evidence[2], evidence_type="retrieved_context", strength="low"
                    )
                return evidence
    return []
