"""Check static FastAPI evidence against each requirement, without executing the samples."""

import hashlib

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot, find_evidence
from app.tools.python_conditions import assess_python

HEADER = """from fastapi import FastAPI, HTTPException, Path, Query, Response, status
from fastapi.responses import HTMLResponse
from typing import Annotated
api = FastAPI()
data = {}
"""


def check(title, source):
    content = HEADER + source
    files = [ProjectFileSnapshot("views.py", content)]
    evidence = assess_python("FastAPI", title, files, find_evidence(files, "FastAPI", title))
    for match in evidence:
        assert match.content_hash == hashlib.sha256(content.encode()).hexdigest()
        assert match.snippet == content.splitlines()[match.line_start - 1].strip()
    return evidence


LOOKUP = """@api.get("/books/{key}")
def read(key: int):
    if key not in data:
        raise HTTPException(status_code=404)
    return data[key]
"""


def test_generic_skill_and_explicit_method_or_resource_are_different():
    assert check("有 FastAPI 接口开发实践", LOOKUP)[0].strength == "high"
    assert check("新增图书的 POST 接口", LOOKUP) == []
    assert check("按编号修改图书的 PATCH 接口", LOOKUP) == []
    assert check("实现 GET /books", LOOKUP) == []
    assert check("查询商品，不存在时返回 404", LOOKUP) == []
    assert check("获取文件的 GET 接口", LOOKUP.replace("books", "profiles")) == []
    assert check("按编号查询图书，不存在时返回 HTTP 404", LOOKUP)[0].strength == "high"


def test_general_practice_materials_cite_each_handler_once():
    source = """@api.get("/ping")
@api.get("/ready")
async def ping(): return True
@api.get("/version")
def version(): return 1
"""
    for title in ("具备FastAPI相关实践材料", "有 FastAPI 相关项目开发经验"):
        routes = [e for e in check(title, source) if e.evidence_type == "fastapi_route"]
        assert [e.snippet for e in routes] == ['@api.get("/ping")', '@api.get("/version")']
    assert check("GET /ready", source)[0].snippet == '@api.get("/ready")'
    assert check("具备 FastAPI 相关实践材料，需实现导出审计日志", source) == []


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("key not in data", "key in data"),
        ("key not in data", "key < 1"),
        ("key not in data", "key not in other"),
        ("404", "403"),
        ("return data[key]", "return {}"),
    ],
)
def test_missing_item_error_must_match_the_lookup(old, new):
    title = "GET /books/{key} 按编号查询，找不到时返回 404"
    assert check(title, LOOKUP.replace(old, new))[0].strength == "medium"


def test_missing_item_via_dictionary_get_and_status_symbol():
    title = "按编号查询订单，未找到时返回 404"
    code = """@api.get("/orders/{order_id}")
async def read(order_id: int):
    value = data.get(order_id)
    if value is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    return value
"""
    assert check(title, code)[0].strength == "high"
    assert check(title, code.replace("value is None", "value is not None"))[0].strength == "medium"


PAGE = """@api.get('/articles')
def page(size: int = Query(5, ge=2, le=200)):
    return list(data)[:size]
"""


def test_endpoint_evidence_preserves_other_sources_without_certifying_tests():
    title = "提供 FastAPI 路由、处理和测试相关实践材料"
    evidence = check(title, PAGE)
    assert evidence[0].evidence_type == "fastapi_route"
    assert evidence[0].strength == "medium" and "尚未确认接口测试" in evidence[0].explanation
    assert any(e.evidence_type == "fastapi_app" for e in evidence)
    assert check("GET /articles 接口和测试", PAGE)[0].strength == "medium"


def test_single_query_limit_is_not_a_status_code():
    title = "GET /articles 文章列表的整数查询参数 size 最大为 200"
    page = PAGE.replace("ge=2, ", "")
    assert check(title, page)[0].strength == "high"
    missing = check(title, page.replace(", le=200", ""))[0]
    assert missing.strength == "medium" and "HTTP 200" not in missing.explanation
    assert check(title.replace("最大为 200", "最小为 2"), page)[0].strength == "medium"
    assert check(title + "，成功时返回 HTTP 201", page)[0].strength == "medium"


@pytest.mark.parametrize("prefix", ["使用 FastAPI", "GET /articles"])
def test_query_bounds_are_on_the_requested_name_and_handler(prefix):
    title = f"{prefix} 文章列表的整数查询参数 size 限制为 2 至 200"
    assert check(title, PAGE)[0].strength == "high"
    bad = PAGE.replace(", le=200", "")
    missing = check(title, bad + PAGE.replace("/articles", "/files"))[0]
    assert missing.strength == "medium" and "尚未确认上限 200" in missing.explanation
    for change in ("lt=200", "le=201", "alias='other', le=200", "), other: int = Query(le=200"):
        assert check(title, PAGE.replace("le=200", change))[0].strength == "medium"
    annotated = PAGE.replace("int = Query(5, ge=2, le=200)", "Annotated[int, Query(gt=1, lt=201)]")
    assert check(title, annotated)[0].strength == "high"
    assert check(title, PAGE.replace("int", "float"))[0].strength == "medium"


CREATE = """@api.post("/tasks", status_code=status.HTTP_201_CREATED)
def create(payload):
    if not payload:
        raise HTTPException(400)
    new_id = len(data) + 1
    data[new_id] = payload
    return {"task_id": new_id}
"""


@pytest.mark.parametrize("prefix", ["使用 FastAPI", "POST /tasks"])
def test_creation_success_code_and_returned_id_are_not_exception_or_unrelated_values(prefix):
    title = f"{prefix} 创建任务成功时返回新编号和 HTTP 201"
    assert check(title, CREATE)[0].strength == "high"
    no_status = CREATE.replace(", status_code=status.HTTP_201_CREATED", "")
    for source in (
        no_status,
        no_status.replace("HTTPException(400)", "HTTPException(201)"),
        CREATE.replace('"task_id": new_id', '"task_id": 999'),
        CREATE.replace("data[new_id] = payload", "data[new_id] = 1"),
    ):
        assert check(title, source)[0].strength == "medium"


DELETE = """@api.delete("/files/{key}", status_code=204)
def remove(key: int):
    data.pop(key, None)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
"""


def test_returned_response_and_actual_delete_operation():
    title = "按编号删除文件，成功时返回空响应体和状态码 204"
    assert check(title, DELETE)[0].strength == "high"
    for source in (
        DELETE.replace("data.pop(key", "data.pop(9"),
        DELETE.replace("key: int", "key: int, other: int").replace("pop(key", "pop(other"),
        DELETE.replace("data.pop(key", "data.get(key"),
        DELETE.replace("status.HTTP_204_NO_CONTENT", "200"),
        DELETE.replace("Response(", "Response(content='done', "),
    ):
        assert check(title, source)[0].strength == "medium"


def test_patch_name_uses_the_requested_field_on_the_addressed_record():
    title = "实现按编号修改用户名称的 PATCH 接口"
    code = """@api.patch("/users/{uid}")
def edit(uid: int, name: str):
    data[uid]["name"] = name
    return data[uid]
"""
    assert check(title, code)[0].strength == "high"
    assert check(title, code.replace('"name"', '"note"'))[0].strength == "medium"
    assert check(title, code.replace('uid]["name"', '7]["name"'))[0].strength == "medium"
    split = code.replace('uid]["name"', 'uid]["note"] = name\n    data[0]["name"')
    assert check(title, split)[0].strength == "medium"


def test_unknown_work_and_response_headers_need_more_than_an_endpoint():
    assert check("使用 FastAPI 导出压缩包并记录审计日志", PAGE) == []
    assert check("GET /articles 导出压缩包并记录审计日志", PAGE)[0].strength == "medium"
    title = "响应头必须包含 X-Region: west。"
    assert check(title, PAGE) == []
    code = """@api.get("/report")
def report():
    return Response(headers={"x-region": "west"})
"""
    assert check(title, code)[0].strength == "high"
    assert check(title, code.replace("west", "east")) == []


def test_content_type_and_route_are_distinct():
    code = """@api.get("/manual", response_class=HTMLResponse)
def manual():
    return "<p>Guide</p>"
"""
    title = "GET /manual 响应类型为 text/html"
    assert check(title, code)[0].strength == "high"
    assert check(title, code.replace("HTMLResponse", "Response"))[0].strength == "medium"


def test_path_length_and_error_detail_have_independent_evidence():
    code = """@api.get("/keys/{key}")
def locate(key: str = Path(min_length=4, max_length=4)):
    if key not in data:
        raise HTTPException(404, "unknown token")
    return {"code": data[key]}
"""
    length = "路径参数 key 的长度为四位"
    detail = '查询不存在的密钥时返回 404，detail="unknown token"'
    assert check(length, code)[0].strength == "high"
    assert check(length, code.replace("max_length=4", "max_length=5"))[0].strength == "medium"
    assert check(detail, code)[0].strength == "high"
    wrong_branch = code.replace('404, "unknown token"', '404, "unknown"').replace(
        'return {"code"',
        'if not key: raise HTTPException(400, "unknown token")\n    return {"code"',
    )
    assert check(detail, wrong_branch)[0].strength == "medium"


def test_multiple_parameters_are_used_in_filter_before_slice():
    code = """@api.get("/prices")
def page(min_cost: int = Query(2), max_cost: int = Query(12), size: int = Query(4, ge=3)):
    rows = [x for x in data if x.cost >= min_cost and x.cost <= max_cost]
    return rows[:size]
"""
    title = "用 min_cost 和 max_cost 两个查询参数筛选价格"
    assert check(title, code)[0].strength == "high"
    for source in (code.replace("max_cost]", "50]"), code.replace(" and ", " or ")):
        assert check(title, source)[0].strength == "medium"
    title = "先过滤再读取前 size 条，size 小于 3 时拒绝"
    assert check(title, code)[0].strength == "high"
    for source in (code.replace("rows[:", "data[:"), code.replace("ge=3", "ge=2")):
        assert check(title, source)[0].strength == "medium"
