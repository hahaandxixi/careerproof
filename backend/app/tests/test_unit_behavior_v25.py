"""Static scenario checks. No submitted imports, calls, or fixtures execute."""

import hashlib
from textwrap import dedent

import pytest

from app.tools.code_analyzer import ProjectFileSnapshot, find_evidence
from app.tools.test_evidence_conditions import assess_tests


def assess(title, source):
    file = ProjectFileSnapshot("pkg/checks.py", dedent(source))
    evidence = assess_tests(title, [file], find_evidence([file], "pytest", title))
    for item in evidence or ():
        assert item.file_path == file.path
        assert item.content_hash == hashlib.sha256(file.content.encode()).hexdigest()
        lines = file.content.splitlines()[item.line_start - 1 : item.line_end]
        assert item.snippet == "\n".join(lines).strip()[:240]
        assert "未执行测试" in item.explanation
    return evidence


ZERO = "用 pytest 验证分母为零时抛出 ZeroDivisionError"
RATIO = """
def ratio(numerator, denominator):
    if denominator == 0:
        raise ZeroDivisionError
    return numerator / denominator

def test_rejected():
    with pytest.raises(ZeroDivisionError):
        ratio(7, 0)
"""


def test_exception_type_and_zero_must_be_linked_to_the_correct_argument():
    assert assess(ZERO, RATIO)[0].strength == "high"
    assert assess(ZERO, RATIO.replace("7, 0", "denominator=0, numerator=3"))[0].strength == "high"
    assert assess(ZERO, RATIO.replace("7, 0", "0, 7")) == []
    assert assess(ZERO, RATIO.replace("raises(ZeroDivisionError)", "raises(Exception)")) == []
    function_form = RATIO.split("with pytest")[0] + "pytest.raises(ZeroDivisionError, ratio, 7, 0)"
    assert assess(ZERO, function_form)[0].strength == "high"
    assert assess(ZERO, function_form.replace("7, 0", "0, 7")) == []
    assert assess(ZERO + " 和 TypeError", RATIO)[0].strength == "medium"
    assert (
        assess(
            ZERO,
            RATIO.replace(
                "with pytest.raises(ZeroDivisionError):\n        ratio(7, 0)",
                "assert ratio(0, 7) == 0",
            ),
        )
        == []
    )


@pytest.mark.parametrize(
    "body",
    [
        "assert 19 == 19",
        "assert True",
        "price(19)\n    assert 2 == 2",
        "if False:\n        assert price(19) == 2",
        "return\n    assert price(19) == 2",
        "with pytest.raises(ValueError):\n        price(19)",
        "assert price(12) == 19",
        "assert price(19) == price(19)",
        "assert price(9, 19) == 2",
    ],
)
def test_only_a_real_call_assertion_can_cover_an_input(body):
    assert assess("pytest 验证 19 的边界值", f"def test_one():\n    {body}\n") == []


def test_separate_numeric_boundaries_need_the_same_operation():
    title = "pytest 覆盖折扣边界，分别断言 19 和 20 的折扣"
    source = """
    def test_lower():
        assert 1 == discount(19)

    def test_upper():
        result = discount(20)
        assert result == 2
    """
    evidence = assess(title, source)
    assert [e.line_start for e in evidence] == [2, 5]
    assert {e.strength for e in evidence} == {"high"}
    assert assess(title, source.replace("discount(20)", "discount_alt(20)"))[0].strength == "medium"
    assert assess(title, source.replace("discount", "tax")) == []


def test_table_must_reach_the_asserted_call_and_cover_both_sides():
    title = "pytest 参数化测试覆盖整除和有余数两种情况"
    source = """
    def parts(total, size):
        return total // size

    @pytest.mark.parametrize(("expected", "items"), [(2, 14), (2, 17)])
    def test_portions(items, expected):
        assert expected == parts(items, 7)
    """
    result = assess(title, source)
    assert result[0].strength == "high"
    assert result[0].line_start == 5
    assert assess(title, source.replace("2, 17", "3, 21"))[0].strength == "medium"
    assert assess(title, source.replace("parts(items, 7)", "parts(14, 7)")) == []
    assert assess(title, source.replace("total // size", "total + size")) == []
    assert assess(title, source.replace("assert expected", "items = 17\n    assert expected")) == []


def test_raises_expands_literal_table_without_borrowing_unrelated_cases():
    title = "pytest 验证输入为空和非数字时都抛出 ValueError"
    source = """
    @pytest.mark.parametrize("raw", ["", " ", "12,39"])
    def test_bad(raw):
        with pytest.raises(ValueError):
            parse(raw)

    def test_other():
        with pytest.raises(ValueError):
            decode("bad")
    """
    evidence = assess(title, source)
    assert len(evidence) == 1 and evidence[0].strength == "medium"
    assert assess(title, source.replace("12,39", "12,no"))[0].strength == "high"
    assert assess(title, source.replace("parse(raw)", 'parse("bad")'))[0].strength == "medium"
    assert assess(title, source.replace("ValueError", "TypeError")) == []


def test_state_must_be_checked_after_failure_on_the_original_argument():
    title = "pytest 验证超过上限抛出 BufferError 后用量不变"
    source = """
    @pytest.fixture
    def store():
        return {"limit": 12, "count": 9}

    def test_failed(store):
        with pytest.raises(BufferError):
            append(store, 8)
        assert store["count"] == 9
    """
    evidence = assess(title, source)
    assert [e.evidence_type for e in evidence] == ["pytest_test", "pytest_fixture"]
    assert {e.strength for e in evidence} == {"high"}
    assert assess("pytest 验证恰好达到上限时成功", source) == []
    assert assess(title, source.replace("store, 8", "store, 3"))[0].strength == "medium"
    ambiguous = source.replace('"limit": 12', '"limit": 12, "quota": 23')
    assert assess(title, ambiguous)[0].strength == "medium"
    for changed in ("assert other['count'] == 9", "assert store['count'] == 0", "assert True"):
        assert assess(title, source.replace('assert store["count"] == 9', changed)) == []
    assert assess(title, source.replace('"count"', '"timestamp"')) == []


def test_success_at_a_capacity_limit_needs_the_exact_post_state():
    title = "用 pytest 验证恰好达到容量上限时能正常写入"
    source = """
    @pytest.fixture()
    def buffer():
        return {"max": 31, "size": 25}

    def test_add(buffer):
        append(buffer, 6)
        assert buffer["size"] == 31
    """
    assert assess(title, source)[0].strength == "high"
    assert assess(title, source.replace("buffer, 6", "buffer, 5")) == []
    assert assess(title, source.replace("== 31", "== 25")) == []


def test_unresolved_conditions_stay_conservative_and_ignored_rows_cannot_prove_coverage():
    title = "pytest 验证业务分支"
    assert assess(title, "def test_x(): assert True") == []
    assert assess(title, "def test_x(): assert calculate(1) == 5")[0].strength == "medium"
    for mark in ("@pytest.mark.skip", "@pytest.mark.xfail()", "@pytest.mark.skipif(True)"):
        assert assess("pytest 验证 1 的边界", f"{mark}\ndef test_x(): assert calc(1) == 5") == []


def test_literal_parameter_subset_counts_even_with_unresolved_subject():
    source = """
    def calculate(n):
        return n * (3 if n <= 11 else 2)

    @pytest.mark.parametrize("value, expected", [(10, 30), (11, 33)])
    def test_cost(value, expected):
        assert calculate(value) == expected
    """
    title = "参数化测试折扣边界 10、11、12"
    evidence = assess(title, source)
    assert evidence[0].strength == "medium" and "2/3" in evidence[0].explanation
    assert assess(title, source.replace("calculate(value)", "calculate(11)")) == []
    assert assess(title, source.replace("n <= 11", "n <= 16")) == []


def test_quoted_error_message_needs_an_actual_match():
    title = "值为零时断言 IndexError 和提示“索引无效”"
    source = """
    def test_bad():
        with pytest.raises(IndexError, match="索引无效"):
            get_element(0)
    """
    assert assess(title, source)[0].strength == "high"
    assert assess(title, source.replace("索引无效", "越界"))[0].strength == "medium"
    assert assess(title, source.replace(', match="索引无效"', ""))[0].strength == "medium"


def test_tmp_path_setup_and_expected_lines_are_linked():
    title = "用 tmp_path 写入后验证读取时去掉首尾空白并跳过空白行"
    source = r"""
    @pytest.fixture
    def data(tmp_path):
        doc = tmp_path / "records.log"
        doc.write_text(" red \n  \nblue\n")
        return doc

    def test_filter(data):
        assert read(data) == ["red", "blue"]
    """
    result = assess(title, source)
    assert [e.evidence_type for e in result] == ["pytest_test", "pytest_fixture"]
    assert {e.strength for e in result} == {"high"}
    assert assess(title, source.replace("return doc", "return other")) == []
    assert assess(title, source.replace("read(data)", "read(other)")) == []
    assert assess(title, source.replace('["red", "blue"]', '["red"]')) == []
    assert assess(title, source.replace(r"\n  \n", r"\n"))[0].strength == "medium"
    direct = r"""
    def test_direct(tmp_path):
        file = tmp_path / "rows.txt"
        file.write_text("  hello \n\n")
        assert read(file) == ["hello"]
    """
    assert assess(title, direct)[0].strength == "high"
    assert assess(title, direct.replace("file.write_text", "another.write_text")) == []


def test_replacement_must_supply_the_asserted_result_key():
    title = "使用 monkeypatch 替换函数并断言采用了临时值"
    source = """
    def currency():
        return "usd"

    def quote(amount):
        return {"unit": currency(), "amount": amount}

    @pytest.fixture
    def use_local(monkeypatch):
        monkeypatch.setitem(quote.__globals__, "currency", lambda: "cad")

    def test_total(use_local):
        result = quote(87)
        assert result["unit"] == "cad"
    """
    assert assess(title, source)[0].strength == "high"
    for change in (
        source.replace('"currency"', '"other"'),
        source.replace('result["unit"]', 'result["amount"]'),
        source.replace('== "cad"', '== "usd"'),
        source.replace("test_total(use_local)", "test_total()"),
        source.replace("quote.__globals__", "other.__globals__"),
    ):
        assert assess(title, change) == []
    fields = "核对同一返回值中的两个字段"
    assert assess(fields, source)[0].strength == "medium"
    fields = "分别断言 `unit` 和 `amount` 字段"
    assert assess(fields, source)[0].strength == "medium"
    both = source.rstrip() + '\n        assert result["amount"] == 87\n'
    assert assess(fields, both)[0].strength == "high"
    assert assess(title + fields, source)[0].strength == "medium"
    assert assess(title + fields, both)[0].strength == "high"
    assert assess(title + "并核对两个字段", source)[0].strength == "medium"
    different = both.replace('result["amount"]', 'quote(87)["amount"]')
    assert assess(fields, different)[0].strength == "medium"


def test_generic_skill_and_unknown_business_operation_are_distinct():
    source = "def test_simple(): assert True"
    assert assess("编写 pytest 测试和断言", source) is None
    assert assess("确保深夜切换时区不会重复扣费", source) == []
