"""Cross-detector invariants. None of the example project code is run."""

from types import SimpleNamespace
from uuid import UUID

import pytest

from app.agents.contracts import plan_deployment_outcome_error
from app.tools.cited_facts import check_cited_facts
from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.evidence_levels import REDIS_VERSION, VERSION, _rule_classification
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.resume_parser import parse_resume


def _item(skill, title, files, resume="", references=()):
    req = RequirementInput(UUID(int=1), title, skill, 1)
    return match_candidate(
        [req], parse_resume(resume), files, reference_files=list(references)
    ).items[0]


def test_only_direct_evidence_in_one_version_can_complete_a_requirement():
    ddl = ProjectFileSnapshot(
        f"{UUID(int=1)}/schema.sql",
        "CREATE TABLE bookings (room_id INTEGER, start_at TEXT, UNIQUE(room_id, start_at));",
    )
    code = (
        'def add(conn, data):\n    conn.execute("INSERT INTO bookings VALUES (?, ?)", data)\n'
        "    conn.commit()\n"
    )
    source = ProjectFileSnapshot(f"{UUID(int=1)}/store.py", code)
    other = ProjectFileSnapshot(f"{UUID(int=2)}/store.py", code)
    title = "设计预约表，防重并持久化"
    assert _item("SQL", title, [ddl, source]).verdict == "supported"
    assert _item("SQL", title, [ddl, other]).verdict == "partial"
    assert _item("SQL", title, [ddl], references=[other]).verdict == "partial"


def test_unrelated_clues_are_not_the_primary_source_and_cannot_earn_points():
    files = [ProjectFileSnapshot("schema.sql", "CREATE TABLE pets (name TEXT);")]
    result = _item("SQL", "设计活动报名关系表，防重并持久化", files)
    assert result.evidence is None and result.rule_base_score == 0
    assert result.verdict == "gap" and result.evidence_list
    assert all(e.evidence_type == "retrieved_context" for e in result.evidence_list)
    claimed = _item("SQL", "设计活动报名关系表，防重并持久化", files, "使用 SQL 设计报名表")
    assert claimed.evidence is None and claimed.verdict == "claimed_only"


@pytest.mark.parametrize("text", ["不会 Python。", "Python 没有实践经验。", "从未学过 Python。"])
def test_negative_resume(text):
    assert not any(c.skill == "Python" for c in parse_resume(text))
    assert any(c.skill == "Python" for c in parse_resume(text + "我用 Python 编写脚本。"))


def test_historical_partial_classification_does_not_change():
    snapshot = dict(skill="SQL", evidence=dict(evidenceType="sql_query", unitComplete=True))
    for version, level in ((REDIS_VERSION, 3), (VERSION, 2)):
        result = _rule_classification(snapshot, "partial", version=version)
        assert result["evidence_level"] == level
        assert result["evidence_level_version"] == version


@pytest.mark.parametrize(
    "join,room,expected",
    [
        ("and", "r.room_id == b.room_id and ", "supported"),
        ("or", "r.room_id == b.room_id and ", "partial"),
        ("and", "", "partial"),
    ],
)
def test_overlap_is_about_two_intervals_in_the_same_room(join, room, expected):
    code = f"""from fastapi import FastAPI, HTTPException
app = FastAPI()
slots = []
@app.post('/reservations')
def reserve(b):
    if b.end <= b.start:
        raise HTTPException(422)
    for r in slots:
        if {room}r.start < b.end {join} b.start < r.end:
            raise HTTPException(409)
    slots.append(b)
    return b
"""
    title = "预约创建接口，校验结束时间晚于开始时间，拒绝同一会议室的重叠预约"
    assert _item("FastAPI", title, [ProjectFileSnapshot("api.py", code)]).verdict == expected


@pytest.mark.parametrize("op,expected", [("and", "supported"), ("or", "partial")])
def test_filter_must_require_all_predicates_on_the_record(op, expected):
    code = (
        "def filter_orders(rows):\n"
        f"    return [x.id for x in rows if x.status == 'paid' {op} x.amount > 0]\n"
    )
    title = "过滤已付款且金额大于零的订单，返回编号"
    item = _item("Python", title, [ProjectFileSnapshot("service.py", code)])
    assert item.verdict == expected


@pytest.mark.parametrize(
    "claim",
    [
        "需要注意，代码建立了组合主键(foo, bar)",
        "已经建立联合主键(eventId, userId)",
        "现有代码采用组合唯一约束（活动编号，学号）",
        "代码中已使用了 event_id 和 user_id 的复合主键",
    ],
)
def test_hedge_does_not_hide_a_false_key_claim(claim):
    cites = [SimpleNamespace(snippet="CREATE TABLE t (PRIMARY KEY (room_id, start_at));")]
    with pytest.raises(ValueError, match="composite key"):
        check_cited_facts(claim, cites, prospective=True)
    check_cited_facts("现有代码创建了复合主键(room_id, start_at)。", cites)
    check_cited_facts("下一步增加组合唯一约束（活动编号，学号）。", cites, prospective=True)


@pytest.mark.parametrize(
    "test",
    [
        "assert r.status_code == 409",
        "self.assertTrue(r.status_code == 409)",
        "assert r.status_code in (409, 422)",
        "self.assertEqual(409, r.status_code)",
    ],
)
def test_http_claim_must_match_a_positive_cited_assertion(test):
    check_cited_facts("断言了 HTTP 409。", [SimpleNamespace(snippet=test)])
    with pytest.raises(ValueError, match="status assertion"):
        check_cited_facts(
            "代码已经断言 HTTP 409。",
            [
                SimpleNamespace(
                    snippet="assert not (r.status_code == 409)  # assert r.status_code == 409"
                )
            ],
            prospective=True,
        )
    check_cited_facts("建议增加 HTTP 409 的断言。", [], prospective=True)


def test_source_does_not_prove_runtime_even_with_a_record_request():
    assert plan_deployment_outcome_error(
        "检查表", ["执行并记录运行结果"], ["源码存在说明系统已经上线。"]
    )
    assert not plan_deployment_outcome_error(
        "检查表", ["执行并记录运行结果"], ["源码存在不能证明系统已经上线。"]
    )


def test_explicit_endpoint_requires_method_path_and_status():
    title = "实现GET /items/{key} 按编号查询，找不到时返回 404"
    code = """from fastapi import FastAPI, HTTPException
app = FastAPI()
@app.get('/items/{key}')
def lookup(key: int):
    if key not in records:
        raise HTTPException(404)
    return records[key]
"""

    def verdict(source):
        return _item("FastAPI", title, [ProjectFileSnapshot("app.py", source)]).verdict

    assert verdict(code) == "supported"
    assert verdict(code.replace("app.get", "app.post")) == "gap"
    assert verdict(code.replace("/items/{key}", "/items/{key}/")) == "supported"
    assert verdict(code.replace("items", "orders")) == "gap"
    assert verdict(code.replace("404", "500")) == "partial"
    assert verdict(code.replace("records[key]", "{}")) == "partial"


def test_ordered_filter_requires_sort_key_direction_and_threshold():
    title = "过滤库存不超过 8 件的商品，按库存从大到小"
    code = """def list_items(rows):
    return sorted([p for p in rows if p.stock <= 8], key=lambda p:p.stock, reverse=True)
"""

    def verdict(source):
        return _item("Python", title, [ProjectFileSnapshot("app.py", source)]).verdict

    assert verdict(code) == "supported"
    for old, new in [("<= 8", "< 8"), ("True", "False"), (":p.stock", ":p.price")]:
        assert verdict(code.replace(old, new)) == "partial"


def test_grouped_amount_is_not_proved_by_arbitrary_code_or_an_unfiltered_total():
    title = "按部门汇总已付款的金额"
    code = """def summarize(entries):
    result = {}
    for e in entries:
        if not e.is_paid:
            continue
        dept = e.dept_id
        result[dept] = result.get(dept, 0) + e.amount
    return result
"""

    def verdict(source):
        return _item("Python", title, [ProjectFileSnapshot("helpers.py", source)]).verdict

    assert verdict(code) == "supported"
    assert verdict("def ping(text): return text.strip()") == "gap"
    for old, new in [("not e.is_paid", "e.is_paid"), ("dept_id", "name"), ("amount", "tax")]:
        assert verdict(code.replace(old, new)) == "partial"
