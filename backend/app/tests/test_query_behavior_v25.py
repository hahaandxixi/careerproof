"""Synthetic SQL is inspected as text. None of these statements is executed."""

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.sql_conditions import assess_sql


def evidence(title, sql):
    return assess_sql(title, [ProjectFileSnapshot("report.sql", sql)], [])


def test_multiple_statistics_must_be_returned_together_for_the_requested_group():
    title = "按部门列出最低、最高和平均工资"
    query = "SELECT dept_id, MIN(pay), MAX(pay), AVG(pay) FROM staff GROUP BY dept_id"
    assert evidence(title, "CREATE TABLE staff(dept_id INT, pay INT)") == []
    (hit,) = evidence(title, "-- note\r\r" + query)
    assert hit.strength == "high" and hit.line_start == 3 and hit.snippet == query
    for wrong in [
        query.replace(", MAX(pay)", " AS maximum"),
        query.replace("AVG(pay)", "'AVG(pay)'"),
        query.replace("MIN(pay)", "MIN(1)"),
        query.replace("MAX(pay)", "MAX(employee_id)"),
        query.replace("GROUP BY dept_id", "GROUP BY city"),
        query.replace(", MAX(pay)", "") + "; SELECT MAX(pay) FROM staff GROUP BY dept_id",
    ]:
        assert all(item.strength == "medium" for item in evidence(title, wrong))


def test_average_and_sum_are_distinct_from_row_counts():
    count = "SELECT client_id, COUNT(*) FROM jobs GROUP BY client_id"
    assert evidence("求每个客户的平均时长", count)[0].strength == "medium"
    average = count.replace("COUNT(*)", "AVG(duration)")
    assert evidence("求每个客户的平均时长", average)[0].strength == "high"
    title = "按部门汇总总时长"
    assert evidence(title, count) == []
    query = "SELECT dept_id, SUM(duration) FROM jobs GROUP BY dept_id"
    assert evidence(title, query)[0].strength == "high"


def test_sorting_by_an_unrelated_sum_is_not_sorting_by_pay():
    title = "按团队 team_id 计算工资合计，按合计降序排列"
    query = (
        "SELECT team_id, SUM(salary) AS wages, SUM(days) AS attendance "
        "FROM payroll GROUP BY team_id ORDER BY wages DESC"
    )
    assert evidence(title, query)[0].strength == "high"
    wrong = query.replace("wages DESC", "attendance DESC")
    assert evidence(title, wrong)[0].strength == "medium"


@pytest.mark.parametrize(
    ("order", "correct", "wrong"),
    [
        ("按合计降序", "wages DESC", "cnt DESC"),
        ("按照人数升序", "cnt", "wages ASC"),
        ("按工资合计从高到低", "SUM(salary) DESC", "COUNT(*) DESC"),
    ],
)
def test_multi_metric_order_uses_the_requested_sort_key(order, correct, wrong):
    title = f"统计每个团队的人数和工资合计，{order}排列"
    sql = (
        "SELECT team_id, COUNT(*) AS cnt, SUM(salary) AS wages "
        "FROM payroll GROUP BY team_id ORDER BY "
    )
    assert evidence(title, sql + correct)[0].strength == "high"
    assert evidence(title, sql + wrong)[0].strength == "medium"
    assert evidence(title, sql + wrong + ", " + correct)[0].strength == "medium"
    ambiguous = title.replace(order, "降序")
    assert evidence(ambiguous, sql + "cnt DESC")[0].strength == "medium"


def test_two_sums_need_an_unambiguous_sort_measure():
    title = "按部门统计工资合计与用时合计，按用时合计降序"
    sql = (
        "SELECT dept_id, SUM(pay) AS wages, SUM(duration) AS elapsed "
        "FROM jobs GROUP BY dept_id ORDER BY "
    )
    assert evidence(title, sql + "elapsed DESC")[0].strength == "high"
    assert evidence(title, sql + "wages DESC")[0].strength == "medium"
    ambiguous = title.replace("按用时合计", "按合计")
    assert evidence(ambiguous, sql + "elapsed DESC")[0].strength == "medium"


def test_mixed_measures_must_match_their_own_aggregate():
    title = "按部门列出最低工资和平均用时"
    query = "SELECT dept_id, MIN(pay), AVG(duration) FROM jobs GROUP BY dept_id"
    assert evidence(title, query)[0].strength == "high"
    for fields in ["MIN(id), AVG(score)", "MIN(duration), AVG(pay)", "MIN(pay), AVG(pay)"]:
        wrong = query.replace("MIN(pay), AVG(duration)", fields)
        assert evidence(title, wrong)[0].strength == "medium"
    ambiguous = title.replace("最低工资和平均用时", "工资与用时的最低和平均值")
    assert evidence(ambiguous, query)[0].strength == "medium"


def test_named_aggregates_cannot_exchange_inputs():
    title = "按部门列出 MIN(rank_no) 和 AVG(points)"
    sql = "SELECT dept_id, MIN(rank_no), AVG(points) FROM entries GROUP BY dept_id"
    assert evidence(title, sql)[0].strength == "high"
    wrong = sql.replace("MIN(rank_no), AVG(points)", "MIN(points), AVG(rank_no)")
    assert evidence(title, wrong)[0].strength == "medium"
    assert evidence("按部门列出最低值与平均值", wrong)[0].strength == "medium"


@pytest.mark.parametrize(
    ("phrase", "op", "limit"),
    [
        ("达到十二次", ">=", 12),
        ("不超过两次", "<=", 2),
        ("超过二十一条", ">", 21),
        ("至少10次", ">=", 10),
    ],
)
def test_count_cutoff_requires_exact_inclusivity_group_and_value(phrase, op, limit):
    title = f"仅列出巡检记录{phrase}的班组"
    sql = "SELECT team, COUNT(*) AS n FROM inspections GROUP BY team HAVING "
    assert evidence(title, sql + f"n {op} {limit}")[0].strength == "high"
    implicit = sql.replace(", COUNT(*) AS n", "") + f"COUNT(*) {op} {limit}"
    assert evidence(title, implicit)[0].strength == "high"
    opposite = ">" if op == ">=" else ">="
    for wrong in [
        sql + f"n {opposite} {limit}",
        sql + f"n {op} {limit + 1}",
        sql + f"SUM(id) {op} {limit}",
        sql.replace("GROUP BY team ", "") + f"n {op} {limit}",
    ]:
        assert evidence(title, wrong)[0].strength == "medium"


def test_zero_count_may_group_by_more_parent_columns_but_never_split_by_child():
    title = "包括没有排班的工作室，班次数记为零"
    sql = (
        "SELECT s.id, s.name, COUNT(t.id) FROM studios s LEFT JOIN shifts t "
        "ON s.id = t.studio_id GROUP BY s.name, s.id"
    )
    no_schema = evidence(title, sql)[0]
    assert no_schema.strength == "medium" and "非空" in no_schema.explanation
    schema = (
        "CREATE TABLE studios(id INTEGER PRIMARY KEY, name TEXT);"
        "CREATE TABLE shifts(id INTEGER NOT NULL, studio_id INTEGER REFERENCES studios(id));"
    )
    assert evidence(title, schema.replace("NOT NULL", "") + sql)[0].strength == "medium"
    assert evidence(title, schema.replace("PRIMARY KEY", "") + sql)[0].strength == "medium"
    assert evidence(title, schema + sql)[0].strength == "high"
    for wrong in [sql + ", t.id", sql.replace("s.name, s.id", "s.name"), sql.replace("t.id", "*")]:
        assert evidence(title, schema + wrong)[0].strength == "medium"


def test_zero_groups_need_a_parent_key_and_a_child_count():
    title = "统计每个客户的付款次数，保留付款次数为零的客户"
    sql = (
        "SELECT c.client_id, COUNT(p.id) FROM clients c "
        "LEFT OUTER JOIN payments p ON c.client_id=p.client_id GROUP BY c.client_id"
    )
    no_schema = evidence(title, sql)[0]
    assert no_schema.strength == "medium" and "非空" in no_schema.explanation
    schema = (
        "CREATE TABLE clients(client_id INTEGER PRIMARY KEY);"
        "CREATE TABLE payments(id INTEGER NOT NULL, "
        "client_id INTEGER REFERENCES clients(client_id));"
    )
    assert evidence(title, schema.replace("NOT NULL", "") + sql)[0].strength == "medium"
    assert evidence(title, schema + sql)[0].strength == "high"
    for old, new in [
        ("p.id", "*"),
        ("p.id", "c.client_id"),
        ("LEFT OUTER", "INNER"),
        ("GROUP BY c.client_id", "GROUP BY p.client_id"),
        ("GROUP BY", "WHERE p.id IS NOT NULL GROUP BY"),
        ("GROUP BY c.client_id", "GROUP BY c.client_id HAVING COUNT(p.id) > 0"),
    ]:
        assert evidence(title, schema + sql.replace(old, new))[0].strength == "medium"


@pytest.mark.parametrize(
    "predicate", ["is_canceled = 0", "cancelled IS FALSE", "status <> 'cancelled'"]
)
def test_month_range_and_cancellation_are_independent_conditions(predicate):
    title = "按部门统计 2023 年 12 月未取消的预约总数"
    sql = (
        "SELECT dept_id, COUNT(*) FROM bookings WHERE booked_on >= '2023-12-01' "
        f"AND booked_on < '2024-01-01' AND {predicate} GROUP BY dept_id"
    )
    assert evidence(title, sql)[0].strength == "high"
    for old, new in [
        ("2024-01-01", "2023-12-31"),
        ("booked_on <", "closed_on <"),
        (predicate, "cancelled = 1"),
        (predicate, f"{predicate} OR 1=1"),
        (predicate, f"1=1 /* {predicate} */"),
    ]:
        assert evidence(title, sql.replace(old, new))[0].strength == "medium"


def test_latest_requires_the_same_window_order_alias_and_outer_filter():
    title = "按用户取最新一条消息，时间相同取编号最大的一条"
    sql = """-- report
WITH ranked AS (
    SELECT user_id, body,
        ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY sent_at DESC, id DESC) AS rn
    FROM messages
)
SELECT user_id, body FROM ranked WHERE rn = 1;"""
    (hit,) = evidence(title, sql)
    assert hit.strength == "high" and hit.line_start == 2
    assert evidence("求每个用户的平均值", sql) == []
    for old, new in [
        ("PARTITION BY user_id", "PARTITION BY day"),
        ("SELECT user_id, body FROM ranked", "SELECT 1 FROM ranked"),
        ("sent_at DESC", "sent_at ASC"),
        ("sent_at DESC", "score DESC"),
        ("id DESC", "id ASC"),
        ("rn = 1", "id = 1"),
        ("rn = 1", "rn = 2"),
        ("FROM ranked", "FROM unrelated"),
    ]:
        assert evidence(title, sql.replace(old, new))[0].strength == "medium"
