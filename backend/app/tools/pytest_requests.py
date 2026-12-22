"""Resolve a single transparent test helper without importing or executing its module."""

import ast
import re
from collections import Counter


def request_helpers(tree):
    helpers = {}
    names = Counter(
        node.name for node in tree.body
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef | ast.ClassDef)
    )
    for node in tree.body:
        if isinstance(node, ast.Assign | ast.AnnAssign | ast.AugAssign):
            names.update(
                n.id for n in ast.walk(node)
                if isinstance(n, ast.Name) and isinstance(n.ctx, ast.Store)
            )
        if isinstance(node, ast.ImportFrom | ast.Import):
            names.update(a.asname or a.name for a in node.names)
    for fn in tree.body:
        if not isinstance(fn, ast.FunctionDef):
            continue
        if (
            names[fn.name] != 1 or fn.decorator_list or fn.args.vararg or fn.args.kwarg
            or fn.args.kwonlyargs
            or fn.args.posonlyargs or len(fn.body) != 1 or not isinstance(fn.body[0], ast.Return)
        ):
            continue
        call = fn.body[0].value
        if (
            isinstance(call, ast.Call) and isinstance(call.func, ast.Attribute)
            and isinstance(call.func.value, ast.Name) and len(call.args) == 1
        ):
            helpers[fn.name] = fn
    return helpers


def _literal_path(path, bound):
    if isinstance(path, ast.Constant) and isinstance(path.value, str):
        return path
    if not isinstance(path, ast.JoinedStr):
        return None
    parts = []
    for part in path.values:
        if isinstance(part, ast.Constant):
            parts.append(part.value)
        elif (
            isinstance(part, ast.FormattedValue) and isinstance(part.value, ast.Name)
            and part.conversion == -1 and not part.format_spec
            and isinstance(value := bound.get(part.value.id), ast.Constant)
            and type(value.value) in (int, str) and re.fullmatch(r"[\w.-]+", str(value.value))
        ):
            parts.append(str(value.value))
        else:
            return None
    return ast.Constant(value="".join(parts))


def _argument(node, bound):
    if isinstance(node, ast.Name):
        arg = bound.get(node.id)
        return arg if isinstance(arg, ast.Name | ast.Constant) else None
    if isinstance(node, ast.Constant):
        return node
    if isinstance(node, ast.Dict) and all(isinstance(k, ast.Constant) for k in node.keys):
        values = [_argument(value, bound) for value in node.values]
        if all(values):
            return ast.Dict(keys=node.keys, values=values)
    return None


def resolve_request(call, helpers):
    """Bind literal defaults and actual arguments; keep the caller's line and payload."""
    if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Name):
        return call, None
    helper = helpers.get(call.func.id)
    if not helper:
        return None, None
    params = [p.arg for p in helper.args.args]
    if len(call.args) > len(params) or any(isinstance(a, ast.Starred) for a in call.args):
        return None, None
    bound = dict(zip(params, call.args, strict=False))
    for kw in call.keywords:
        if kw.arg not in params or kw.arg in bound:
            return None, None
        bound[kw.arg] = kw.value
    for name, value in zip(reversed(params), reversed(helper.args.defaults), strict=False):
        bound.setdefault(name, value)
    if len(bound) != len(params):
        return None, None
    source = helper.body[0].value
    receiver = bound.get(source.func.value.id)
    path = _literal_path(source.args[0], bound)
    if not isinstance(receiver, ast.Name) or not path:
        return None, None
    keywords = []
    for kw in source.keywords:
        value = _argument(kw.value, bound)
        if not kw.arg or value is None:
            return None, None
        keywords.append(ast.keyword(arg=kw.arg, value=value))
    request = ast.Call(
        func=ast.Attribute(value=receiver, attr=source.func.attr, ctx=ast.Load()),
        args=[path], keywords=keywords,
    )
    return ast.copy_location(request, call), helper


def comparison_pairs(expr):
    if not (
        isinstance(expr, ast.Compare) and len(expr.ops) == 1 and isinstance(expr.ops[0], ast.Eq)
    ):
        return
    left, right = expr.left, expr.comparators[0]
    if isinstance(left, ast.Tuple) and isinstance(right, ast.Tuple):
        if len(left.elts) != len(right.elts):
            return
        pairs = zip(left.elts, right.elts, strict=True)
    else:
        pairs = [(left, right)]
    for observed, expected in pairs:
        if isinstance(observed, ast.Constant):
            observed, expected = expected, observed
        if isinstance(expected, ast.Constant):
            yield observed, expected.value


def capacity_response(expr, expected):
    if not (
        isinstance(expected, str)
        and re.fullmatch(
            r"full|sold[_ -]?out|capacity[_ -](?:reached|exceeded)|已?满员|名额已满", expected, re.I
        )
        and isinstance(expr, ast.Subscript) and isinstance(expr.slice, ast.Constant)
        and expr.slice.value in {"detail", "error", "code", "message"}
        and isinstance(expr.value, ast.Call) and not expr.value.args and not expr.value.keywords
        and isinstance(expr.value.func, ast.Attribute) and expr.value.func.attr == "json"
    ):
        return None
    return expr.value.func.value
