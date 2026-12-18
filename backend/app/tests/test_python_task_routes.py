"""The requested action determines which evidence a Python role can cite."""

from uuid import UUID

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.matcher import RequirementInput, match_candidate


def _evaluate(title, source):
    return match_candidate(
        [RequirementInput(UUID(int=77), title, "Python", 1)],
        [],
        [ProjectFileSnapshot("checks.py", source)],
    ).items[0]


@pytest.mark.parametrize(
    "source",
    [
        "def summarize(rows):\n    return sum(rows)",
        "def test_inputs():\n    # assert validate(-1)\n    pass",
        "def validate(x):\n    if x < 0:\n        raise ValueError(x)\n    return x",
    ],
)
def test_python_unit_test_request_needs_test_evidence(source):
    result = _evaluate("用 Python 编写输入异常的单元测试。", source)
    assert result.verdict == "gap"
    assert result.evidence is None


def test_python_test_routes_to_actual_test_assertion():
    result = _evaluate(
        "用 Python 编写单元测试，验证输入负数抛出 ValueError。",
        """import pytest
from app import validate

def test_invalid_input():
    with pytest.raises(ValueError):
        validate(-1)
""",
    )
    assert result.verdict == "supported"
    assert result.evidence.skill == "Python"
    assert result.evidence.evidence_type == "pytest_test"
    assert "validate(-1)" in result.evidence.snippet
    assert "未执行" in result.explanation


CSV_TITLE = "用 Python 读取 CSV 文件，筛选已支付订单。"
CSV_FILTER = """import csv

def extract(stream):
    accepted = []
    for record in csv.DictReader(stream):
        if record["status"] != "paid":
            continue
        accepted.append(record["order_id"])
    return accepted
"""


@pytest.mark.parametrize(
    "guard",
    [
        'if record["status"] != "paid":\n            continue\n        accepted',
        'if record.get("status") == "paid":\n            accepted',
    ],
)
def test_paid_csv_filter_requires_a_connected_result(guard):
    source = CSV_FILTER.replace(
        'if record["status"] != "paid":\n            continue\n        accepted', guard,
    )
    item = _evaluate(CSV_TITLE, source)
    assert item.verdict == "supported"
    assert "DictReader" in item.evidence.snippet


@pytest.mark.parametrize(
    "wrong",
    [
        CSV_FILTER.replace('"paid"', '"unpaid"'),
        CSV_FILTER.replace("record[", "other[", 1),
        CSV_FILTER.replace("csv.DictReader(stream)", "[]"),
        CSV_FILTER.replace("order_id", "visitor"),
        CSV_FILTER.replace("return accepted", "return []"),
        CSV_FILTER.replace("import csv", "import json"),
        CSV_FILTER.replace("accepted = []", "return []\n    accepted = []"),
        CSV_FILTER.replace("continue", 'accepted.append(record["order_id"])\n            continue'),
        CSV_FILTER.replace("accepted.append", "discard.append"),
    ],
)
def test_csv_reader_is_not_proof_of_a_paid_order_filter(wrong):
    assert _evaluate(CSV_TITLE, wrong).verdict != "supported"


def test_matching_helper_is_partial_when_output_transforms_rows():
    source = """import csv

def filter_rows(rows):
    by_key = {}
    for entry in rows:
        if (entry["status"] or "").strip().lower() != "paid":
            continue
        key = entry["order_id"]
        by_key[key] = entry["amount"]
    return list(by_key.items())

def parse(source):
    return filter_rows(csv.DictReader(source))
"""
    item = _evaluate("用 Python 读取 CSV 订单文件，筛选已付款的订单。", source)
    assert item.verdict == "partial"
    assert "按支付状态筛选" in item.explanation
    assert _evaluate(CSV_TITLE, source.replace("filter_rows(csv.", "other(csv.")).verdict == "gap"


CHECKED_CSV = """import csv
from collections import Counter

def cleaned(source):
    records = csv.DictReader(source)
    seen = {}
    counters = Counter()
    for entry in records:
        if None in entry:
            counters["malformed"] += 1
            continue
        if (entry["status"] or "").strip().lower() != "paid":
            counters["other"] += 1
            continue
        key = entry["order_id"]
        seen[key] = entry["amount"]
    return list(seen.items()), counters
"""


def test_csv_malformed_record_guard_does_not_hide_later_payment_filter():
    item = _evaluate(CSV_TITLE, CHECKED_CSV)
    assert item.verdict == "partial"
    assert "按支付状态筛选" in item.explanation
    assert "尚未确认返回筛选后的订单" in item.explanation
    assert "DictReader" in item.evidence.snippet


@pytest.mark.parametrize(
    "wrong",
    [
        CHECKED_CSV.replace("None in entry", 'entry["status"] == "paid"'),
        CHECKED_CSV.replace("None in entry", "None in other"),
        CHECKED_CSV.replace("None in entry", "None not in entry"),
        CHECKED_CSV.replace('counters["malformed"] += 1', 'seen[entry["order_id"]] = entry'),
        CHECKED_CSV.replace('!= "paid"', '!= "unpaid"'),
        CHECKED_CSV.replace("continue", "pass", 1),
        CHECKED_CSV.replace("in records:", "in []:"),
    ],
)
def test_csv_payment_filter_cannot_skip_unsafe_prefix_or_wrong_rows(wrong):
    assert _evaluate(CSV_TITLE, wrong).verdict == "gap"
