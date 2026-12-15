"""Behavior matters more than filenames, language tokens or framework spelling."""

import hashlib

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot, find_evidence
from app.tools.python_conditions import assess_python


def check(skill, title, text, filename="pkg/views.py"):
    files = [ProjectFileSnapshot(filename, text)]
    matches = assess_python(skill, title, files, find_evidence(files, skill, title))
    for evidence in matches or []:
        assert evidence.snippet == text.splitlines()[evidence.line_start - 1].strip()[:240]
        assert evidence.content_hash == hashlib.sha256(text.encode()).hexdigest()
    return matches


API_TASK = "活动列表和报名接口，需要校验、状态码和错误响应"
ROUTES = """import fastapi as fa
routes=fa.APIRouter()
roster=set()

@routes.get("/activities")
def catalog():
    return read_catalog()

@routes.post("/enroll", status_code=201)
async def enroll(data):
    if not data.code:
        raise fa.HTTPException(422)
    roster.add(data.code)
    return {"saved": True}
"""


def test_alias_routes_share_receiver_and_anchor_both_handlers():
    evidence = check("FastAPI", API_TASK, ROUTES)
    assert [e.line_start for e in evidence] == [9, 5]
    assert evidence[0].strength == "high"
    assert check("FastAPI", "报名接口性能优化", ROUTES) == []


@pytest.mark.parametrize(
    "source",
    [
        ROUTES.replace("routes.get", "other.get").replace("roster=set()", "other=fa.APIRouter()"),
        ROUTES.replace("raise fa.HTTPException(422)", "pass"),
        ROUTES.replace("roster.add(data.code)", "roster.add('constant')"),
        ROUTES.replace(", status_code=201", ""),
        ROUTES.replace("return read_catalog()", "return {}"),
    ],
)
def test_unlinked_or_missing_requirements_are_not_full_support(source):
    assert check("FastAPI", API_TASK, source)[0].strength == "medium"


@pytest.mark.parametrize(
    "source",
    [
        ROUTES.replace("import fastapi as fa", "import flask as fa").replace("APIRouter", "Flask"),
        'from fastapi import FastAPI\napp=FastAPI()\n@app.post("/register")\ndef register(): pass',
        "manual = '@app.post(\"/enroll\")'\n",
        'from fastapi import FastAPI\napp=FastAPI()\n@app.get("/ping")\ndef health(): return 1',
        'from fastapi import FastAPI\napp=FastAPI()\n@app.post("/register")\ndef register(:\n',
    ],
)
def test_registration_needs_executable_business_code(source):
    assert check("FastAPI", API_TASK, source) == []


def test_python_needs_service_not_a_test_or_declaration():
    title = "实现报名的边界检查"
    assert check("Python", title, ROUTES)[0].strength == "high"
    assert check("Python", title, ROUTES, "tests/fake.py") == []
    assert check("Python", title, ROUTES, "test_demo.py") == []
    assert check("Python", title, "def test_enroll(x):\n    enroll(x)\n    assert True") == []
    assert check("Python", title, "fastapi==1.0", "requirements.txt") == []


def test_csv_check_tracks_rejection_and_continuation():
    title = "导入订单数据，校验字段并分离无效记录"
    template = """import csv
def parse_orders(stream, errors):
    for item in csv.DictReader(stream):
        if not item["id"]:
            ACTION
        yield item
"""
    for action in [
        "raise ValueError()",
        "continue",
        "errors.append(item)",
        "errors.append(1); continue",
    ]:
        result = check("Python", title, template.replace("ACTION", action))
        assert result[0].strength == "medium"
        assert "尚未确认隔离无效记录" in result[0].explanation
    valid = template.replace("ACTION", "errors.append(item); continue")
    assert check("Python", title, valid)[0].strength == "high"
    assert check("Python", title, "def reverse(x): return x[::-1]") == []


def test_unrelated_routes_do_not_hide_domain_or_change_its_line_number():
    title = "预约接口需要请求校验和错误返回"
    room = ROUTES.replace("enroll", "reserve")
    booking = check("FastAPI", title, room)
    assert len(booking) == 1 and booking[0].line_start == 9
    assert check("FastAPI", title, ROUTES) == []


def test_generic_flask_or_empty_method_is_never_an_implemented_fastapi_endpoint():
    empty = 'from fastapi import FastAPI\napp = FastAPI()\n@app.get("/health")\ndef health(): pass'
    flask = 'from flask import Flask\napp = Flask(__name__)\n@app.get("/")\ndef home(): return 1'
    assert check("FastAPI", "开发接口", flask) == []
    assert all(e.strength == "low" for e in check("FastAPI", "开发接口", empty))
