"""Small arithmetic proofs for Python return values. Never evaluate user code."""

import ast
import re
from fractions import Fraction

_SCALE = re.compile(r"摄氏|华氏|℃|℉|°\s*[CF]|celsius|fahrenheit", re.I)
REVERSE_COMPARISON = {ast.Gt: ast.Lt, ast.Lt: ast.Gt, ast.GtE: ast.LtE, ast.LtE: ast.GtE}
# Negating a comparison lands on the complementary operator, never the reversed one.
NEGATE_COMPARISON = {
    ast.Lt: ast.GtE, ast.GtE: ast.Lt, ast.Gt: ast.LtE, ast.LtE: ast.Gt,
    ast.Eq: ast.NotEq, ast.NotEq: ast.Eq,
    ast.In: ast.NotIn, ast.NotIn: ast.In, ast.Is: ast.IsNot, ast.IsNot: ast.Is,
}


def signed_number(node):
    sign = 1
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub | ast.UAdd):
        sign = -1 if isinstance(node.op, ast.USub) else 1
        node = node.operand
    if isinstance(node, ast.Constant) and type(node.value) in (int, float):
        return sign * node.value
    return None


def temperature_formula(title):
    units = _SCALE.findall(title)
    if len(units) != 2 or not re.search("换算|转|转换|计算|得到|求|→|->|convert", title, re.I):
        return None
    first, second = [bool(re.match(r"摄氏|℃|°\s*C|celsius", u, re.I)) for u in units]
    if first == second:
        return None
    if first:
        return Fraction(9, 5), Fraction(32)
    return Fraction(5, 9), Fraction(-160, 9)


def affine(node, bindings):
    """Reduce a bounded linear expression to (input coefficient, offset)."""
    if isinstance(node, ast.Name):
        return bindings.get(node.id)
    if isinstance(node, ast.Constant) and type(node.value) in (int, float):
        if abs(node.value) <= 10**9:
            return Fraction(0), Fraction(str(node.value))
        return None
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub | ast.UAdd):
        value = affine(node.operand, bindings)
        if value and isinstance(node.op, ast.USub):
            return -value[0], -value[1]
        return value
    if not isinstance(node, ast.BinOp):
        return None
    left = affine(node.left, bindings)
    right = affine(node.right, bindings)
    if not left or not right:
        return None
    a, b = left
    c, d = right
    if isinstance(node.op, ast.Add):
        result = a + c, b + d
    elif isinstance(node.op, ast.Sub):
        result = a - c, b - d
    elif isinstance(node.op, ast.Mult) and not (a and c):
        result = a * d + b * c, b * d
    elif isinstance(node.op, ast.Div) and not c and d:
        result = a / d, b / d
    else:
        return None
    # Repeated squaring through bindings must not grow unbounded integers.
    if any(max(x.numerator.bit_length(), x.denominator.bit_length()) > 256 for x in result):
        return None
    return result


def temperature_return(fn, expected):
    """Only a returned expression on a straight-line path proves a conversion."""
    args = [
        a.arg for a in fn.args.posonlyargs + fn.args.args + fn.args.kwonlyargs
        if a.arg not in {"self", "cls"}
    ]
    if len(args) != 1 or fn.args.vararg or fn.args.kwarg:
        return None
    bindings = {args[0]: (Fraction(1), Fraction(0))}
    for stmt in fn.body:
        if isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Constant):
            continue
        if not isinstance(stmt, ast.Assign | ast.AnnAssign | ast.Return) or not stmt.value:
            return None
        if sum(1 for _ in ast.walk(stmt.value)) > 128:
            return None
        value = affine(stmt.value, bindings)
        if not value:
            return None
        if isinstance(stmt, ast.Return):
            named = re.search(r"temp|fahr|cels|温度|摄氏|华氏", fn.name + " " + args[0], re.I)
            if not value[0] or (
                value != expected and not named and args[0].lower() not in {"c", "f"}
            ):
                return None
            return stmt, {
                "输入参与温度换算": True,
                "换算倍率": value[0] == expected[0],
                "换算偏移量": value[1] == expected[1],
            }
        targets = stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]
        for t in targets:
            if not isinstance(t, ast.Name):
                return None
            bindings[t.id] = value
    return None
