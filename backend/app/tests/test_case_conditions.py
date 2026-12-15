"""Business assertions are checked as source, never executed."""

import hashlib
from textwrap import dedent

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot, find_evidence
from app.tools.test_evidence_conditions import assess_tests

OPERATION = """
@router.post('/v2/reservations')
def reserve(request):
    return save(request)
"""
TESTS = """
from service import make_api

def test_retry(tmp_path):
    body = {"number": 17}
    client = TestClient(make_api(tmp_path))
    assert client.post("/v2/reservations", json=body).status_code == 201
    reopened = TestClient(make_api(tmp_path))
    second = reopened.post("/v2/reservations", json=body)
    assert 409 == second.status_code
    assert reopened.post("/v2/reservations", json={}).status_code == 422
"""
TITLE = "为正常预约、重复预约和非法输入编写接口测试"


def assess(title=TITLE, tests=TESTS, source=OPERATION, logs=""):
    files = [
        ProjectFileSnapshot("version/checks.py", dedent(tests)),
        ProjectFileSnapshot("version/service.py", dedent(source)),
        ProjectFileSnapshot("version/report.log", logs),
    ]
    return assess_tests(title, files, find_evidence(files, "pytest", title))


def test_business_test_in_nonstandard_path_is_traceable():
    result = assess()
    evidence = result[0]
    assert evidence.strength == "high"
    assert evidence.file_path == "version/checks.py"
    assert evidence.snippet == TESTS.splitlines()[evidence.line_start - 1].strip()
    assert evidence.content_hash == hashlib.sha256(TESTS.encode()).hexdigest()
    assert assess(source="")[0].strength == "medium"
    assert assess("编写 pytest 测试") is None


@pytest.mark.parametrize(
    "code",
    [
        "assert True",
        "assert 1 + 1 == 2",
        "assert 409 == 409",
        "assert response.status_code == 409",
        "assert api.get('/health').status_code == 200",
        "return\n    assert api.post('/v2/reservations').status_code == 201",
        "pass  # assert client.post('/v2/reservations').status_code == 201",
    ],
)
def test_unrelated_assertions_and_placeholders(code):
    assert assess(tests=f"def test_booking():\n    {code}\n") == []


def test_wrong_route_and_unrelated_scenarios_cannot_complete_the_requirement():
    assert assess("正常订单、重复订单和无效输入的接口测试") == []
    assert assess(source=OPERATION.replace("return save(request)", "pass"))[0].strength == "medium"
    altered = TESTS.replace("second = reopened.post", "second = reopened.put")
    assert assess(tests=altered)[0].strength == "medium"
    altered = TESTS.replace("json={}).status_code == 422", "json={}).status_code == 409")
    assert assess(tests=altered)[0].strength == "medium"


def test_repeated_request_needs_an_application_rebuild_and_same_data():
    title = "应用重启后再次预约被拒绝的接口测试"
    assert assess(title)[0].strength == "high"
    for replacement in ("client", "TestClient(api)", "TestClient(make_api(other))"):
        tests = TESTS.replace(
            "reopened = TestClient(make_api(tmp_path))", f"reopened = {replacement}"
        )
        assert assess(title, tests) == []
    changed = TESTS.replace(
        'second = reopened.post("/v2/reservations", json=body)',
        "second = reopened.post('/v2/reservations', json={})",
    )
    assert assess(title, changed) == []
    for mutation in ("body = {}", "body['number'] = 3"):
        altered = TESTS.replace("    second =", f"    {mutation}\n    second =")
        assert assess(title, altered) == []


def test_a_matching_verbose_record_is_required_and_a_contradiction_prevents_support():
    title = "提供预约接口测试已通过的运行记录"
    record = "checks.py::test_retry PASSED"
    for text in (
        "",
        "1 passed",
        "wrong.py::test_retry PASSED",
        "checks.py::test_other PASSED",
        record + "\nchecks.py::test_retry FAILED",
    ):
        assert assess(title, logs=text) == []
    result = assess(title, logs="run\n" + record)
    assert result[0].strength == "high"
    assert result[1].evidence_type == "pytest_output"
    assert result[1].line_start == 2
    assert result[1].snippet == record
    assert assess("编写预约接口测试代码并提供执行记录")[0].strength == "medium"


@pytest.mark.parametrize(
    ("prefix", "factory", "invoke"),
    [("", "TestClient(app)", ""), ("async ", "httpx.AsyncClient()", "await ")],
)
def test_context_managed_http_assertions(prefix, factory, invoke):
    code = f"""
    class TestReserve:
        {prefix}def test_retry(self):
            {prefix}with {factory} as http:
                response = {invoke}http.post('/v2/reservations')
                self.assertTrue(response.status_code == 201)
                again = {invoke}http.post('/v2/reservations')
                assert again.status_code == 409
    """
    evidence = assess("正常与重复预约的接口测试", code)
    assert evidence[0].strength == "high"
    assert evidence[0].snippet == "assert again.status_code == 409"


@pytest.mark.parametrize(
    "invalid",
    [
        "if False:\n        with TestClient(app) as client:\n"
        "            assert client.post('/v2/reservations').status_code == 201",
        "with Cache() as client:\n"
        "        assert client.post('/v2/reservations').status_code == 201",
        "with TestClient(app) as client:\n"
        "        mock.assertTrue(client.post('/v2/reservations').status_code == 201)",
        "with TestClient(app) as client:\n"
        "        self.assertTrue(other.post('/v2/reservations').status_code == 201)",
    ],
)
def test_unrelated_objects_and_dead_branches(invalid):
    assert assess("正常预约接口测试", f"def test_one(self):\n    {invalid}\n") == []


def test_repeat_may_not_borrow_success_from_another_test():
    code = """
    def test_first():
        with TestClient(app) as client:
            assert client.post('/v2/reservations').status_code == 201

    def test_second():
        with TestClient(app) as client:
            assert client.post('/v2/reservations').status_code == 409
    """
    assert assess("重复预约接口测试", code) == []


PARAM_TITLE = "使用参数化测试验证订单运费，金额为 24 元时运费为 5 元，25 元和 26 元时运费为 0 元"
PARAM_CODE = """
@pytest.mark.parametrize("cost, target", [(24, 5), (25, 0), (26, 0)])
def test_delivery(cost, target):
    assert shipping_charge(cost) == target
"""


def test_parametrized_business_examples_check_each_pair_and_column_order():
    evidence = assess(PARAM_TITLE, PARAM_CODE)
    assert evidence[0].strength == "high"
    assert evidence[0].line_start == 2
    assert evidence[0].line_end == 4
    assert assess(PARAM_TITLE, PARAM_CODE.replace("(26, 0)", "(26, 7)"))[0].strength == "medium"
    assert (
        assess(PARAM_TITLE, PARAM_CODE.replace("(26, 0)", "(26, 0), (26, 1)"))[0].strength
        == "medium"
    )
    title = "参数化测试折扣，12 时返回 1，14 时返回 2"
    code = """
    @pytest.mark.parametrize("discounted,amount", [(1, 12), (2, 14)])
    def test_promotion(amount, discounted):
        assert discounted == discount(amount)
    """
    assert assess(title, code)[0].strength == "high"


@pytest.mark.parametrize(
    "body",
    [
        "assert shipping_charge(cost) == 5",
        "assert shipping_charge(24) == target",
        "assert target == target",
        "assert tax_due(cost) == target",
        "assert shipping_charge(target) == cost",
        "cost = 24\n    assert shipping_charge(cost) == target",
    ],
)
def test_parameter_table_without_linked_business_assertions_is_not_evidence(body):
    code = PARAM_CODE.replace("assert shipping_charge(cost) == target", body)
    assert assess(PARAM_TITLE, code) == []
