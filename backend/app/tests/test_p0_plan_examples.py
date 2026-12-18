"""P0-01-DS: normal / boundary / exception plan examples must match source rules."""

import pytest

from app.agents.contracts import attach_bounded_facts
from app.agents.evidence_workflow import build_evidence_contexts
from app.agents.plan_consistency import check_plan_example, plan_example_steps
from app.agents.provider import evidence_analysis_messages
from app.tests.test_ai_evidence_workflow import evidenced_result


def instructions() -> str:
    contexts = build_evidence_contexts(evidenced_result())
    return evidence_analysis_messages(contexts)[0]["content"]


# --- normal cases ---------------------------------------------------------


def test_regular_report_inventory_strict_threshold_keeps_only_below():
    # Rule: include items with stock < 5.  Inputs A=5 (equal, excluded),
    # B=10 (above), C=3 (below) -> only C.
    result = check_plan_example({
        "kind": "normal",
        "records": [
            {"id": "A", "stock": 5},
            {"id": "B", "stock": 10},
            {"id": "C", "stock": 3},
        ],
        "rules": [
            {"effect": "include", "when": [{"field": "stock", "operator": "<", "value": 5}]}
        ],
        "expected": {"status": "return", "value": ["C"]},
    })
    assert result.status == "consistent"
    assert result.issues == ()


def test_regular_report_inventory_including_equal_in_expectation_is_contradiction():
    result = check_plan_example({
        "kind": "normal",
        "records": [
            {"id": "A", "stock": 5},
            {"id": "B", "stock": 10},
            {"id": "C", "stock": 3},
        ],
        "rules": [
            {"effect": "include", "when": [{"field": "stock", "operator": "<", "value": 5}]}
        ],
        "expected": {"status": "return", "value": ["A", "C"]},
    })
    assert result.status == "inconsistent"
    assert any("自相矛盾" in issue for issue in result.issues)


def test_regular_report_paid_negative_order_must_error_not_sum():
    base_records = [
        {"id": "o1", "status": "paid", "amount": 60},
        {"id": "o2", "status": "paid", "amount": 40},
    ]
    rules = [
        {
            "effect": "error",
            "when": [
                {"field": "status", "operator": "==", "value": "paid"},
                {"field": "amount", "operator": "<", "value": 0},
            ],
            "error_type": "ValueError",
        },
        {"effect": "include", "when": [{"field": "status", "operator": "==", "value": "paid"}]},
    ]
    clean = check_plan_example({
        "kind": "normal",
        "records": base_records,
        "rules": rules,
        "aggregate": {"field": "amount"},
        "expected": {"status": "return", "value": 100},
    })
    assert clean.status == "consistent"

    with_negative = check_plan_example({
        "kind": "exception",
        "records": [*base_records, {"id": "o3", "status": "paid", "amount": -20}],
        "rules": rules,
        "expected": {"status": "error", "error_type": "ValueError"},
    })
    assert with_negative.status == "consistent"

    contradictory_sum = check_plan_example({
        "kind": "exception",
        "records": [*base_records, {"id": "o3", "status": "paid", "amount": -20}],
        "rules": rules,
        "aggregate": {"field": "amount"},
        "expected": {"status": "return", "value": 100},
    })
    assert contradictory_sum.status == "inconsistent"
    assert any("error" in issue for issue in contradictory_sum.issues)


def test_regular_report_removing_negative_paid_order_still_sums_to_100():
    # The unpaid negative amount is not a paid negative record, so it does not
    # trigger the error rule and is excluded from the paid-only sum.
    result = check_plan_example({
        "kind": "normal",
        "records": [
            {"id": "o1", "status": "paid", "amount": 60},
            {"id": "o2", "status": "paid", "amount": 40},
            {"id": "o3", "status": "unpaid", "amount": -50},
        ],
        "rules": [
            {
                "effect": "error",
                "when": [
                    {"field": "status", "operator": "==", "value": "paid"},
                    {"field": "amount", "operator": "<", "value": 0},
                ],
                "error_type": "ValueError",
            },
            {"effect": "include", "when": [{"field": "status", "operator": "==", "value": "paid"}]},
        ],
        "aggregate": {"field": "amount"},
        "expected": {"status": "return", "value": 100},
    })
    assert result.status == "consistent"


# --- boundary cases -------------------------------------------------------


def test_boundary_temperature_equal_to_endpoints_is_not_out_of_range():
    # Rule: include readings with 2 <= value <= 8; readings equal to either
    # endpoint are inside, not out of range.
    result = check_plan_example({
        "kind": "boundary",
        "records": [
            {"id": "t_low", "value": 2},
            {"id": "t_high", "value": 8},
        ],
        "rules": [
            {
                "effect": "include",
                "when": [
                    {"field": "value", "operator": ">=", "value": 2},
                    {"field": "value", "operator": "<=", "value": 8},
                ],
            }
        ],
        "expected": {"status": "return", "value": ["t_low", "t_high"]},
    })
    assert result.status == "consistent"


def test_boundary_expectation_excluding_endpoint_is_contradiction():
    result = check_plan_example({
        "kind": "boundary",
        "records": [
            {"id": "t_low", "value": 2},
            {"id": "t_high", "value": 8},
        ],
        "rules": [
            {
                "effect": "include",
                "when": [
                    {"field": "value", "operator": ">=", "value": 2},
                    {"field": "value", "operator": "<=", "value": 8},
                ],
            }
        ],
        "expected": {"status": "return", "value": []},
    })
    assert result.status == "inconsistent"


def test_boundary_inventory_equal_threshold_is_excluded_by_strict_operator():
    result = check_plan_example({
        "kind": "boundary",
        "records": [{"id": "A", "stock": 5}],
        "rules": [
            {"effect": "include", "when": [{"field": "stock", "operator": "<", "value": 5}]}
        ],
        "expected": {"status": "return", "value": []},
    })
    assert result.status == "consistent"

    wrong = check_plan_example({
        "kind": "boundary",
        "records": [{"id": "A", "stock": 5}],
        "rules": [
            {"effect": "include", "when": [{"field": "stock", "operator": "<", "value": 5}]}
        ],
        "expected": {"status": "return", "value": ["A"]},
    })
    assert wrong.status == "inconsistent"


def test_boundary_label_without_any_equal_threshold_input_is_contradiction():
    result = check_plan_example({
        "kind": "boundary",
        "records": [{"id": "C", "stock": 3}],
        "rules": [
            {"effect": "include", "when": [{"field": "stock", "operator": "<", "value": 5}]}
        ],
        "expected": {"status": "return", "value": ["C"]},
    })
    assert result.status == "inconsistent"
    assert any("阈值" in issue for issue in result.issues)


# --- exception / malformed cases -----------------------------------------


def test_exception_case_expected_error_must_match_source_error_branch():
    spec = {
        "kind": "exception",
        "records": [{"id": "o1", "status": "paid", "amount": -1}],
        "rules": [
            {
                "effect": "error",
                "when": [{"field": "amount", "operator": "<", "value": 0}],
                "error_type": "ValueError",
            },
            {"effect": "include", "when": [{"field": "amount", "operator": ">=", "value": 0}]},
        ],
    }
    result = check_plan_example({
        **spec,
        "expected": {"status": "error", "error_type": "ValueError"},
    })
    assert result.status == "consistent"

    wrong_type = check_plan_example({
        **spec,
        "expected": {"status": "error", "error_type": "KeyError"},
    })
    assert wrong_type.status == "inconsistent"

    normal_label = check_plan_example({
        **spec,
        "kind": "normal",
        "expected": {"status": "error", "error_type": "ValueError"},
    })
    assert normal_label.status == "inconsistent"


def test_partial_structured_information_is_unverifiable_and_gives_only_steps():
    cases = [
        # Missing input field needed by the rule.
        {
            "kind": "normal",
            "records": [{"id": "A"}],
            "rules": [
                {"effect": "include", "when": [{"field": "stock", "operator": "<", "value": 5}]}
            ],
            "expected": {"status": "return", "value": []},
        },
        # Unsupported operator cannot be judged without source semantics.
        {
            "kind": "normal",
            "records": [{"id": "A", "stock": 5}],
            "rules": [
                {"effect": "include", "when": [{"field": "stock", "operator": "~", "value": 5}]}
            ],
            "expected": {"status": "return", "value": []},
        },
        # Expected error type but rule has no error_type.
        {
            "kind": "exception",
            "records": [{"id": "A", "amount": -1}],
            "rules": [
                {"effect": "error", "when": [{"field": "amount", "operator": "<", "value": 0}]}
            ],
            "expected": {"status": "error", "error_type": "ValueError"},
        },
        # Missing kind classification.
        {
            "records": [],
            "rules": [
                {"effect": "include", "when": [{"field": "stock", "operator": "<", "value": 5}]}
            ],
            "expected": {"status": "return", "value": []},
        },
    ]
    for spec in cases:
        result = check_plan_example(spec)
        assert result.status == "unverifiable"
        assert result.issues == ()
        assert result.verification_steps


def test_unstructured_text_is_rejected_by_consistency_checker():
    with pytest.raises(TypeError):
        check_plan_example("库存小于5的项")


# --- prompt contract (ordinary report) ------------------------------------


def test_ordinary_report_prompt_separates_kinds_and_forbids_contradictory_expectations():
    prompt = instructions()
    assert "分列正常、边界、异常用例" in prompt
    assert "每例写具体输入与预期并逐项对照原文条件" in prompt
    assert "<不含相等，<=含相等，>不含相等，>=含相等" in prompt
    assert "原文规定的非法项须预期具体异常，不得仍给出正常汇总" in prompt
    assert "边界例输入须恰等于阈值或端点" in prompt
    assert "预期须由同一组条件复算" in prompt
    assert "只写验证步骤，不猜返回值" in prompt


def test_ordinary_report_prompt_does_not_hardcode_scenario_answers():
    prompt = instructions()
    for literal_answer in (
        "库存",
        "订单",
        "测温",
        "阈值5",
        "A=5",
        "B=10",
        "C=3",
        "temperature_anomalies",
        "inventory_low_stock",
        "total_paid_cents",
    ):
        assert literal_answer not in prompt


def test_consistency_checker_uses_caller_threshold_not_fixed_answer():
    spec = {
        "kind": "normal",
        "records": [
            {"id": "x", "score": 7},
            {"id": "y", "score": 2},
            {"id": "z", "score": 9},
        ],
        "rules": [
            {"effect": "include", "when": [{"field": "score", "operator": ">=", "value": 7}]}
        ],
    }
    assert (
        check_plan_example({**spec, "expected": {"status": "return", "value": ["x", "z"]}}).status
        == "consistent"
    )
    assert (
        check_plan_example({**spec, "expected": {"status": "return", "value": ["y"]}}).status
        == "inconsistent"
    )


@pytest.mark.parametrize("limit, value", [(2**53 + 1, 2**53), (0.01, 0.01 - 1e-11)])
def test_strict_threshold_compares_original_values_without_rounding(limit, value):
    spec = {
        "kind": "normal",
        "records": [{"id": "x", "v": value}],
        "rules": [{"effect": "include", "when": [{"field": "v", "operator": "<", "value": limit}]}],
        "expected": {"status": "return", "value": ["x"]},
    }
    assert check_plan_example(spec).status == "consistent"
    assert check_plan_example({**spec, "kind": "boundary"}).status == "inconsistent"


def test_declared_sum_cannot_round_two_large_integers_to_the_same_float():
    spec = {
        "kind": "normal",
        "records": [{"id": "x", "v": 2**53 + 1}],
        "rules": [{"effect": "include", "when": [{"field": "v", "operator": ">", "value": 0}]}],
        "aggregate": {"field": "v"},
        "expected": {"status": "return", "value": 2**53},
    }
    assert check_plan_example(spec).status == "inconsistent"
    spec["records"] = [{"v": 0.1}, {"v": 0.2}]
    spec["expected"]["value"] = 0.3
    assert check_plan_example(spec).status == "consistent"


def test_exclude_only_filter_preserves_other_records_and_requires_unambiguous_ids():
    spec = {
        "kind": "normal",
        "records": [{"id": "q", "v": 7}, {"id": "p", "v": 2}],
        "rules": [{"effect": "exclude", "when": [{"field": "v", "operator": "==", "value": 2}]}],
        "expected": {"status": "return", "value": ["q"]},
    }
    assert check_plan_example(spec).status == "consistent"
    spec["records"][1]["id"] = "q"
    assert check_plan_example(spec).status == "unverifiable"


@pytest.mark.parametrize("invalid", [True, float("nan"), float("inf"), "1"])
def test_non_numeric_record_does_not_validate_numeric_equality(invalid):
    result = check_plan_example({
        "kind": "normal",
        "records": [{"id": "q", "v": invalid}],
        "rules": [{"effect": "include", "when": [{"field": "v", "operator": "==", "value": 1}]}],
        "expected": {"status": "return", "value": ["q"]},
    })
    assert result.status == "unverifiable"


def test_overlapping_include_and_exclude_do_not_depend_on_order():
    rules = [
        {"effect": "include", "when": [{"field": "v", "operator": ">=", "value": 5}]},
        {"effect": "exclude", "when": [{"field": "tag", "operator": "==", "value": "old"}]},
    ]
    for order in (rules, rules[::-1]):
        result = check_plan_example({
            "kind": "normal", "records": [{"id": "A", "v": 7, "tag": "old"}],
            "rules": order, "expected": {"status": "return", "value": ["A"]},
        })
        assert result.status == "unverifiable"


# --- Card D prompt/review clarifications ---------------------------------


def test_prompt_clarifies_equality_exceptions_order_and_pending_receipts():
    prompt = instructions()
    assert "==含相等，!=不含相等" in prompt
    assert "kind:normal|boundary|exception" in prompt
    assert "effect:include|exclude|error" in prompt
    assert "先判error" in prompt and "只用include或只用exclude，不混用" in prompt
    assert "status:error" in prompt and "error_type" in prompt
    assert "非空唯一字符串" in prompt
    assert "按记录原序不排序" in prompt
    assert "手算复算" in prompt
    assert "实际运行回执、实测与差异留空" in prompt
    assert "不得写成已运行、已通过或已验证" in prompt


def test_prompt_and_bounded_guide_keep_review_terms_generic():
    prompt = instructions()
    guide = attach_bounded_facts(build_evidence_contexts(evidenced_result()))[0].plan_checks
    for phrase in ("库存", "订单", "测温", "temperature_anomalies", "inventory_low_stock"):
        assert phrase not in prompt
        assert phrase not in guide
    assert "等值条件（==/!=）" in guide
    assert "重复标识" in guide
    assert "取值非法含负数" in guide
    assert "空标识（空白或非字符串）" in guide
    assert "实际运行回执" in guide


def test_equality_operator_includes_equal_threshold_and_not_equal_excludes_it():
    records = [{"id": "A", "qty": 5}, {"id": "B", "qty": 6}]
    equal_spec = {
        "kind": "boundary",
        "records": records,
        "rules": [
            {"effect": "include", "when": [{"field": "qty", "operator": "==", "value": 5}]}
        ],
    }
    assert check_plan_example({
        **equal_spec, "expected": {"status": "return", "value": ["A"]},
    }).status == "consistent"
    assert check_plan_example({
        **equal_spec, "expected": {"status": "return", "value": ["B"]},
    }).status == "inconsistent"

    not_equal = {
        "kind": "normal",
        "records": records,
        "rules": [
            {"effect": "include", "when": [{"field": "qty", "operator": "!=", "value": 5}]}
        ],
    }
    assert check_plan_example({
        **not_equal, "expected": {"status": "return", "value": ["B"]},
    }).status == "consistent"
    assert check_plan_example({
        **not_equal, "expected": {"status": "return", "value": ["A", "B"]},
    }).status == "inconsistent"


def test_exception_encoding_covers_negative_value_empty_field_and_invalid_row():
    rules = [
        {
            "effect": "error",
            "when": [{"field": "qty", "operator": "<", "value": 0}],
            "error_type": "ValueError",
        },
        {"effect": "include", "when": [{"field": "qty", "operator": "<", "value": 5}]},
    ]
    negative = check_plan_example({
        "kind": "exception",
        "records": [{"id": "A", "qty": -1}],
        "rules": rules,
        "expected": {"status": "error", "error_type": "ValueError"},
    })
    assert negative.status == "consistent"

    wrong_type = check_plan_example({
        "kind": "exception",
        "records": [{"id": "A", "qty": -1}],
        "rules": rules,
        "expected": {"status": "error", "error_type": "TypeError"},
    })
    assert wrong_type.status == "inconsistent"

    empty_field = check_plan_example({
        "kind": "exception",
        "records": [{"id": "sku-1", "sku": "", "qty": 1}],
        "rules": [
            {
                "effect": "error",
                "when": [{"field": "sku", "operator": "==", "value": ""}],
                "error_type": "ValueError",
            },
            {"effect": "include", "when": [{"field": "sku", "operator": "!=", "value": ""}]},
        ],
        "expected": {"status": "error", "error_type": "ValueError"},
    })
    assert empty_field.status == "consistent"

    with_invalid = check_plan_example({
        "kind": "normal",
        "records": [{"id": "A", "qty": 5}, {"id": "B", "qty": 1}],
        "rules": rules,
        "expected": {"status": "return", "value": ["B"]},
        "invalid": {"id": "C", "qty": -2},
    })
    assert with_invalid.status == "consistent"
    assert with_invalid.exception_name == "ValueError"

    unmatched_invalid = check_plan_example({
        "kind": "normal",
        "records": [{"id": "A", "qty": 5}, {"id": "B", "qty": 1}],
        "rules": rules,
        "expected": {"status": "return", "value": ["B"]},
        "invalid": {"id": "C", "qty": 2},
    })
    assert unmatched_invalid.status == "inconsistent"


def test_filter_ids_must_be_unique_nonempty_and_return_in_input_order():
    rules = [
        {"effect": "include", "when": [{"field": "qty", "operator": "<", "value": 4}]},
    ]
    records = [{"id": "Z", "qty": 0}, {"id": "A", "qty": 1}, {"id": "M", "qty": 4}]
    assert check_plan_example({
        "kind": "normal",
        "records": records,
        "rules": rules,
        "expected": {"status": "return", "value": ["Z", "A"]},
    }).status == "consistent"
    assert check_plan_example({
        "kind": "normal",
        "records": records,
        "rules": rules,
        "expected": {"status": "return", "value": ["A", "Z"]},
    }).status == "inconsistent"

    duplicate = check_plan_example({
        "kind": "normal",
        "records": [{"id": "Z", "qty": 0}, {"id": "Z", "qty": 1}],
        "rules": rules,
        "expected": {"status": "return", "value": ["Z", "Z"]},
    })
    assert duplicate.status == "unverifiable"

    empty_id = check_plan_example({
        "kind": "normal",
        "records": [{"id": "", "qty": 0}],
        "rules": rules,
        "expected": {"status": "return", "value": [""]},
    })
    assert empty_id.status == "unverifiable"


def test_rendered_plan_steps_show_derived_expectation_and_blank_receipts():
    spec = {
        "kind": "normal",
        "records": [{"id": "Z", "qty": 0}, {"id": "A", "qty": 1}, {"id": "M", "qty": 4}],
        "rules": [
            {"effect": "include", "when": [{"field": "qty", "operator": "<", "value": 4}]}
        ],
        "expected": {"status": "return", "value": ["Z", "A"]},
    }
    result = check_plan_example(spec)
    assert result.status == "consistent"
    steps = plan_example_steps(spec, result)
    assert steps[-1].endswith("预期返回['Z', 'A']，实测留空待核验。")
    assert all("已运行" not in step and "已通过" not in step for step in steps)
