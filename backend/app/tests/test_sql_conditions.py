"""Synthetic source only. No SQL or candidate Python is executed."""

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.sql_conditions import assess_sql

AGG = "按活动统计报名数量"
RELATION = "设计活动和报名记录的关系表，防重且持久化"
DDL = """CREATE TABLE events(id INTEGER PRIMARY KEY);
CREATE TABLE signups (
  event_id INTEGER NOT NULL REFERENCES events(id),
  member_id INTEGER NOT NULL,
  UNIQUE(event_id, member_id)
);
"""
WRITER = """def save(conn, member_id, event_id):
    conn.execute("INSERT INTO signups VALUES (?, ?)", (event_id, member_id))
    conn.commit()
"""


def assess(title, sql="", code=""):
    return assess_sql(
        title, [ProjectFileSnapshot("ddl.sql", sql), ProjectFileSnapshot("repo.py", code)], []
    )


@pytest.mark.parametrize(
    "query",
    [
        "CREATE TABLE signups (id INTEGER PRIMARY KEY);",
        "SELECT COUNT(*) FROM pets GROUP BY event_id",
        "SELECT 'SELECT count(*) FROM signups GROUP BY event_id';",
        "SELECT 'example;\nSELECT count(*) FROM signups GROUP BY event_id;\n';",
        "-- SELECT count(*) FROM signups GROUP BY event_id",
        "/* SELECT COUNT(*) FROM signups GROUP BY event_id */",
        "SELECT COUNT(*) FROM signups GROUP BY (event_id",
    ],
)
def test_counterexamples(query):
    assert assess(AGG, query) == []


@pytest.mark.parametrize("sep", [" ", "\n", "\r\n"])
def test_aggregate_statement_and_first_line_stay_aligned(sep):
    q = "SELECT COUNT(*) FROM signups GROUP BY event_id".replace(" ", sep)
    (hit,) = assess(AGG, "-- SQL\n\n" + q + ";")
    assert hit.strength == "high"
    assert hit.line_start == 3
    assert hit.snippet == (q + ";").splitlines()[0]


def test_only_query_in_execute_counts():
    q = "SELECT event_id, COUNT(*) FROM registrations GROUP BY event_id"
    assert not assess(AGG, code=f'memo="{q}"')
    (hit,) = assess(AGG, code=f'db.execute("{q}")')
    assert hit.strength == "high"


def test_conditions_cannot_be_mixed_across_queries():
    q = (
        "SELECT COUNT(*) FROM signups GROUP BY user_id;\n"
        "SELECT event_id FROM signups GROUP BY event_id;"
    )
    hits = assess(AGG, q)
    assert hits and all(h.strength == "medium" for h in hits)


def test_order_query_requires_requested_dimensions_and_null_handling():
    title = "按日期和商品汇总订单，正确处理重复记录及空值。"
    q = "SELECT COUNT(DISTINCT id) FROM orders WHERE id IS NOT NULL GROUP BY order_day,product_id"
    assert assess(title, q)[0].strength == "high"
    assert assess(title, q.replace(",product_id", ""))[0].strength == "medium"
    assert assess(title, q.replace("DISTINCT ", ""))[0].strength == "medium"
    assert assess(title, q.replace("WHERE id IS NOT NULL", ""))[0].strength == "medium"


@pytest.mark.parametrize(
    "code",
    [
        "",
        WRITER.replace("conn.commit()", "another.commit()"),
        WRITER.replace("conn.commit()", "conn = connect(other)\n    conn.commit()"),
        WRITER.replace("conn.commit()", "conn: Database = other\n    conn.commit()"),
        WRITER.replace("conn.commit()", "conn.rollback()"),
        WRITER.replace("signups", "pets"),
        WRITER.replace("def save", "def test_save"),
        WRITER.replace(
            "    conn.execute", "    conn = sqlite3.connect(':memory:')\n    conn.execute"
        ),
        WRITER.replace("    conn.commit()", "def save_elsewhere(conn): conn.commit()"),
        "db.commit()\ndb.execute('INSERT INTO signups VALUES (1,2)')",
    ],
)
def test_table_definition_does_not_prove_persistence(code):
    first, *other = assess(RELATION, DDL, code)
    assert first.strength == "medium"
    assert all(ref.strength != "high" for ref in other)
    assert "提交" in first.explanation


def test_related_tables_and_write_in_another_file():
    main, write, parent = assess(RELATION, DDL, WRITER)
    assert main.strength == "high"
    assert (main.line_start, write.line_start, parent.line_start) == (2, 2, 1)
    assert write.file_path == "repo.py"
    assert (
        assess(RELATION, DDL.replace(" REFERENCES events(id)", ""), WRITER)[0].strength == "medium"
    )
    assert (
        assess(RELATION, DDL.replace("UNIQUE(event_id, member_id)", "UNIQUE(event_id)"), WRITER)[
            0
        ].strength
        == "medium"
    )


def test_generic_title_retains_existing_detector():
    assert assess("熟悉 SQL 查询优化", DDL) is None


def test_matching_assertion_for_reopening_must_address_the_same_route():
    title = "报名接口写入数据库，重启后同一用户不能再次提交"
    app = '@app.post("/signups")\n' + WRITER
    check = """
def test_again(tmp_path):
    data = {"user": 7}
    first = TestClient(make(tmp_path))
    assert first.post("/signups", json=data).status_code == 201
    second = TestClient(make(tmp_path))
    assert second.post("/signups", json=data).status_code == 409
"""
    result = assess(title, code=app + check)
    assert result[0].strength == "high"
    assert len(result) == 2
    wrong_route = check.replace("/signups", "/orders")
    assert assess(title, code=app + wrong_route)[0].strength == "medium"


def test_subject_and_dimension_must_match_the_requirement():
    title = "按月份分组统计借阅总数"
    query = "SELECT COUNT(*) FROM loans GROUP BY loan_month"
    assert assess(title, query)[0].strength == "high"
    assert assess(title, query.replace("month", "year"))[0].strength == "medium"
    assert assess(title, query.replace("loans", "pets")) == []


def test_business_sum_requires_measure_dimension_and_filter():
    title = "按门店汇总已完成订单的销售总额，排除已取消订单"
    q = "SELECT SUM(amount) FROM orders WHERE status='completed' GROUP BY store_id"
    assert assess(title, q)[0].strength == "high"
    for wrong in [
        q.replace(" WHERE status='completed'", ""),
        q.replace("completed", "cancelled"),
        q.replace("status=", "note="),
        q.replace("store_id", "customer_id"),
        q.replace("SUM(amount)", "SUM(id)"),
        q.replace("SUM(amount)", "COUNT(*)"),
        q.replace(" GROUP BY", " OR 1=1 GROUP BY"),
        q.replace(" WHERE status='completed'", " /* WHERE status='completed' */"),
    ]:
        assert all(hit.strength != "high" for hit in assess(title, wrong))


def test_order_by_must_target_the_requested_aggregate_and_direction():
    title = "从订单表 orders 中按门店 store_id 汇总已完成订单的金额 amount，并按总金额降序排列"
    q = (
        "SELECT store_id, SUM(amount) AS total_amount, COUNT(*) AS volume FROM orders "
        "WHERE status = 'completed' GROUP BY store_id"
    )
    for suffix in ["", " ORDER BY total_amount ASC", " ORDER BY volume DESC", " ORDER BY id DESC"]:
        assert assess(title, q + suffix + ";")[0].strength == "medium"
    for field in ["total_amount", "SUM(amount)"]:
        assert assess(title, q + f" ORDER BY {field} DESC;")[0].strength == "high"
    assert assess(title.replace("降序", "升序"), q + " ORDER BY total_amount")[0].strength == "high"


def test_outstanding_loans_require_null_filter_and_group_count_threshold():
    title = (
        "从借阅表 loans 中按 student_id 统计未归还记录数，"
        "仅返回未归还记录至少 3 条的学生及其未归还记录数"
    )
    q = (
        "SELECT student_id, COUNT(*) AS outstanding_count FROM loans "
        "WHERE returned_at IS NULL GROUP BY student_id HAVING COUNT(*) >= 3;"
    )
    assert assess(title, q)[0].strength == "high"
    for wrong in [
        q.partition(" HAVING")[0],
        q.replace(">= 3", "> 3"),
        q.replace(">= 3", ">= 2"),
        q.replace("IS NULL", "IS NOT NULL"),
        q.replace("returned_at", "created_at"),
        q.replace(" WHERE returned_at IS NULL", ""),
        q.replace("GROUP BY student_id", "GROUP BY book_id"),
        q.replace("HAVING COUNT(*)", "HAVING SUM(id)"),
    ]:
        assert assess(title, wrong)[0].strength == "medium"
