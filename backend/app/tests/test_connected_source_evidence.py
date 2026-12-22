"""Exercise static, source-exact adjudication. Never execute uploaded Python or SQL."""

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
