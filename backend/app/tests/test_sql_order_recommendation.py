"""SQL sales/order aggregates: monetary units stay matched without assuming payments are orders."""

from uuid import UUID

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.sql_conditions import assess_sql

SALES = "用 SQL 统计各渠道的销售额。"
ORDERS = "用 SQL 按日期和渠道分组，统计订单数和实付金额。"
QUERY = (
    "SELECT day, channel, COUNT(*) AS order_count, SUM(amount_cents) AS total_cents "
    "FROM payments GROUP BY day, channel ORDER BY day, channel;"
)


def hits(title, query=QUERY):
    return assess_sql(title, [ProjectFileSnapshot("report.sql", query)], [])


def match(title, query=QUERY):
    return match_candidate(
        [RequirementInput(UUID(int=42), title, "SQL", 1)],
        [],
        [ProjectFileSnapshot("report.sql", query)],
    ).items[0]


def test_cents_column_supplies_the_requested_sum():
    (hit,) = hits(SALES)
    assert hit.strength == "medium"
    assert "SUM" not in hit.explanation
    assert "分组粒度" in hit.explanation
    assert match(SALES).verdict == "partial"


def test_exact_channel_granularity_is_supported():
    query = "SELECT channel, SUM(amount_cents) AS total_cents FROM payments GROUP BY channel;"
    (hit,) = hits(SALES, query)
    assert hit.strength == "high"
    assert match(SALES, query).verdict == "supported"


def test_payment_rows_do_not_prove_orders_without_explicit_uncertainty():
    (hit,) = hits(ORDERS)
    assert hit.strength == "medium"
    assert "尚未确认" in hit.explanation and "订单" in hit.explanation
    item = match(ORDERS)
    assert item.verdict == "partial"
    assert item.evidence is not None and item.evidence.strength == "medium"
    assert "尚未确认" in item.explanation


def test_matching_order_source_is_fully_supported():
    query = QUERY.replace("payments", "orders")
    (hit,) = hits(ORDERS, query)
    assert hit.strength == "high"
    assert match(ORDERS, query).verdict == "supported"


def test_order_count_is_required_when_the_request_names_it():
    query = QUERY.replace("COUNT(*) AS order_count, ", "").replace("payments", "orders")
    (hit,) = hits(ORDERS, query)
    assert hit.strength == "medium"
    assert "COUNT" in hit.explanation
    assert match(ORDERS, query).verdict == "partial"


def test_qualified_or_non_monetary_columns_do_not_satisfy_the_sum():
    query = QUERY.replace("amount_cents", "deposit_amount_cents").replace("payments", "orders")
    (hit,) = hits(ORDERS, query)
    assert hit.strength == "medium"
    assert "金额的 SUM" in hit.explanation
    assert match(ORDERS, query).verdict == "partial"


def test_wrong_dimension_is_not_supported():
    query = QUERY.replace("channel", "store")
    (hit,) = hits(ORDERS, query)
    assert hit.strength == "medium"
    assert "渠道" in hit.explanation
    assert match(ORDERS, query).verdict == "partial"


@pytest.mark.parametrize(
    "query",
    [
        QUERY.replace("SUM(amount_cents)", "SUM(quantity_cents)"),
        QUERY.replace(", SUM(amount_cents) AS total_cents", ""),
        QUERY.replace("COUNT(*) AS order_count, ", ""),
        "SELECT day, COUNT(*) AS order_count, SUM(amount_cents) AS total_cents "
        "FROM payments GROUP BY day ORDER BY day;",
        QUERY.replace("payments", "refunds"),
    ],
)
def test_near_misses_never_support_the_payment_query(query):
    assert match(ORDERS, query).verdict != "supported"
