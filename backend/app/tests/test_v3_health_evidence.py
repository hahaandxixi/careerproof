"""Independent cases. The historical quality labels stay frozen."""

import pytest

from evals.run_quality_dimensions import build_contexts

ROUTE = "实现 FastAPI 健康检查接口"
DOCUMENTED = ROUTE + "并说明响应"
MEANING = '返回 {"ok": true} 表示服务可用。'


def evaluate(title, doc="", payload="{'ok': True}", path="/health"):
    content = (
        f"from fastapi import FastAPI\napp = FastAPI()\n@app.get('{path}')\ndef check():\n"
        + (f'    """{doc}"""\n' if doc else "")
        + f"    return {payload}\n"
    )
    contexts, exact, _, notes = build_contexts(
        "health-response-independent",
        "用 FastAPI 开发接口。",
        [{"title": title, "skill": "FastAPI", "weight": 5}],
        [{"path": "health.py", "content": content}],
    )
    return contexts[0], exact, notes


def test_route_response_and_business_scope_are_separate():
    assert evaluate(ROUTE)[0].verdict == "supported"
    plain, exact, notes = evaluate(DOCUMENTED)
    assert exact and plain.verdict == "partial"
    assert any("响应含义说明" in text for text in notes)
    documented, exact, _ = evaluate(DOCUMENTED, MEANING)
    assert exact and documented.verdict == "supported"
    assert any(MEANING in row.snippet for row in documented.evidence)
    assert evaluate("实现 FastAPI 订单查询接口", MEANING)[0].verdict != "supported"
    assert evaluate(DOCUMENTED + "并验证订单权限", MEANING)[0].verdict != "supported"


@pytest.mark.parametrize(
    ("doc", "payload"),
    [
        ("检查服务", "{'ok': True}"),
        ("ok 为 true 不表示服务可用", "{'ok': True}"),
        ("ready 为 true 表示服务正常", "{'ok': True}"),
        (MEANING, "{'ok': False}"),
        (MEANING, "{'ok': check_service()}"),
        (MEANING, "{'ok': True, 'other': 1}"),
    ],
)
def test_unsupported_or_inconsistent_explanations_are_not_full_support(doc, payload):
    assert evaluate(DOCUMENTED, doc, payload)[0].verdict == "partial"
