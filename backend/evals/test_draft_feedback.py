"""Local tests for draft_feedback (construct inputs in place)."""

from __future__ import annotations

import inspect
import unittest

from app.agents.contracts import (
    AIRequirementAnalysis,
    EvidenceCandidate,
    EvidenceTaskPlan,
    RequirementEvidenceContext,
)
from evals import check_draft_examples as checker
from evals.draft_feedback import verify_example_plan

_META = {
    "total_paid_cents": ("paid_orders.py", 1, 10),
    "inventory_low_stock": ("inventorylowstock.py", 1, 14),
    "temperature_anomalies": ("temperatureanomaly.py", 2, 14),
}

_INVENTORY_INVALID_STEP = (
    "待测假设：inventory_low_stock([('A',-1)],2)→ValueError；"
    "inventory_low_stock('x',2)→TypeError；"
    "inventory_low_stock([('A',1)],True)→ValueError；"
    "inventory_low_stock([('',1)],2)→ValueError"
)

_GOOD = {
    "orders": [
        (
            "待测假设：total_paid_cents([{'status':'paid','amount_cents':365},"
            "{'status':'open','amount_cents':500},"
            "{'status':'paid','amount_cents':125}]) -> 490"
        ),
        "待测假设：total_paid_cents([{'status':'paid','amount_cents':0}]) → 0",
        (
            "待测假设：total_paid_cents([{'status':'paid','amount_cents':-1}]) → ValueError；"
            "total_paid_cents([{'status':'paid','amount_cents':1.5}]) → ValueError"
        ),
    ],
    "inventory": [
        (
            "待测假设：inventory_low_stock([('Z',1),('B',2),('A',0),('C',5)],2) "
            "→ ['Z','A']；inventory_low_stock([],2) → []"
        ),
        _INVENTORY_INVALID_STEP,
    ],
    "temperature": [
        "待测假设：temperature_anomalies([('A',10),('B',20),('C',30)],10,30) → []",
        ("待测假设：temperature_anomalies([('C',31),('A',10),('B',9)],10,30) -> ['C','B']"),
        (
            "待测假设：temperature_anomalies([('Z','x')],10,30) → ValueError；"
            "temperature_anomalies([],30,10) → ValueError；"
            "temperature_anomalies([('',10)],10,30) → ValueError"
        ),
    ],
}

_KIND_FUNCTION = {
    "orders": "total_paid_cents",
    "inventory": "inventory_low_stock",
    "temperature": "temperature_anomalies",
}


def _source(function):
    return inspect.getsource(getattr(checker, function)).strip()


def _evidence(function, **overrides):
    file_name, line_start, line_end = _META[function]
    data = {
        "citation_id": "R1-E1",
        "file_path": file_name,
        "line_start": line_start,
        "line_end": line_end,
        "evidence_type": "implementation_code",
        "strength": "strong",
        "snippet": _source(function),
        "context_complete": True,
        "unit_complete": True,
        "truncated_lines": 0,
        "provenance": "portfolio",
        "function_line_start": line_start,
        "function_line_end": line_end,
        "source_line_count": line_end - line_start + 1,
    }
    data.update(overrides)
    return EvidenceCandidate(**data)


def _context(function, evidence=None):
    items = [_evidence(function)] if evidence is None else evidence
    return RequirementEvidenceContext(
        requirement_id="R1",
        requirement_title="按引用实现生成待核验样例",
        skill="Python",
        verdict="supported",
        rule_score=1.0,
        claimed=True,
        evidence=items,
    )


def _item(
    steps,
    *,
    citation_ids=None,
    requirement_id="R1",
    include_plan=True,
):
    plan = None
    if include_plan:
        plan = EvidenceTaskPlan(
            deliverable="记录文件.csv，含样例编号/输入/预期/实测/差异五列",
            steps=list(steps),
            acceptance_checks=["逐行核对步骤、预期、实测与异常类型，实测留空待核验"],
        )
    return AIRequirementAnalysis(
        requirement_id=requirement_id,
        explanation="仅按引用可见操作列出待测假设，实测待核验",
        citation_ids=["R1-E1"] if citation_ids is None else citation_ids,
        information_gap="尚缺运行记录，待核验",
        suggestion="补齐运行记录后再核验",
        confidence=0.5,
        task_plan=plan,
    )


def _edit_clause(steps, clause, replacement=None):
    result = []
    for step in steps:
        parts = [
            replacement if replacement is not None and part.strip() == clause else part
            for part in step.removeprefix("待测假设：").split("；")
            if replacement is not None or part.strip() != clause
        ]
        if parts:
            result.append("待测假设：" + "；".join(parts))
    return result


class DraftFeedbackTest(unittest.TestCase):
    def assert_invalid(self, context, item):
        with self.assertRaises(ValueError) as caught:
            verify_example_plan(context, item)
        message = str(caught.exception)
        self.assertTrue(message.startswith("draft_example_invalid: "))
        self.assertLessEqual(len(message), 180)
        return message

    def test_prefixed_evidence_is_bound_to_the_actual_upload(self):
        name = _KIND_FUNCTION["orders"]
        expected = "655d74c4-1821-4cd7-896b-b189ed3e1177"
        foreign = "4b8363f6-10dd-4e61-960c-c401b49c6f64"
        item = _item(_GOOD["orders"])
        for path, valid in (
            ("paid_orders.py", True),
            (f"{expected}/paid_orders.py", True),
            (f"{foreign}/paid_orders.py", False),
            (f"{expected}/nested/paid_orders.py", False),
            (f"{expected}/../paid_orders.py", False),
        ):
            context = _context(name, [_evidence(name, file_path=path)])
            with self.subTest(path=path):
                if valid:
                    verify_example_plan(context, item, project_version_id=expected)
                else:
                    with self.assertRaisesRegex(ValueError, "^draft_example_invalid: "):
                        verify_example_plan(context, item, project_version_id=expected)

    def test_valid_plans_pass_for_all_three_functions(self):
        for kind, steps in _GOOD.items():
            with self.subTest(kind=kind):
                function = _KIND_FUNCTION[kind]
                self.assertIsNone(
                    verify_example_plan(
                        _context(function),
                        _item(steps),
                    )
                )

    def test_missing_plan_or_reference_is_rejected_without_leaks(self):
        context = _context("total_paid_cents")
        missing_plan = self.assert_invalid(context, _item(_GOOD["orders"], include_plan=False))
        self.assertIn("task_plan", missing_plan)
        self.assertNotIn("R1-E1", missing_plan)

        missing_citation = self.assert_invalid(context, _item(_GOOD["orders"], citation_ids=[]))
        self.assertIn("引用", missing_citation)
        self.assertNotIn("R1-E1", missing_citation)

        unknown = self.assert_invalid(
            context, _item(_GOOD["orders"], citation_ids=["R9-E9_SECRET"])
        )
        self.assertIn("未知", unknown)
        self.assertNotIn("SECRET", unknown)
        self.assertNotIn("R9-E9", unknown)

        mismatch = self.assert_invalid(
            _context("total_paid_cents"),
            _item(_GOOD["orders"], requirement_id="R2"),
        )
        self.assertIn("不一致", mismatch)
        self.assertNotIn("R1-E1", mismatch)

    def test_non_personal_multi_select_and_duplicate_are_rejected(self):
        non_personal = _context(
            "total_paid_cents",
            evidence=[_evidence("total_paid_cents", provenance="reference")],
        )
        message = self.assert_invalid(non_personal, _item(_GOOD["orders"]))
        self.assertTrue("个人" in message or "portfolio" in message)
        self.assertNotIn("R1-E1", message)

        double_context = _context(
            "total_paid_cents",
            evidence=[
                _evidence("total_paid_cents"),
                _evidence("inventory_low_stock", citation_id="R1-E2"),
            ],
        )
        message = self.assert_invalid(
            double_context,
            _item(_GOOD["orders"], citation_ids=["R1-E1", "R1-E2"]),
        )
        self.assertTrue("多选" in message or "一条" in message)
        self.assertNotIn("R1-E1", message)
        self.assertNotIn("R1-E2", message)

        message = self.assert_invalid(
            _context("total_paid_cents"),
            _item(_GOOD["orders"], citation_ids=["R1-E1", "R1-E1"]),
        )
        self.assertIn("重复", message)
        self.assertNotIn("R1-E1", message)

    def test_forged_reference_is_rejected_without_source_or_id(self):
        forged_cases = [
            {"snippet": _source("total_paid_cents") + "\n# FORGED_TOKEN"},
            {"file_path": "FORGED_PATH.py"},
            {"line_start": 1, "line_end": 9},
        ]
        for overrides in forged_cases:
            with self.subTest(overrides=overrides):
                context = _context(
                    "total_paid_cents",
                    evidence=[_evidence("total_paid_cents", **overrides)],
                )
                message = self.assert_invalid(context, _item(_GOOD["orders"]))
                self.assertTrue("来源" in message or "核验" in message)
                self.assertNotIn("FORGED", message)
                self.assertNotIn("R1-E1", message)
                self.assertNotIn("def total_paid_cents", message)
                self.assertNotIn("amount_cents", message)
                self.assertNotIn("待测假设", message)

    def test_cross_function_citation_is_rejected(self):
        context = _context(
            "inventory_low_stock",
            evidence=[_evidence("inventory_low_stock")],
        )
        message = self.assert_invalid(context, _item(_GOOD["orders"]))
        self.assertTrue("来源" in message or "不一致" in message)
        self.assertNotIn("inventory_low_stock", message)
        self.assertNotIn("total_paid_cents", message)

    def test_boundary_misreport_gives_step_and_boundary_hints(self):
        steps = [
            "待测假设：temperature_anomalies([('b',10),('a',20),('c',15)],10,20) → ['b','a']",
            "待测假设：temperature_anomalies([('b',9),('a',21)],10,20) -> ['b','a']",
            (
                "待测假设：temperature_anomalies([],20,10) → ValueError；"
                "temperature_anomalies([('',15)],10,20) → ValueError；"
                "temperature_anomalies([('a','x')],10,20) → ValueError"
            ),
        ]
        message = self.assert_invalid(_context("temperature_anomalies"), _item(steps))
        self.assertEqual(
            message,
            "draft_example_invalid: "
            "步1第1例等于下限或上限的读数不越界，只保留严格越界项；"
            "返回列表长度不符（预期2实际0）；"
            "步1同例补读数等于下限low的边界例（取等须排除）且预期排除，保留其余；"
            "步1同例补读数等于上限high的边界例（取等须排除）且预期排除，保留其余",
        )
        self.assertNotIn("temperature_anomalies", message)

    def test_missing_coverage_hints_include_zero_and_equal_threshold(self):
        cases = (
            (
                "待测假设：inventory_low_stock([('Z',1),('A',1),('B',2),('C',5)],2) → ['Z','A']",
                "步1列表追加数量为零的新编号（库存为零的命中例）并按原序列入预期，保留其余",
            ),
            (
                "待测假设：inventory_low_stock([('Z',1),('A',0),('C',5)],2) → ['Z','A']",
                "步1列表追加新编号，数量为与第2参数相同整数（恰等阈值须排除），预期列表排除，保留原有两命中、乱序、零及其他",
            ),
        )
        for good, hint in cases:
            with self.subTest(hint=hint):
                steps = [
                    good,
                    "待测假设：inventory_low_stock([],2) → []",
                    _INVENTORY_INVALID_STEP,
                ]
                message = self.assert_invalid(
                    _context("inventory_low_stock"), _item(steps)
                )
                self.assertEqual(message, "draft_example_invalid: " + hint)
                self.assertNotIn("inventory_low_stock", message)

    def test_missing_ordering_coverage_is_reported(self):
        steps = [
            "待测假设：temperature_anomalies([('A',10),('B',20),('C',30)],10,30) → []",
            "待测假设：temperature_anomalies([('A',9),('B',31)],10,30) → ['A','B']",
            (
                "待测假设：temperature_anomalies([('A','x')],10,30) → ValueError；"
                "temperature_anomalies([],30,10) → ValueError；"
                "temperature_anomalies([('',15)],10,30) → ValueError"
            ),
        ]
        message = self.assert_invalid(_context("temperature_anomalies"), _item(steps))
        self.assertEqual(
            message,
            "draft_example_invalid: "
            "步2两项越界编号逆字母序，预期按原序（非升序），保留其余",
        )
        self.assertNotIn("temperature_anomalies", message)

    def test_exception_type_difference_is_concise_and_safe(self):
        steps = list(_GOOD["orders"])
        steps[2] = steps[2].replace(
            "amount_cents':-1}]) → ValueError",
            "amount_cents':-1}]) → TypeError",
        )
        message = self.assert_invalid(_context("total_paid_cents"), _item(steps))
        self.assertIn("步3第1例", message)
        self.assertIn("异常类型不符", message)
        self.assertIn("ValueError", message)
        self.assertIn("TypeError", message)
        self.assertNotIn("amount_cents", message)
        self.assertNotIn("待测假设", message)

    def test_raw_expression_and_untrusted_values_do_not_leak(self):
        steps = [
            (
                "待测假设：total_paid_cents([{'status':'paid','amount_cents':1},"
                "{'status':'UNPAID_SECRET_TOKEN','amount_cents':999}]) → 1000"
            )
        ]
        message = self.assert_invalid(_context("total_paid_cents"), _item(steps))
        self.assertIn("步1第1例", message)
        self.assertNotIn("UNPAID_SECRET_TOKEN", message)
        self.assertNotIn("amount_cents", message)
        self.assertNotIn("1000", message)
        self.assertNotIn("待测假设", message)

    def test_single_missing_equal_threshold_gives_actionable_fix(self):
        steps = [
            "待测假设：inventory_low_stock([('Z',1),('A',0),('C',5)],2) → ['Z','A']",
            "待测假设：inventory_low_stock([],2) → []",
            _INVENTORY_INVALID_STEP,
        ]
        message = self.assert_invalid(_context("inventory_low_stock"), _item(steps))
        self.assertEqual(
            message,
            "draft_example_invalid: "
            "步1列表追加新编号，数量为与第2参数相同整数（恰等阈值须排除），"
            "预期列表排除，保留原有两命中、乱序、零及其他",
        )
        self.assertNotIn("inventory_low_stock", message)

    def test_multiple_missing_inventory_hints_are_actionable_and_safe(self):
        steps = [
            "待测假设：inventory_low_stock([('Z',1),('A',1)],2) → ['Z','A']",
            _INVENTORY_INVALID_STEP,
        ]
        message = self.assert_invalid(_context("inventory_low_stock"), _item(steps))
        self.assertEqual(
            message,
            "draft_example_invalid: "
            "任一步补空列表配合法阈值返回空列表，保留其余；"
            "步1列表追加数量为零的新编号（库存为零的命中例）并按原序列入预期，保留其余；"
            "步1列表追加新编号，数量为与第2参数相同整数（恰等阈值须排除），"
            "预期列表排除，保留原有两命中、乱序、零及其他；"
            "步1列表追加新编号，数量为大于第2参数的整数（大于阈值须排除），预期排除，保留其余",
        )
        self.assertNotIn("inventory_low_stock", message)

    def test_missing_boundary_and_out_of_range_hints_are_actionable(self):
        steps = [
            "待测假设：temperature_anomalies([('A',15),('B',16)],10,30) → []",
            _GOOD["temperature"][2],
        ]
        message = self.assert_invalid(_context("temperature_anomalies"), _item(steps))
        self.assertEqual(
            message,
            "draft_example_invalid: "
            "步1同例补读数等于下限low的边界例（取等须排除）且预期排除，保留其余；"
            "步1同例补读数等于上限high的边界例（取等须排除）且预期排除，保留其余；"
            "步2同例补低于low且高于high的两个读数（两侧越界），预期都列入，保留其余；"
            "步2两项越界编号逆字母序，预期按原序（非升序），保留其余",
        )
        self.assertNotIn("temperature_anomalies", message)


    def test_temperature_endpoints_and_repeated_sensor_ids_pass(self):
        steps = [
            "待测假设：temperature_anomalies([('A',30),('A',30)],10,30) → []",
            (
                "待测假设：temperature_anomalies([('C',9),('A',10),('A',31)],10,30) "
                "→ ['C','A']"
            ),
            _GOOD["temperature"][2],
        ]
        self.assertIsNone(
            verify_example_plan(_context("temperature_anomalies"), _item(steps))
        )

    def test_temperature_wrong_expectations_are_rejected_without_leaks(self):
        steps = [
            (
                "待测假设：temperature_anomalies([('SECRET_SENSOR',10),"
                "('SECRET_SENSOR',30)],10,30) → ['SECRET_SENSOR']"
            ),
            _GOOD["temperature"][2],
        ]
        message = self.assert_invalid(_context("temperature_anomalies"), _item(steps))
        self.assertEqual(
            message,
            "draft_example_invalid: "
            "步1第1例等于下限或上限的读数不越界，只保留严格越界项；"
            "返回列表长度不符（预期1实际0）；"
            "步1同例补读数等于下限low的边界例（取等须排除）且预期排除，保留其余；"
            "步1同例补读数等于上限high的边界例（取等须排除）且预期排除，保留其余；"
            "步2同例补低于low且高于high的两个读数（两侧越界），预期都列入，保留其余",
        )
        self.assertNotIn("SECRET_SENSOR", message)

    def test_inventory_branch_gaps_are_reported_without_leaks(self):
        clauses = _INVENTORY_INVALID_STEP.removeprefix("待测假设：").split("；")
        hints = (
            "补负数、布尔或非整数数量触发ValueError的异常例，保留其余",
            "补有效阈值配非序列输入触发TypeError的异常例，保留其余",
            "补非法阈值（非正整数或布尔）触发ValueError的异常例，保留其余",
            "补空白或非字符串标识触发ValueError的异常例，保留其余",
        )
        for clause, hint in zip(clauses, hints, strict=True):
            with self.subTest(clause=clause):
                steps = _edit_clause(_GOOD["inventory"], clause)
                message = self.assert_invalid(
                    _context("inventory_low_stock"), _item(steps)
                )
                self.assertEqual(message, "draft_example_invalid: " + hint)
                self.assertNotIn("inventory_low_stock", message)

    def test_bad_threshold_mask_feedback_is_private(self):
        steps = _edit_clause(
            _GOOD["inventory"],
            "inventory_low_stock([('A',-1)],2)→ValueError",
            "inventory_low_stock([('LEAK_MASK_SKU',-1)],0)→ValueError",
        )
        message = self.assert_invalid(_context("inventory_low_stock"), _item(steps))
        self.assertEqual(
            message,
            "draft_example_invalid: "
            "补负数、布尔或非整数数量触发ValueError的异常例，保留其余",
        )
        self.assertNotIn("LEAK_MASK_SKU", message)

    def test_wrong_exception_feedback_is_private(self):
        steps = _edit_clause(
            _GOOD["inventory"],
            "inventory_low_stock('x',2)→TypeError",
            "inventory_low_stock('LEAK_WRONG_TYPE',2)→ValueError",
        )
        message = self.assert_invalid(_context("inventory_low_stock"), _item(steps))
        self.assertEqual(
            message,
            "draft_example_invalid: "
            "步2第2例异常类型不符：预期ValueError实际TypeError；"
            "补有效阈值配非序列输入触发TypeError的异常例，保留其余",
        )
        self.assertNotIn("LEAK_WRONG_TYPE", message)


if __name__ == "__main__":
    unittest.main()
