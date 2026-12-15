"""The evidence here is the submitted test, never a call to the sampled code."""

import hashlib
from uuid import UUID

import pytest

from app.tools.matcher import ProjectFileSnapshot, RequirementInput, match_candidate


def verdict(title, source, log=None):
    files = [ProjectFileSnapshot("test_logic.py", source)]
    if log:
        files.append(ProjectFileSnapshot("execution.log", log))
    result = match_candidate([RequirementInput(UUID(int=1), title, "pytest", 1)], [], files)
    item = result.items[0]
    if item.evidence:
        evidence = item.evidence
        assert evidence.evidence_type == "pytest_test"
        assert evidence.content_hash == hashlib.sha256(source.encode()).hexdigest()
        lines = source.splitlines()[evidence.line_start - 1:evidence.line_end]
        assert evidence.snippet == "\n".join(lines).strip()[:240]
        assert "未执行测试" in evidence.explanation
    return item.verdict


PRICE = "pytest 参数化测试运费函数 tariff，重量 11 克收费 6 元、12 克和 13 克收费 8 元。"
TABLE = """import pytest
@pytest.mark.parametrize("cost, weight", [(6, 11), (8, 12), (8, 13)])
def test_value(weight, cost):
    assert cost == tariff(weight)
"""


def test_input_output_pairs_and_named_target_are_required():
    assert verdict(PRICE, TABLE) == "supported"
    assert verdict(PRICE, TABLE.replace("8, 13", "8, 14")) == "partial"
    assert verdict(PRICE, TABLE.replace("6, 11", "8, 11")) == "partial"
    assert verdict(PRICE, TABLE.replace("tariff", "shipping")) == "gap"
    assert verdict(PRICE, TABLE.replace("tariff(weight)", "tariff(cost)")) == "gap"


MESSAGE = "pytest 测试 unpack_v2，输入空字符串应抛出 LookupError，异常消息包含 missing code。"
ERROR = """import pytest
def unpack_v2(raw):
    raise LookupError("missing code")

def test_invalid():
    with pytest.raises(LookupError, match="missing code"):
        unpack_v2("")
"""


def test_error_text_is_checked_on_the_correct_call():
    assert verdict(MESSAGE, ERROR) == "supported"
    absent = ERROR.replace(', match="missing code"', "")
    assert verdict(MESSAGE, absent) == "partial"
    other_input = absent + """
    with pytest.raises(LookupError, match="missing code"):
        unpack_v2("unrelated")
"""
    assert verdict(MESSAGE, other_input) == "partial"
    captured = absent.replace("LookupError):", "LookupError) as problem:")
    verified = captured + '    assert "missing code" in str(problem.value)\n'
    assert verdict(MESSAGE, verified) == "supported"
    assert verdict(MESSAGE, verified.replace("problem.value", "other.value")) == "partial"
    for old, new in [
        ("raises(LookupError", "raises(ValueError"),
        ('unpack_v2("")', 'decode("")'),
        ('unpack_v2("")', 'unpack_v2("actual")'),
        ('match="missing code"', 'match=".*"'),
        ('match="missing code"', 'match="wrong code"'),
    ]:
        assert verdict(MESSAGE, ERROR.replace(old, new)) != "supported"


JSON = "pytest 测试 POST /bins/45，断言 HTTP 201 和响应 JSON 的 ready 字段为布尔值 False。"
CLIENT = """from fastapi import FastAPI
from fastapi.testclient import TestClient
api = FastAPI()
@api.post("/bins/{key}", status_code=201)
def register(key: int):
    return {"ready": False}

def test_bin():
    client = TestClient(api)
    reply = client.post("/bins/45")
    assert 201 == reply.status_code
    assert reply.json()["ready"] is False
"""


def test_dynamic_route_uses_literal_request_and_boolean_identity():
    assert verdict(JSON, CLIENT) == "supported"
    assert verdict(JSON, CLIENT.replace('["ready"]', '.get("ready")')) == "supported"
    requested = JSON + "提供测试已通过的运行记录。"
    assert verdict(requested, CLIENT) == "partial"
    assert verdict(requested, CLIENT, "test_logic.py::test_bin PASSED") == "supported"


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("is False", "== False"),
        ("is False", "== 0"),
        ("is False", "is True"),
        ('["ready"]', '["other"]'),
        ('reply.json()["ready"] is False', '"ready" in reply.json()'),
        ("201 ==", "204 =="),
        ("assert reply.json", 'reply = client.post("/bins/45")\n    assert reply.json'),
        ("assert reply.json", "return\n    assert reply.json"),
        ("assert reply.json", "if False: assert reply.json"),
        ("client.post", "client.get"),
        ("/bins/45", "/bins/46"),
        ("/bins/{key}", "/other/{key}"),
    ],
)
def test_disconnected_or_weaker_http_assertions(old, new):
    assert verdict(JSON, CLIENT.replace(old, new)) != "supported"


INPUT = "用 pytest 为 take_two 编写测试，传入 [7,9,11] 后返回 [7,9]，原列表保持不变。"
STATE = """def test_keep():
    values = [7, 9, 11]
    result = take_two(values)
    assert [7, 9] == result
    assert values == [7, 9, 11]
"""


def test_return_and_input_must_be_checked_after_the_same_call():
    assert verdict(INPUT, STATE) == "supported"
    inline = STATE.replace("    result = take_two(values)\n", "").replace(
        "== result", "== take_two(values)"
    )
    assert verdict(INPUT, inline) == "supported"
    assert verdict(INPUT, STATE.replace("take_two", "other")) == "gap"
    assert verdict(INPUT, STATE.replace("[7, 9] ==", "[7, 11] ==")) == "partial"
    first = STATE.replace("    assert values == [7, 9, 11]\n", "")
    assert verdict(INPUT, first) == "partial"
    precall = first.replace("result =", "assert values == [7, 9, 11]\n    result =")
    assert verdict(INPUT, precall) == "partial"
    for bad in [
        "assert other == [7, 9, 11]",
        "values = [7, 9, 11]\n    assert values == [7, 9, 11]",
        "values.append(11)\n    assert values == [7, 9, 11]",
        "assert len(result) == 2",
        "assert values == [7, 9]",
    ]:
        assert verdict(INPUT, first + "    " + bad) != "supported"
