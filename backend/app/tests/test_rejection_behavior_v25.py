"""A Python function is not evidence of every validation rule."""

from textwrap import dedent
from uuid import UUID

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.matcher import RequirementInput, match_candidate


def check(title, text, filename="checks.py"):
    req = RequirementInput(UUID(int=20), title, "Python", 2)
    file = ProjectFileSnapshot(filename, dedent(text))
    return match_candidate([req], [], [file]).items[0]


def test_range_must_reject_both_limits_on_the_same_value():
    title = "用 Python 拒绝低于 -5 或超过 25 的库存温度"
    source = """\
def check(temp, pressure):
    if -5 > temp or temp > 25:
        raise ValueError()
    return temp"""
    item = check(title, source)
    assert item.verdict == "supported"
    assert (item.evidence.line_start, item.evidence.line_end) == (2, 3)
    assert check(title, source.replace("temp > 25", "pressure > 25")).verdict == "partial"
    assert check(title, source.replace("or", "and", 1)).verdict == "gap"
    assert check(title, source.replace("25", "75")).verdict == "partial"
    assert check(title, source.replace("raise ValueError()", "pass")).verdict == "gap"


@pytest.mark.parametrize(
    ("condition", "verdict"),
    [
        ("not name.strip()", "supported"),
        ("not name", "gap"),
        ('not name.strip("0")', "gap"),
        ('not "x".strip()', "gap"),
    ],
)
def test_whitespace_is_distinct_from_empty_or_unrelated_constants(condition, verdict):
    source = f"def accept(name):\n    if {condition}:\n        raise ValueError()\n    return name"
    assert check("Python 校验姓名，拒绝全空格", source).verdict == verdict


def test_duplicate_requires_tracking_and_the_requested_exception():
    title = "校验序号，重复时抛出 KeyError"
    source = """
    def check(values):
        used = set()
        for v in values:
            if v in used:
                raise KeyError(v)
            used.add(v)
    """
    assert check(title, source).verdict == "supported"
    assert check(title, source.replace("KeyError", "RuntimeError")).verdict == "gap"
    assert check(title, source.replace("used.add(v)", "pass")).verdict == "gap"
    assert check(title, source, "tests/examples.py").verdict == "gap"


def test_date_order_does_not_prove_weekend_validation():
    source = """
    def check(begin, finish):
        if finish < begin:
            raise ValueError()
        return finish
    """
    assert check("检查结束时间早于开始时间时报错", source).verdict == "supported"
    title = "拒绝周末日期"
    assert check(title, source).verdict == "gap"
    assert (
        check(title, source.replace("finish < begin", "begin.weekday() >= 5")).verdict
        == "supported"
    )
    assert check(title, source.replace("finish < begin", "begin.weekday() >= 6")).verdict == "gap"


def test_column_names_must_be_checked_against_the_same_header():
    title = "用 Python 检查 CSV 表头，缺 tax 和 cost 任一列都报错"
    source = """
    import csv
    def read_file(a, b):
        first = csv.DictReader(a)
        second = csv.DictReader(b)
        if "tax" not in first.fieldnames or "cost" not in first.fieldnames:
            raise ValueError()
        return list(first)
    """
    assert check(title, source).verdict == "supported"
    different = source.replace('"cost" not in first', '"cost" not in second')
    assert check(title, different).verdict == "partial"
    assert check(title, source.replace("fieldnames", "other")).verdict == "gap"


def test_old_report_cache_key_is_not_reused_after_rule_change(monkeypatch):
    from app.services import analysis

    snapshot = {"job": {}, "materials": [], "externalAiConsent": False}
    assert analysis.FORMULA_VERSION == "evidence-v6"
    fresh = analysis._analysis_cache_key(snapshot)
    for previous in ("evidence-v5", "evidence-v4"):
        monkeypatch.setattr(analysis, "FORMULA_VERSION", previous)
        assert fresh != analysis._analysis_cache_key(snapshot)


def test_checks_for_another_field_are_not_evidence():
    title = "检查用户名，拒绝全空白和重复输入"
    source = """
    def validate(pairs):
        used = set()
        for username, email in pairs:
            if not email.strip():
                raise ValueError()
            if email in used:
                raise ValueError()
            used.add(email)
    """
    assert check(title, source).verdict == "gap"
    mixed = source.replace("email.strip", "username.strip")
    assert check(title, mixed).verdict == "partial"
    assert check(title.replace("用户名", "邮箱"), source).verdict == "supported"


def test_exact_total_is_distinct_from_per_item_positivity():
    source = """
    from decimal import Decimal
    def validate(weights):
        if any(w < 0 for w in weights):
            raise ValueError()
        if sum(weights, Decimal("0")) != Decimal("1"):
            raise ValueError()
    """
    title = "检查 Decimal 总和等于 1，否则抛出 ValueError"
    assert check(title, source).verdict == "supported"
    assert check(title, source.replace('Decimal("1")', 'Decimal("10")')).verdict == "gap"
    assert check(title, source.replace('Decimal("0")', "0.1")).verdict == "gap"
    positive = "拒绝不合格权重，每项必须严格大于零"
    assert check(positive, source).verdict == "partial"
    assert check(positive, source.replace("w <", "w <=")).verdict == "supported"


def test_whole_format_is_checked_without_executing_a_submitted_pattern():
    title = "检查序号，三位大写字母、一个下划线和两位数字，格式不符报错"
    source = """
    import re
    def check_id(code):
        if re.fullmatch("[A-Z]{3}_[0-9]{2}", code) is None:
            raise ValueError()
    """
    assert check(title, source).verdict == "supported"
    assert check(title, source.replace("{2}", "{3}")).verdict == "gap"
    assert check(title, source.replace("fullmatch", "search")).verdict == "gap"


def test_strict_order_must_reject_equal_adjacent_values():
    title = "版本号必须严格递增，不合格时拒绝"
    source = """
    from itertools import pairwise
    def check_versions(versions):
        for a,b in pairwise(versions):
            if a >= b:
                raise ValueError()
    """
    assert check(title, source).verdict == "supported"
    assert check(title, source.replace(">=", ">")).verdict == "gap"
    assert check(title, source.replace(">=", "<=")).verdict == "gap"
