"""Inventory and threshold-test requirements need matching actions, not generic hits."""

from uuid import UUID

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.matcher import RequirementInput, match_candidate

INVENTORY_TITLE = "使用 Python 核对库存，列出低于阈值的商品。"
TEST_TITLE = "为数量阈值添加异常测试。"

ORDER_REPORT = """\
import sqlite3

def summarize(payments):
    conn = sqlite3.connect("orders.db")
    try:
        rows = conn.execute(
            "SELECT order_id, amount FROM payments WHERE status = 'paid'"
        ).fetchall()
    finally:
        conn.close()
    total = 0
    for order_id, amount in rows:
        total += amount
    return total
"""

STOCK_FILTER = """\
def low_stock(items, threshold):
    found = []
    for item in items:
        if item["stock"] < threshold:
            found.append(item["sku"])
    return found
"""

STOCK_FILTER_COMP = """\
def low_stock(items, threshold):
    return [item["sku"] for item in items if item["stock"] < threshold]
"""

BOUNDS_FILTER = """\
def out_of_range(items, low, high):
    result = []
    for item in items:
        if item["stock"] < low or item["stock"] > high:
            result.append(item["sku"])
    return result
"""

PLAIN_VALIDATOR = """\
def check_threshold(qty):
    if qty < 0:
        raise ValueError("negative qty")
    return qty
"""

TEST_VERIFICATION = """\
import pytest
from app.inventory import check_threshold

def test_negative_threshold():
    with pytest.raises(ValueError):
        check_threshold(-1)
"""

PAID_TOTAL = """\
def paid_total(orders):
    total = 0
    for order in orders:
        if order["status"] != "paid":
            continue
        total += order["amount_cents"]
    return total
"""


def _verdict(title, source, filename="service.py"):
    return match_candidate(
        [RequirementInput(UUID(int=1), title, "Python", 1)],
        [],
        [ProjectFileSnapshot(filename, source)],
    ).items[0]


def test_order_report_summary_cannot_support_inventory_or_threshold_tests():
    requirements = [
        RequirementInput(UUID(int=1), INVENTORY_TITLE, "Python", 1),
        RequirementInput(UUID(int=2), TEST_TITLE, "Python", 1),
    ]
    result = match_candidate(
        requirements,
        [],
        [ProjectFileSnapshot("orders.py", ORDER_REPORT)],
    )
    assert [item.verdict for item in result.items] == ["gap", "gap"]
    assert all(item.evidence is None for item in result.items)
    assert all(item.rule_base_score == 0 for item in result.items)
    assert result.overall_score == 0


def test_inventory_filter_supports_listed_found_and_returned_actions():
    for title in (
        INVENTORY_TITLE,
        "用 Python 检查库存，找出低于阈值的商品",
        "使用 Python 核对库存，返回低于阈值的商品",
        "使用 Python 核对存货，筛出低于阈值的商品",
        "使用 Python 核对库存，列出少于阈值的商品",
    ):
        item = _verdict(title, STOCK_FILTER)
        assert item.verdict == "supported", title
        assert item.evidence.strength == "high"
    assert _verdict(INVENTORY_TITLE, STOCK_FILTER_COMP).verdict == "supported"


def test_inventory_filter_rejects_unrelated_or_wrong_threshold_actions():
    unrelated = _verdict(INVENTORY_TITLE, ORDER_REPORT)
    assert unrelated.verdict == "gap" and unrelated.evidence is None
    for source in (
        'def low_stock(items, threshold):\n    return [i["name"] for i in items]',
        STOCK_FILTER.replace('item["stock"] < threshold', 'item["stock"] <= threshold'),
        STOCK_FILTER.replace('item["stock"]', 'item["price"]'),
    ):
        assert _verdict(INVENTORY_TITLE, source).verdict != "supported"


def test_money_and_order_counts_cannot_back_stock_filters_even_partially():
    for key in ("amount", "order_count", "count", "quantity", "order_qty"):
        source = (
            "def small_orders(orders, limit):\n"
            f'    return [o["id"] for o in orders if o["{key}"] < limit]'
        )
        assert _verdict(INVENTORY_TITLE, source).verdict == "gap", key
    unrelated = STOCK_FILTER_COMP.replace('item["sku"]', '"constant"')
    assert _verdict(INVENTORY_TITLE, unrelated).verdict == "gap"
    item_qty = STOCK_FILTER_COMP.replace('item["stock"]', 'item["qty"]')
    assert _verdict(INVENTORY_TITLE, item_qty).verdict == "supported"


def test_inventory_bounds_reuse_interval_checks_for_list_find_and_return():
    for title in (
        "使用 Python 核对库存，列出低于下限或高于上限的商品",
        "使用 Python 核对库存，找出低于下限或高于上限的商品",
        "使用 Python 核对库存，返回低于下限或高于上限的商品",
    ):
        item = _verdict(title, BOUNDS_FILTER)
        assert item.verdict == "supported", title
        assert item.evidence.strength == "high"
    mirrored = BOUNDS_FILTER.replace(
        'item["stock"] < low or item["stock"] > high',
        'low > item["stock"] or high < item["stock"]',
    )
    assert _verdict(
        "使用 Python 核对库存，列出低于下限或高于上限的商品", mirrored
    ).verdict == "supported"


def test_inventory_bounds_keep_numeric_constant_strictness_and_two_sided_checks():
    title = "使用 Python 核对库存，找出低于 5 或高于 25 的商品"
    constants = BOUNDS_FILTER.replace(
        'item["stock"] < low or item["stock"] > high',
        'item["stock"] < 5 or item["stock"] > 25',
    )
    assert _verdict(title, constants).verdict == "supported"
    assert _verdict(title, BOUNDS_FILTER).verdict != "supported"
    wrong_number = constants.replace("> 25", "> 20")
    assert _verdict(title, wrong_number).verdict != "supported"
    inclusive = constants.replace("< 5", "<= 5").replace("> 25", ">= 25")
    assert _verdict(title, inclusive).verdict != "supported"
    one_sided = BOUNDS_FILTER.replace(
        'item["stock"] < low or item["stock"] > high', 'item["stock"] < low'
    )
    assert _verdict(
        "使用 Python 核对库存，找出低于下限或高于上限的商品", one_sided
    ).verdict != "supported"


def test_threshold_exception_test_request_never_credits_plain_implementation():
    for source in (ORDER_REPORT, PLAIN_VALIDATOR, STOCK_FILTER):
        item = _verdict(TEST_TITLE, source)
        assert item.verdict == "gap", source
        assert item.evidence is None
        assert item.rule_base_score == 0
    boundary = _verdict("为库存阈值补充边界测试。", BOUNDS_FILTER)
    assert boundary.verdict == "gap" and boundary.evidence is None


def test_threshold_exception_test_request_accepts_actual_raised_error_assertion():
    item = _verdict(TEST_TITLE, TEST_VERIFICATION, "test_stock.py")
    assert item.verdict == "partial"
    assert item.evidence.evidence_type == "pytest_test"
    for other in (
        TEST_VERIFICATION.replace("check_threshold", "calculate_price"),
        "def test_quantity():\n    assert check_threshold(3) == 3",
    ):
        assert _verdict(TEST_TITLE, other, "test_stock.py").verdict == "gap"
    item = _verdict(
        "为数量阈值添加异常测试，负数阈值抛出 ValueError。",
        TEST_VERIFICATION,
        "test_stock.py",
    )
    assert item.verdict == "supported"
    assert item.evidence is not None
    assert item.evidence.skill == "Python"
    assert item.evidence.evidence_type == "pytest_test"


def test_valid_order_and_general_python_requirements_stay_supported():
    order = _verdict("汇总已付订单的金额合计", PAID_TOTAL)
    assert order.verdict == "supported" and order.evidence.strength == "high"
    general = _verdict("使用 Python 完成日常报表功能", ORDER_REPORT)
    assert general.verdict == "supported"


def test_a_sku_on_an_order_line_does_not_turn_purchased_quantity_into_stock():
    for body in (
        'return [o["sku"] for o in orders if o["quantity"] < threshold]',
        'return [sku for sku, qty in orders if qty < threshold]',
    ):
        item = _verdict(INVENTORY_TITLE, f"def small_orders(orders, threshold):\n    {body}")
        assert item.verdict == "gap"


def test_matching_stock_filter_does_not_prove_the_requested_output():
    bounded = BOUNDS_FILTER.replace("< low", "< 5").replace("> high", "> 25")
    for title, code in (
        (INVENTORY_TITLE, STOCK_FILTER),
        ("返回库存低于 5 或高于 25 的商品", bounded),
    ):
        price = code.replace('item["sku"]', 'item["price"]')
        assert _verdict(title, price).verdict == "partial"
        assert _verdict(title, code.replace('item["sku"]', "item")).verdict == "supported"


def test_an_unrelated_exception_is_not_a_quantity_check():
    other = TEST_VERIFICATION.replace("app.inventory", "discounts").replace(
        "check_threshold", "discount_threshold"
    )
    title = "为数量阈值添加异常测试，负数阈值抛出 ValueError。"
    assert _verdict(title, other, "test_discount.py").verdict == "gap"


def test_inventory_test_and_run_record_must_refer_to_the_same_assertion():
    title = "为库存阈值编写异常测试，负数抛出 ValueError，并提供运行记录。"
    for receipt, expected in (
        ("test_stock.py::test_negative_threshold PASSED", "supported"),
        ("test_stock.py::test_negative_threshold FAILED", "partial"),
        ("test_price.py::test_negative_threshold PASSED", "partial"),
    ):
        item = match_candidate(
            [RequirementInput(UUID(int=20), title, "Python", 1)], [],
            [ProjectFileSnapshot("test_stock.py", TEST_VERIFICATION),
             ProjectFileSnapshot("run.txt", receipt)],
        ).items[0]
        assert item.verdict == expected
        assert item.evidence.evidence_type == "pytest_test"
        if expected == "supported":
            assert any(e.evidence_type == "pytest_output" for e in item.evidence_list)
