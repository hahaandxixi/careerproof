"""Exercise static, source-exact adjudication. Never execute uploaded Python or SQL."""

from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.evidence_context import ContextBudget, enrich_evidence
from app.tools.evidence_quota import EvidenceQuotaPolicy
from app.tools.evidence_selection import select_test_context
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.resume_parser import SkillClaim

SERVICE = """from fastapi import FastAPI
from pydantic import BaseModel, Field

class Ticket(BaseModel):
    member: str = Field(min_length=3)

def process(db, program, account):
    taken, count = db.execute(
        'SELECT MAX(member_code=?), COUNT(*) FROM signups WHERE activity_id=?',
        (account, program),
    ).fetchone()
    if taken:
        raise ValueError('duplicate')
    if count >= 20:
        raise ValueError('full')
    db.execute('INSERT INTO signups(activity_id,member_code) VALUES (?,?)', (program,account))

def build():
    api = FastAPI()
    @api.post('/classes/{number}/signups')
    def signup(number, ticket: Ticket):
        return process(store, number, ticket.member)
    return api
"""
SCHEMA = """CREATE TABLE signups (
    activity_id INTEGER NOT NULL,
    member_code TEXT NOT NULL,
    UNIQUE(activity_id,member_code)
);
"""
CASES = """def submit(http, participant, number=8):
    return http.post(f'/classes/{number}/signups', json={'user': participant})

def test_retry(client):
    assert submit(client, 'u11').status_code == 201
    reply = submit(client, 'u11')
    assert (reply.status_code, reply.json()['detail']) == (409, 'duplicate')

def test_limit(client):
    submit(client, 'u21')
    assert submit(client, 'u22').json()['detail'] == 'full'
"""
STORE = """import sqlite3
def create(db):
    db.execute('CREATE TABLE bookings(hall TEXT NOT NULL,seat INTEGER NOT NULL,UNIQUE(hall,seat))')

def book(db, hall, seat):
    try:
        db.execute('INSERT INTO bookings(hall,seat) VALUES (?,?)', (hall,seat))
    except sqlite3.IntegrityError:
        raise ValueError('duplicate')

def show(db, hall):
    return db.execute('SELECT seat FROM bookings WHERE hall=?', (hall,)).fetchall()
"""
PYTHON = "用 Python 处理重复报名、名额校验和异常输入"
API = "使用 FastAPI 编写报名接口，提供请求和响应示例"
SQL = "设计报名表和唯一约束"
MIXED = "用 SQL 保存并查询预约，设置联合唯一约束"
TESTS = "用 pytest 编写重复报名与满员测试"


def _review(skill, title, files):
    snapshots = [ProjectFileSnapshot(name, source) for name, source in files.items()]
    requirement = RequirementInput(uuid4(), title, skill, 1)
    quota = EvidenceQuotaPolicy(direct_limit=2)
    with patch.object(EvidenceQuotaPolicy, "from_settings", return_value=quota):
        raw = match_candidate([requirement], [SkillClaim(skill, skill)], snapshots)
    item = enrich_evidence(raw, snapshots, budget=ContextBudget()).items[0]
    ordered = item.evidence_list
    if skill == "pytest":
        ordered = select_test_context(ordered, 3)
    shown = quota.select(ordered)
    assert len(shown) <= 3
    for e in shown:
        lines = files[e.file_path].splitlines()
        assert e.snippet == "\n".join(lines[e.line_start - 1:e.line_end])
    return item, shown


def test_request_fields_and_delegated_writes_belong_to_the_same_call():
    files = {"entry.py": SERVICE}
    item, shown = _review("Python", PYTHON, files)
    assert item.verdict == "partial"
    assert "if taken:" in shown[0].snippet and "if count >=" in shown[0].snippet
    assert "return process" in shown[1].snippet and "Field(" in shown[2].snippet
    assert shown[2].strength == "low"
    api, sources = _review("FastAPI", API, files)
    assert api.verdict == "partial" and "示例" in api.explanation
    assert "@api.post" in sources[0].snippet and "INSERT INTO" in sources[1].snippet


@pytest.mark.parametrize(
    "source",
    [
        SERVICE.replace("process(store, number, ticket.member)", "process(store, 1, 'x')"),
        SERVICE.replace("return process", "process = other\n        return process"),
        SERVICE.replace("INSERT INTO signups", "INSERT INTO logs"),
        SERVICE.replace("def process", "def test_process"),
        SERVICE.replace("    db.execute('INSERT", "    return\n    db.execute('INSERT"),
        SERVICE.replace("if taken:", "if False:").replace("if count >= 20:", "if False:"),
    ],
)
def test_detached_dead_or_unrelated_code_stays_unconfirmed(source):
    item, _ = _review("Python", PYTHON, {"entry.py": source})
    assert item.verdict == "claimed_only"


def test_a_code_identifier_is_valid_but_ddl_is_not_a_committed_write():
    item, shown = _review("SQL", SQL, {"setup.sql": SCHEMA})
    assert item.verdict == "supported" and "UNIQUE(" in shown[0].snippet
    persistence, _ = _review("SQL", SQL + "并持久化", {"setup.sql": SCHEMA})
    assert persistence.verdict == "partial" and "写入" in persistence.explanation
    for bad in (
        SCHEMA.replace("member_code", "member_name"),
        SCHEMA.replace("TEXT NOT NULL", "TEXT"),
        SCHEMA.replace("UNIQUE(activity_id,member_code)", "UNIQUE(activity_id)"),
    ):
        assert _review("SQL", SQL, {"setup.sql": bad})[0].verdict == "partial"


def test_inline_schema_insert_and_chained_cursor_read_fit_three_slots():
    files = {"store.py": STORE}
    item, shown = _review("SQL", MIXED, files)
    assert item.verdict == "partial" and "运行记录" in item.explanation
    assert "INSERT INTO" in shown[0].snippet and "UNIQUE(" in shown[1].snippet
    assert "SELECT seat" in shown[2].snippet and shown[2].strength == "low"
    python, _ = _review("Python", "预约业务拒绝重复预约、无效输入", files)
    assert python.verdict == "partial" and "约束异常" in python.explanation
    assert _review("Redis", "使用 Redis 缓存预约", files)[0].verdict == "claimed_only"


@pytest.mark.parametrize(
    ("source", "expect"),
    [
        (STORE.replace("FROM bookings", "FROM unrelated"), "对应表的查询"),
        (STORE.replace("UNIQUE(hall,seat)", "UNIQUE(hall)"), "对应写入字段"),
        (STORE.replace("TEXT NOT NULL", "TEXT"), "对应写入字段"),
        (STORE.replace("return db.execute", "return []\n    return db.execute"), "对应表的查询"),
    ],
)
def test_unrelated_query_and_weak_keys_do_not_prove_the_operation(source, expect):
    item, _ = _review("SQL", MIXED, {"other.py": source})
    assert item.verdict == "partial" and expect in item.explanation


def test_test_fragments_anchor_the_assertions_then_the_request_helper():
    files = {"entry.py": SERVICE, "test_entry.py": CASES}
    item, shown = _review("pytest", TESTS, files)
    assert item.verdict == "supported" and "未在此执行测试" in item.explanation
    assert [e.line_start for e in shown] == [4, 9, 1]
    assert "409" in shown[0].snippet and "full" in shown[1].snippet
    assert "http.post" in shown[2].snippet and shown[2].strength == "low"
    needing_log = _review("pytest", TESTS + "并提供运行记录", files)[0]
    assert needing_log.verdict == "partial" and "通过记录" in needing_log.explanation


@pytest.mark.parametrize(
    "source",
    [
        CASES.replace("reply = submit(client, 'u11')", "reply = submit(client, 'u33')"),
        CASES.replace("reply = submit(client, 'u11')", "reply = submit(other_client, 'u11')"),
        CASES.replace("reply = submit(client, 'u11')", "reply = submit(client, 'u11', 5)"),
        CASES.replace("409, 'duplicate'", "200, 'duplicate'"),
        CASES.replace("submit(client, 'u21')", "submit(client, 'u22')"),
        CASES.replace("== 'full'", "== 'duplicate'"),
        CASES.replace("signups", "orders"),
        CASES.replace("http.post", "Fake().post"),
        CASES + "\nsubmit = fake\n",
        CASES.replace("submit(client, 'u21')", "return"),
    ],
)
def test_detached_or_mismatched_requests_cannot_complete_both_cases(source):
    item, _ = _review("pytest", TESTS, {"api.py": SERVICE, "test_api.py": source})
    assert item.verdict != "supported"


def test_model_prefers_portfolio_test_over_document_only_context():
    def source(name, text, kind="retrieved_context", origin="portfolio"):
        return SimpleNamespace(file_path=name, snippet=text, provenance=origin, evidence_type=kind)

    docs = [source(path, "pytest", "semantic_document_candidate")
            for path in ("changes.md", "README.md")]
    code = source("src/test_api.py", "def test_register():\n    assert register() == 201")
    others = [source("test_other.py", "assert 1", origin="reference"),
              source("test_setup.py", "# assert ok"), source("service.py", "assert ok")]
    entries = docs + others + [code]
    assert select_test_context(entries, 2) == docs
    assert select_test_context(entries, 3, direct_limit=0) == []
    assert select_test_context(entries[:-1], 3, direct_limit=2) == docs
    chosen = select_test_context(entries, 3, direct_limit=2)
    assert EvidenceQuotaPolicy(direct_limit=2).select(chosen) == [code, docs[0]]
    assert code.evidence_type == "retrieved_context"
    assert entries[:2] == docs


@pytest.mark.parametrize("noise", [
    "assert True", "assert 1 == 1", "assert False", "assert 2 + 3 == 5",
    "assert total == total", "assert total > 0 or True", "assert (result, expected)",
    "passed = True\n    assert passed", "return\n    assert reserve()",
    "if False:\n        assert reserve()", "assert 'status_code == 409'",
])
@pytest.mark.parametrize("kind", ["retrieved_context", "pytest_test"])
def test_uninformative_assertions_cannot_displace_real_tests(noise, kind):
    def row(name, content):
        return SimpleNamespace(file_path=name, provenance="portfolio", evidence_type=kind,
                               snippet=content)
    bad = row("test_report.py", "def test_report(total):\n    " + noise)
    wrong = row("test_ping.py", "def test_ping(client):\n"
                "    assert client.get('/ping').status_code == 200")
    good = row("test_report.py", "def test_upload(client):\n"
               "    result = client.post('/reports')\n    assert result.status_code == 201")
    original = [bad, wrong, good]
    assert select_test_context(
        original, 3, direct_limit=2, requirement_title="用 pytest 检查 POST /reports 的正常响应",
    ) == [good]
    assert original == [bad, wrong, good]


@pytest.mark.parametrize("body", [
    "with pytest.raises(ValueError):\n        parse('abc')",
    "pytest.raises(KeyError, find, 'lost')",
    "assert apply_discount(100) == 95",
    "actual = normalize(text)\n    assert actual == expected",
])
def test_unit_and_exception_assertions_are_available_without_http(body):
    item = SimpleNamespace(file_path="lib/test_transform.py", provenance="portfolio",
                           evidence_type="retrieved_context",
                           snippet="def test_transform(text):\n    " + body)
    assert select_test_context([item], 2, direct_limit=2,
                               requirement_title="使用 pytest 编写单元测试") == [item]


def test_followup_retrieval_cannot_reintroduce_empty_checks():
    from app.agents.contracts import RetrievalToolCall
    from app.agents.evidence_workflow import (
        build_evidence_contexts,
        execute_retrieval_tool,
        has_retrieval_candidate,
    )

    files = [ProjectFileSnapshot("tests/test_ledger.py", "def test_entry():\n    assert True")]
    req = RequirementInput(uuid4(), "使用 pytest 测试记账接口和异常输入", "pytest", 1)
    matched = enrich_evidence(match_candidate([req], [], files), files)
    assert any("assert True" in e.snippet for e in matched.items[0].evidence_list)
    contexts = build_evidence_contexts(matched)
    assert contexts[0].evidence == []
    assert not has_retrieval_candidate(matched, contexts)
    updated, event = execute_retrieval_tool(
        matched, contexts, RetrievalToolCall(requirement_id=str(req.id), query="assert True")
    )
    assert updated is contexts and event["status"] == "no_result"


@pytest.mark.parametrize("route", ["/transfers", "/drafts", "/shipments"])
def test_partial_suite_selects_same_operation_without_promoting_rule_score(route):
    from app.agents.evidence_workflow import build_evidence_contexts

    service = ProjectFileSnapshot("routes.py", "from fastapi import FastAPI\napi = FastAPI()\n"
                                  f"@api.post('{route}')\n"
                                  "def create(item: dict):\n    return item\n")
    wrong = ProjectFileSnapshot("test_noise.py", "def test_noise(client):\n"
                                f"    assert client.get('{route}').status_code == 200\n"
                                "def test_other(client):\n"
                                "    assert client.post('/unrelated').status_code == 201\n")
    actual = ProjectFileSnapshot("test_actual.py", "def test_save(client):\n"
                                 f"    response = client.post('{route}', json={{'x': 1}})\n"
                                 "    assert response.status_code == 201\n")
    req = RequirementInput(uuid4(), f"用 pytest 为 POST {route} 测试正常和无效输入", "pytest", 2)
    files = [wrong, service, actual]
    base = match_candidate([req], [], files)
    enriched = enrich_evidence(base, files)
    ctx = build_evidence_contexts(enriched, quota=EvidenceQuotaPolicy(direct_limit=2))[0]
    assert ctx.evidence[0].file_path == actual.path
    assert ctx.evidence[0].snippet == actual.content.rstrip()
    assert ctx.evidence[0].strength == "low"
    assert all(e.file_path != wrong.path for e in ctx.evidence)
    assert ctx.rule_score == base.items[0].rule_base_score
    assert ctx.verdict == base.items[0].verdict != "supported"
