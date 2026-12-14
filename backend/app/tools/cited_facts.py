"""Reject specific, checkable factual contradictions in cited explanations."""

import ast
import re
import textwrap

from app.tools.sql_conditions import _mask_sql

_NEGATIVE = re.compile(
    r"未见|未找到|未发现|无法确认|不能证明|没(?:有|看到)|尚未|缺少|不含|未[提供实现覆盖断验]|"
    r"待核|待补|还需|需要|建议|应当|是否|可补|将要|尚缺|未能|不支持|未做|不足以"
)
_COMPOSITE = re.compile(
    r"(?:组合|联合|复合|多列).{0,6}(?:主键|唯一)|唯一.{0,4}(?:组合|联合|复合)|"
    r"composite (?:unique|primary)",
    re.I,
)
_ASSERTION = re.compile(r"断言|assert(?:s|ed|ion)?\b|检查了状态码", re.I)
_CODE = re.compile(r"(?<![\w.-])[1-5]\d\d(?![\d.])", re.ASCII)
_FACT = re.compile(
    r"已经?|做了|建立了|创建了|使用了|作了|断言了|实际|现有|当前|代码中|包含了?|存在"
)
_FIELD_GROUP = re.compile(
    r"(?:组合|联合|复合|多列)(?:主键|唯一(?:键|约束|索引)?)\s*[（(]([^()（）]+)[）)]"
    r"|[（(]([^()（）]+)[）)]\s*的?(?:组合|联合|复合)(?:主键|唯一)"
)


def _affirmative_tests(test):
    if isinstance(test, ast.BoolOp) and isinstance(test.op, ast.And):
        for child in test.values:
            yield from _affirmative_tests(child)
    elif (
        isinstance(test, ast.Compare)
        and len(test.ops) == 1
        and isinstance(test.ops[0], ast.Eq | ast.In)
    ):
        yield test.left, test.comparators[0]


def _status_assertions(text):
    """Only the status comparison in a cited assertion counts, not an example or log."""
    try:
        tree = ast.parse(textwrap.dedent(text))
    except (SyntaxError, ValueError, RecursionError):
        return set()
    found = set()
    for stmt in ast.walk(tree):
        pairs = []
        if isinstance(stmt, ast.Assert):
            pairs.extend(_affirmative_tests(stmt.test))
        if isinstance(stmt, ast.Call) and isinstance(stmt.func, ast.Attribute):
            if stmt.func.attr in {"assertEqual", "assertIn"} and len(stmt.args) >= 2:
                pairs.append(stmt.args[:2])
            elif stmt.func.attr == "assertTrue" and stmt.args:
                pairs.extend(_affirmative_tests(stmt.args[0]))
        for left, right in pairs:
            for status, expected in ((left, right), (right, left)):
                if isinstance(status, ast.Attribute) and status.attr in {"status_code", "status"}:
                    values = (
                        expected.elts
                        if isinstance(expected, ast.List | ast.Set | ast.Tuple)
                        else [expected]
                    )
                    found.update(str(n.value) for n in values if isinstance(n, ast.Constant))
    return found


def _claimed_fields(sentence):
    for match in _FIELD_GROUP.finditer(sentence):
        group = match.group(1) or match.group(2)
        fields = re.split(r"[,，、和与+]", group)
        if len(fields) > 1:
            return {s.strip(" \t\"'" + chr(96)).lower() for s in fields}
    return {
        name.lower()
        for name in re.findall(r"\b[a-zA-Z][a-zA-Z0-9_]*\b", sentence, re.ASCII)
        if "_" in name or re.search("[a-z][A-Z]", name)
    }


def _clauses(text):
    # Keep column lists and status lists intact. A hedge in the previous clause
    # must not excuse a separate positive claim.
    for sentence in re.split(r"[。；;！\n]", text):
        sentence = re.sub(
            r"[(（][^()（）]*[)）]",
            lambda m: re.sub("[,，]", "、", m[0]),
            sentence,
        )
        yield from re.split(r"[，,]\s*(?=[^\d\s])", sentence)


def check_cited_facts(explanation, citations, *, prospective=False):
    """Guard affirmative statements only. Missing evidence and suggestions are legitimate."""
    for sentence in _clauses(explanation):
        if not sentence or _NEGATIVE.search(sentence):
            continue
        # Future acceptance criteria describe a requested change, not a past fact.
        if prospective and not _FACT.search(sentence):
            continue
        if _COMPOSITE.search(sentence):
            fields = _claimed_fields(sentence)
            keys = []
            for cite in citations:
                sql = _mask_sql(cite.snippet.lower())
                for group in re.findall(
                    r"\b(?:primary\s+key|unique(?:\s+index\s+\w+\s+on\s+\w+)?)\s*\(([^()]+)\)",
                    sql,
                ):
                    keys.append({v.strip(" \n\t\r" + chr(96)) for v in group.split(",")})
            if not any(len(key) > 1 and (not fields or fields == key) for key in keys):
                raise ValueError("Claimed composite key lacks a matching cited definition")
        if _ASSERTION.search(sentence):
            codes = set(_CODE.findall(sentence))
            if codes:
                shown = set().union(*(_status_assertions(c.snippet) for c in citations))
                if codes - shown:
                    raise ValueError("Claimed HTTP status assertion is absent from cited tests")
