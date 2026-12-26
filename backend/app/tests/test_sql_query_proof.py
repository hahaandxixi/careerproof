"""Static evidence checks using authored strings only. Never execute the submitted SQL."""

from unittest.mock import patch
from uuid import UUID

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot, find_evidence
from app.tools.evidence_quota import EvidenceQuotaPolicy
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.sql_conditions import assess_sql

READ = (
    "从 quotes 表选出 unit_price 在 3.5 至 81 之间（含两端）的记录，"
    "返回 code 和 unit_price，保留重复行"
)
QUERY = "SELECT q.code, q.unit_price\nFROM quotes AS q\nWHERE q.unit_price BETWEEN 3.5 AND 81"
DDL = "CREATE TABLE quotes(code TEXT, unit_price NUMERIC)"


def proof(title, query, schema=""):
    return assess_sql(
        title,
        [ProjectFileSnapshot("query.sql", query), ProjectFileSnapshot("tables.sql", schema)],
        [],
    )


def green(title, query, schema=""):
    hits = proof(title, query, schema)
    assert hits is not None
    return bool(hits and hits[0].strength == "high")


@pytest.mark.parametrize(
    "title", [READ, "按价格筛选 3 到 42 元的记录", "查询所有订单", "从数据表查出金额大于 2 的订单"]
)
def test_definitions_are_never_query_proof(title):
    assert proof(title, "", DDL) == []
    assert proof(title, "", "CREATE TABLE orders(id INTEGER, amount INTEGER)") == []


def test_table_creation_still_works():
    assert green("创建订单表", "", "CREATE TABLE orders(id INTEGER PRIMARY KEY)")
    assert not green("创建订单表", "", DDL)


@pytest.mark.parametrize("schema", ["", DDL, "CREATE TABLE authors(name TEXT)"])
@pytest.mark.parametrize(
    "comparison",
    [
        "q.unit_price BETWEEN 3.5 AND 81",
        "q.unit_price <= 81 AND q.unit_price>=3.5",
        "3.5 <= q.unit_price AND 81 >= q.unit_price",
    ],
)
def test_range_is_proved_by_the_read_itself(comparison, schema):
    query = QUERY.partition("WHERE")[0] + "WHERE " + comparison
    for text in [query, query.replace("\n", " ")]:
        first, *_ = proof(READ, "-- notes\n" + text, schema)
        assert (first.strength, first.file_path, first.line_start) == ("high", "query.sql", 2)


@pytest.mark.parametrize(
    "bad",
    [
        QUERY.replace("BETWEEN 3.5 AND 81", "> 3.5 AND q.unit_price <= 81"),
        QUERY.replace("BETWEEN 3.5 AND 81", ">= 3.5 AND q.unit_price < 81"),
        QUERY.replace("BETWEEN 3.5 AND 81", ">= 3.5 AND fee <= 81"),
        QUERY.replace("81", "810"),
        QUERY.replace("quotes", "other"),
        QUERY.replace("WHERE q.unit_price", "WHERE q.tax"),
        QUERY.replace("WHERE q.", "WHERE ghost."),
        QUERY.replace("q.code", "q.tax AS code"),
        QUERY.replace("q.unit_price\nFROM", "q.tax\nFROM"),
        QUERY.replace("SELECT", "SELECT DISTINCT"),
        QUERY + " GROUP BY q.code, q.unit_price",
        QUERY + " AND q.qty > 0",
        QUERY + " OR 1=1",
        QUERY + " LIMIT 1",
        QUERY.replace("WHERE", "-- WHERE"),
        QUERY.partition("WHERE")[0]
        + "WHERE q.unit_price >= 3.5; SELECT code,unit_price FROM quotes WHERE unit_price<=81",
        "SELECT '" + QUERY + "'",
    ],
)
def test_incomplete_or_different_range_is_not_green(bad):
    assert not green(READ, bad, DDL)


def test_opposite_endpoints_and_python_execute():
    title = "查询价格在 2 到 45 元之间（不含两端）的记录"
    sql = "SELECT * FROM products WHERE price > 2 AND price < 45"
    assert green(title, sql)
    assert not green(title, sql.replace(">", ">="))
    assert not green(title, sql.replace("price", "discount"))
    assert not green(title, sql.replace("price", "cents"))
    assert (
        assess_sql(title, [ProjectFileSnapshot("db.py", f"db.execute('{sql}')")], [])[0].strength
        == "high"
    )
    assert assess_sql(title, [ProjectFileSnapshot("db.py", f"doc = '{sql}'")], []) == []


def test_single_predicate_must_match_the_column_and_operator():
    title = "查询订单表中金额不低于 150 的记录"
    sql = "SELECT * FROM orders WHERE amount >= 150"
    assert green(title, sql)
    assert not green(title, sql.replace("amount", "cost"))
    assert not green(title, sql.replace(">=", ">"))
    assert not green(title, sql.replace("150", "15"))


def test_explicit_condition_and_multiplicity_in_sum():
    title = "从 sales 表按 shop 汇总 status 为 'Paid' 的全部 units，返回 shop 和数量总和"
    sql = "SELECT shop, SUM(units) FROM sales WHERE status='Paid' GROUP BY shop"
    ddl = "CREATE TABLE sales(shop TEXT, units INT NOT NULL, status TEXT, fee INT)"
    assert green(title, sql)
    assert green(title, sql.replace(" GROUP", " AND units IS NOT NULL GROUP"), ddl)
    for wrong in [
        sql.replace("Paid", "paid"),
        sql.replace("status", "memo"),
        sql.replace("units", "fee"),
        sql.replace("SUM(units)", "COUNT(units)"),
        sql.replace("units", "DISTINCT units"),
        sql.replace("sales", "invoices"),
        sql.replace(" GROUP", " AND fee IS NOT NULL GROUP"),
        sql.replace(" GROUP", " AND fee > 0 GROUP"),
        sql.replace(" GROUP", " OR 1=1 GROUP"),
        sql.replace("shop,", ""),
        sql + ", fee",
    ]:
        assert not green(title, wrong, ddl)


def test_preserve_and_deduplicate_are_opposites():
    title = "按 region 和 month 分组汇总样本的 weight，重复值逐条计入"
    sql = "SELECT region, month, SUM(weight) FROM samples GROUP BY month, region"
    once = title.replace("逐条计入", "只计一次")
    distinct = sql.replace("weight", "DISTINCT weight")
    assert green(title, sql) and not green(title, distinct)
    assert green(once, distinct) and not green(once, sql)
    assert not green(title, sql.replace("weight", "tax"))
    assert not green(title, sql + " LIMIT 1")


COUNT_ALL = "按 dept 统计 tickets 表全部记录数，owner 为空也要计入"
COUNT_SQL = "SELECT dept, COUNT(*) FROM tickets GROUP BY dept"
KEY_DDL = "CREATE TABLE tickets(tid INTEGER PRIMARY KEY, dept TEXT, owner TEXT)"


def test_nullable_count_cannot_prove_all_rows():
    column = COUNT_SQL.replace("*", "owner")
    filtered = COUNT_SQL.replace(" GROUP", " WHERE owner IS NOT NULL GROUP")
    filled = "按 dept 统计 tickets 表中 owner 不为空的记录数"
    assert green(COUNT_ALL, COUNT_SQL) and not green(filled, COUNT_SQL)
    for q in [column, filtered]:
        assert not green(COUNT_ALL, q, KEY_DDL) and green(filled, q)
    assert not green(COUNT_ALL, COUNT_SQL.replace("*", "DISTINCT owner"), KEY_DDL)
    assert not green(filled, column.replace("owner", "dept"))
    assert not green(filled, filtered.replace("owner", "dept"))
    assert not green(COUNT_ALL, COUNT_SQL.replace("tickets", "other"))


def test_nonnull_requires_corresponding_column_and_version():
    by_id = COUNT_SQL.replace("*", "tid")
    assert green(COUNT_ALL, by_id, KEY_DDL)
    assert not green(COUNT_ALL, by_id)
    assert not green(COUNT_ALL, by_id, KEY_DDL.replace("tickets", "other"))
    assert not green(COUNT_ALL, by_id, KEY_DDL.replace("PRIMARY KEY", "UNIQUE"))
    assert not green(COUNT_ALL, by_id, KEY_DDL + "; CREATE TABLE tickets(tid INTEGER)")
    req = RequirementInput(UUID(int=8), COUNT_ALL, "SQL", 3)
    query = ProjectFileSnapshot(f"{UUID(int=1)}/report.sql", by_id)
    schema = ProjectFileSnapshot(f"{UUID(int=2)}/schema.sql", KEY_DDL)
    with patch.object(EvidenceQuotaPolicy, "from_settings", return_value=EvidenceQuotaPolicy()):
        for files, refs in [([query, schema], []), ([query], [schema]), ([], [query, schema])]:
            (item,) = match_candidate([req], [], files, reference_files=refs).items
            assert item.verdict != "supported"
            assert not item.evidence or item.evidence.provenance == "portfolio"


PARENT = "CREATE TABLE accounts(account_id INTEGER PRIMARY KEY, amount INTEGER NOT NULL);"
CHILD = (
    "CREATE TABLE logs(log_id INTEGER PRIMARY KEY, "
    "account_id INTEGER NOT NULL REFERENCES accounts(account_id), status TEXT);"
)


def test_preserve_empty_groups_with_status_on_nullable_side():
    title = "按 account_id 统计状态为 'valid' 的记录数，没有记录也要显示 0"
    sql = (
        "SELECT a.account_id, COUNT(l.log_id) FROM accounts a "
        "LEFT JOIN logs l ON a.account_id=l.account_id AND l.status='valid' GROUP BY a.account_id"
    )
    case = sql.replace("l.log_id", "CASE WHEN l.status='valid' THEN 1 END").replace(
        " AND l.status='valid'", ""
    )
    ddl = PARENT + CHILD
    assert green(title, sql, ddl) and green(title, case, ddl)
    for wrong in [
        sql.replace("LEFT ", ""),
        sql.replace("l.log_id", "*"),
        sql.replace("l.log_id", "a.account_id"),
        sql.replace("l.log_id", "l.unknown_id"),
        sql.replace("l.status", "a.status"),
        sql.replace(" AND ", " WHERE "),
        sql.replace("valid", "invalid"),
        sql.replace("=l.account_id", "=l.log_id"),
        case.replace("1 END", "1 ELSE 0 END"),
    ]:
        assert not green(title, wrong, ddl)


def test_count_once_per_key_does_not_mean_distinct_amount():
    title = (
        "按 account_id 关联 accounts 和 logs，汇总至少有一次状态为 'valid' 的记录的总金额，"
        "每个 account_id 只计一次"
    )
    prefix = "SELECT SUM(a.amount) FROM accounts a "
    exists = (
        prefix
        + "WHERE EXISTS (SELECT 1 FROM logs l WHERE l.account_id=a.account_id AND l.status='valid')"
    )
    unique = (
        prefix + "JOIN (SELECT DISTINCT account_id FROM logs WHERE status='valid') l "
        "ON a.account_id=l.account_id"
    )
    ddl = PARENT + CHILD
    assert green(title, exists, ddl) and green(title, unique, ddl)
    for wrong in [
        exists.replace("a.amount", "DISTINCT a.amount"),
        exists.replace("valid", "invalid"),
        exists.replace("a.account_id", "l.account_id"),
        unique.replace("DISTINCT ", ""),
        unique.replace("l.account_id", "l.log_id"),
        unique.replace("amount", "account_id"),
        prefix + "JOIN logs l ON l.account_id=a.account_id AND l.status='valid'",
    ]:
        assert not green(title, wrong, ddl)


def test_additional_conditions_cannot_be_silently_dropped():
    query = "SELECT price FROM products WHERE price >= 27"
    title = "筛选价格大于等于 27 且小于 36 元的商品"
    assert not green(title, query)
    assert green(title, query + " AND price < 36")
    assert not green(title, query + " AND price <= 36")
    assert not green(title, query.replace("SELECT price", "SELECT 1") + " AND price < 36")
    assert not green("查询价格大于等于 27 且库存大于 5 的商品", query)
    assert not green(
        "查询 status 为 'valid' 且 level 为 'gold' 的记录",
        "SELECT * FROM accounts WHERE status = 'valid'",
    )


def test_explicit_table_and_key_instructions_cannot_be_swapped():
    assert not green("创建 invoices 表", "", "CREATE TABLE suppliers(id INT)")
    assert not green("创建订单表并查询所有订单", "", "CREATE TABLE orders(id INT)")
    title = "按产线统计批次数量，每条产线的同一批次只计一次"
    query = "SELECT line_id, COUNT(DISTINCT batch_id) FROM jobs GROUP BY line_id"
    assert green(title, query)
    assert not green(title, query.replace("batch_id", "operator_id"))
    assert not green(title, query.replace("DISTINCT ", ""))
    assert not green("汇总订单总金额，每笔订单只计一次", "SELECT SUM(DISTINCT amount) FROM orders")


def test_required_all_rows_cannot_be_narrowed_by_an_extra_predicate():
    title = "按门店汇总所有已完成订单的销售总额"
    query = "SELECT store_id, SUM(amount) FROM orders WHERE status='completed' GROUP BY store_id"
    assert green(title, query)
    assert not green(title, query.replace(" GROUP", " AND discount > 0 GROUP"))


def test_real_field_must_be_projected_and_table_alias_bound():
    title = "按价格筛选 8 到 16 元的记录"
    assert green(title, "SELECT * FROM offers WHERE price BETWEEN 8 AND 16")
    assert not green(title, "SELECT * FROM offers WHERE tax BETWEEN 8 AND 16")
    assert not green(title, "SELECT NULL FROM offers WHERE price BETWEEN 8 AND 16")
    assert not green(READ, QUERY.replace("q.code", "other.code"))
    assert not green(READ, QUERY.replace("q.code", "q.code, q.unrelated"))


def test_filtered_read_requires_all_known_predicates():
    title = "查询已完成订单"
    sql = "SELECT id FROM orders WHERE status='completed'"
    assert green(title, sql)
    assert not green(title, sql.replace("status", "memo"))
    assert not green(title, sql + " AND fee > 0")
    price = "SELECT price FROM products WHERE price BETWEEN 30 AND 50"
    assert not green("查询价格在 30 至 50 元且库存大于 0 的商品", price)
    assert not green("查询价格在 30 至 50 元的已完成订单", price.replace("products", "orders"))


def test_named_aggregation_requires_output_keys_and_correct_measure():
    title = "按区域和日期统计总升数，列出区域、日期和总升数，相同读数逐条计入"
    query = "SELECT region, day, SUM(liters) FROM readings GROUP BY region, day"
    assert green(title, query)
    assert not green(title, query.replace("region, day, ", ""))
    assert not green(title, query.replace("liters", "cost"))


def test_a_check_expression_does_not_prove_non_null():
    schema = KEY_DDL.replace("owner TEXT", "owner TEXT CHECK(owner IS NOT NULL OR tid > 0)")
    assert not green(COUNT_ALL, COUNT_SQL.replace("*", "owner"), schema)
    assert green(COUNT_ALL, COUNT_SQL.replace("*", "tid"), schema)


@pytest.mark.parametrize("expression", ["MAX(cost)", "SUM(cost)", "AVG(cost)"])
def test_entity_count_cannot_be_replaced_by_an_unrelated_metric(expression):
    title = "按 dept 统计 tickets 表中的全部工单，返回 dept 和工单数"
    assert green(title, COUNT_SQL)
    assert not green(title, COUNT_SQL.replace("COUNT(*)", expression))


@pytest.mark.parametrize(
    "measure,correct,other",
    [
        ("总金额", "amount", "deposit_amount"),
        ("总升数", "litres", "discarded_litres"),
        ("总量", "quantity", "reserved_quantity"),
    ],
)
def test_measure_role_cannot_be_inferred_from_a_shared_suffix(measure, correct, other):
    title = f"按门店统计{measure}，列出门店和{measure}"
    sql = f"SELECT store_id, SUM({correct}) FROM inventory GROUP BY store_id"
    assert green(title, sql)
    assert not green(title, sql.replace("store_id, ", ""))
    assert not green(title, sql.replace(correct, other))


def test_security_identifier_is_not_any_code():
    title = "列出价格在 2 到 9 元之间的股票代码和价格"
    sql = "SELECT stock_code, price FROM quotes WHERE price BETWEEN 2 AND 9"
    assert green(title, sql)
    assert not green(title, sql.replace("stock_code", "market_code AS stock_code"))


@pytest.mark.parametrize(
    "condition, request_text, counted",
    [
        ("t.phase='open'", "phase 为 'open'", "phase"),
        ("t.phase='open' AND phase IS NOT NULL", "phase 为 'open'", "t.phase"),
        ("t.score BETWEEN 4 AND 7", "score 在 4 到 7 之间", "score"),
        ("8 <= t.score", "score 不低于 8", "t.score"),
    ],
)
def test_only_required_predicate_proves_nonnull_on_its_own_column(condition, request_text, counted):
    title = f"按 dept 统计 tickets 表中{request_text}的全部记录数"
    sql = f"SELECT dept, COUNT({counted}) FROM tickets t WHERE {condition} GROUP BY dept"
    assert green(title, sql)
    assert green(title, sql.replace(f"COUNT({counted})", "COUNT(*)"))
    assert not green(title, sql.replace(f"COUNT({counted})", "COUNT(t.owner)"))
    assert not green(title, sql.replace(f"COUNT({counted})", "COUNT(other.phase)"))
    assert not green(title, sql.replace(" GROUP", " OR t.owner IS NULL GROUP"))
    assert not green(title, sql.replace(" GROUP", " AND t.owner IS NOT NULL GROUP"))


def test_unproven_nullability_is_distinct_from_missing_query():
    assert proof(COUNT_ALL, "", KEY_DDL) == []
    (hit,) = proof(COUNT_ALL, COUNT_SQL.replace("*", "tid"))
    assert hit.strength == "medium" and hit.evidence_type == "sql_query"
    assert "tickets.tid" in hit.explanation and "COUNT(*)" in hit.explanation
    assert "非空" in hit.explanation and "同一版本" in hit.explanation
    (declared,) = proof(COUNT_ALL, COUNT_SQL.replace("*", "owner"), KEY_DDL)
    assert "COUNT(*)" in declared.explanation and "补充" not in declared.explanation
    assert not green(COUNT_ALL, COUNT_SQL.replace(" GROUP", " WHERE tid IS NOT NULL GROUP"))


def test_unrequested_null_filter_can_remove_a_group_even_if_sum_ignores_nulls():
    title = "按 dept 汇总 phase 为 'open' 的全部 units，返回 dept 和数量总和"
    sql = (
        "SELECT dept, SUM(units) FROM tickets "
        "WHERE phase='open' AND units IS NOT NULL GROUP BY dept"
    )
    (hit,) = proof(title, sql)
    assert hit.strength == "medium" and "tickets.units" in hit.explanation
    assert "分组" in hit.explanation and "非空" in hit.explanation
    assert green(title, sql.replace(" AND units IS NOT NULL", ""))
    assert green(title, sql, "CREATE TABLE tickets(dept TEXT, phase TEXT, units INT NOT NULL)")
    assert not green(title, sql, "CREATE TABLE tickets(dept TEXT, phase TEXT, units INT)")


@pytest.mark.parametrize("counted", ["l.account_id", "l.status", "l.log_id"])
def test_left_join_distinguishes_join_proof_from_count_column_proof(counted):
    title = "按 account_id 统计状态为 'valid' 的记录数，没有记录也要显示 0"
    sql = (
        f"SELECT a.account_id, COUNT({counted}) FROM accounts a "
        "LEFT JOIN logs l ON a.account_id=l.account_id AND l.status='valid' GROUP BY a.account_id"
    )
    (hit,) = proof(title, sql)
    assert hit.strength == "medium"
    assert "accounts.account_id" in hit.explanation and "logs.account_id" in hit.explanation
    assert "主键" in hit.explanation and "外键" in hit.explanation
    assert ("logs.log_id" in hit.explanation) == (counted == "l.log_id")
    ddl = PARENT + CHILD.replace("log_id INTEGER PRIMARY KEY", "log_id INTEGER")
    assert green(title, sql, ddl) == (counted != "l.log_id")
    assert green(title, sql, PARENT + CHILD)
    assert not green(title, sql.replace("l.status=", "l.status<>"), ddl)
    assert not green(title, sql.replace(f"COUNT({counted})", "COUNT(*)"), ddl)


def test_conditional_count_needs_no_child_id_but_still_needs_parent_identity():
    title = "按 account_id 统计状态为 'valid' 的记录数，没有记录也要显示 0"
    sql = (
        "SELECT a.account_id, COUNT(CASE WHEN l.status='valid' THEN 1 END) FROM accounts a "
        "LEFT JOIN logs l ON a.account_id=l.account_id GROUP BY a.account_id"
    )
    (hit,) = proof(title, sql)
    assert hit.strength == "medium" and "CASE" in hit.explanation
    assert "accounts.account_id" in hit.explanation and "主键" in hit.explanation
    assert "非空" not in hit.explanation
    assert green(title, sql, PARENT + CHILD.replace("log_id INTEGER PRIMARY KEY, ", ""))


@pytest.mark.parametrize("method", ["EXISTS", "DISTINCT"])
def test_semijoin_prevents_child_fanout_but_does_not_prove_parent_uniqueness(method):
    title = (
        "按 account_id 关联 accounts 和 logs，汇总至少有一次状态为 'valid' 的记录的总金额，"
        "每个 account_id 只计一次"
    )
    sql = "SELECT SUM(a.amount) FROM accounts a " + (
        "WHERE EXISTS (SELECT 1 FROM logs l WHERE l.account_id=a.account_id AND l.status='valid')"
        if method == "EXISTS"
        else "JOIN (SELECT DISTINCT account_id FROM logs WHERE status='valid') l "
        "ON a.account_id=l.account_id"
    )
    (hit,) = proof(title, sql)
    assert hit.strength == "medium" and method in hit.explanation
    assert "accounts.account_id" in hit.explanation and "唯一" in hit.explanation
    assert "logs.account_id" in hit.explanation and "外键" in hit.explanation
    assert not green(title, sql, PARENT.replace("PRIMARY KEY", "") + CHILD)
    no_link = PARENT + CHILD.replace(" REFERENCES accounts(account_id)", "")
    (unlinked,) = proof(title, sql, no_link)
    assert unlinked.strength == "medium" and "外键" in unlinked.explanation
    assert "主键" not in unlinked.explanation and "仍可能有多行" not in unlinked.explanation
    assert green(title, sql, PARENT + CHILD)


def test_verified_status_filter_can_prove_its_own_count_but_null_filter_cannot():
    title = "按门店统计所有已完成订单的记录数"
    sql = "SELECT store_id, COUNT(status) FROM orders WHERE status='completed' GROUP BY store_id"
    assert green(title, sql)
    assert green(title, sql.replace("COUNT(status)", "COUNT(1)"))
    assert not green(title, sql.replace("COUNT(status)", "COUNT(note)"))
    assert not green(title, sql.replace("status=", "wrong.status="))
    loans = "按部门统计所有未归还借阅记录数"
    sql = "SELECT dept, COUNT(returned_at) FROM loans WHERE returned_at IS NULL GROUP BY dept"
    assert not green(loans, sql)
    assert green(loans, sql.replace("COUNT(returned_at)", "COUNT(*)"))


def test_missing_schema_does_not_hide_wrong_join_or_wrong_status():
    title = "按 account_id 统计状态为 'valid' 的记录数，没有记录也要显示 0"
    for tail in [
        "JOIN logs l ON a.account_id=l.account_id AND l.status='valid'",
        "LEFT JOIN logs l ON a.account_id=l.account_id AND l.status='other'",
    ]:
        sql = f"SELECT a.account_id, COUNT(l.log_id) FROM accounts a {tail} GROUP BY a.account_id"
        (hit,) = proof(title, sql)
        assert hit.strength == "medium" and "表结构" not in hit.explanation


@pytest.mark.parametrize(("path", "source", "line"), [
    (
        "sales.py",
        'def total(db):\n'
        '    return db.execute("""\n'
        '        SELECT item, SUM(qty)\n'
        '        FROM sales GROUP BY item\n'
        '    """).fetchall()',
        3,
    ),
    ("summary.sql", "-- summary\nSELECT count(*)\nFROM inventory;", 2),
    ("metrics.py", 'def run(c):\n    c.execute("SELECT rate "\n              "FROM stations")', 2),
    ("users.py", 'db.execute("SELECT id FROM users WHERE id=?", (uid,))', 1),
    (
        "test_api.py",
        'def test_count(c):\n'
        '    n = c.execute(\n'
        '        "SELECT COUNT(*) FROM items"\n'
        '    ).fetchone()[0]',
        3,
    ),
    ("notes.py", 'db.execute("""\n-- SELECT example\nSELECT id\nFROM rooms""")', 3),
    ("quoted.sql", 'SELECT note\nFROM "records";', 1),
    ("parts.sql", "SELECT 1;\nFROM inventory;", None),
    ("same_line.sql", "SELECT 1; FROM inventory;", None),
    ("same_line.py", 'c.execute("SELECT 1"); c.execute("FROM inventory")', None),
    ("message.py", 'message = "SELECT id FROM inventory"', None),
    ("quoted_from.sql", "SELECT 1, 'FROM inventory';", None),
    ("comment_only.py", 'c.execute("SELECT 1 -- FROM inventory")', None),
    ("split.py", 'c.execute("SELECT id", "FROM inventory")', None),
    ("multiple.sql", "SELECT 1;\nSELECT id\nFROM inventory;", 2),
    ("different.py", 'c.execute("SELECT 1")\nc.execute("FROM foo")', None),
    ("example.py", 'note = """SELECT count(*)\nFROM sales"""', None),
    ("comment.sql", "SELECT 'literal'\n-- FROM inventory", None),
    ("literal.sql", "SELECT id,\n'FROM items';", None),
    ("broken.py", 'db.execute("""SELECT id;\nFROM orders""")', None),
    ("query.sql", "SELECT 5\n/* FROM ignored */;", None),
])
def test_query_sources_do_not_cross_statements(path, source, line):
    hits = find_evidence([ProjectFileSnapshot(path, source)], "SQL")
    assert [(e.evidence_type, e.line_start, e.strength) for e in hits] == (
        [] if line is None else [("sql_query", line, "medium")]
    )
