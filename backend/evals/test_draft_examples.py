"""Independent positive/negative tests for check_draft_examples (stdlib unittest)."""
from __future__ import annotations

import copy
import inspect
import json
import unittest
from pathlib import Path

import check_draft_examples as checker

_META = {
    "total_paid_cents": ("paid_orders.py", 1, 10),
    "inventory_low_stock": ("inventorylowstock.py", 1, 14),
    "temperature_anomalies": ("temperatureanomaly.py", 2, 14),
}

GOOD = {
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
        (
            "待测假设：inventory_low_stock([('A',-1)],2)→ValueError；"
            "inventory_low_stock('x',2)→TypeError；"
            "inventory_low_stock([('A',1)],True)→ValueError；"
            "inventory_low_stock([('',1)],2)→ValueError"
        ),
    ],
    "temperature": [
        "待测假设：temperature_anomalies([('A',10),('B',20),('C',30)],10,30) → []",
        (
            "待测假设：temperature_anomalies([('C',31),('A',10),('B',9)],10,30) "
            "-> ['C','B']"
        ),
        (
            "待测假设：temperature_anomalies([('Z','x')],10,30) → ValueError；"
            "temperature_anomalies([],30,10) → ValueError；"
            "temperature_anomalies([('',10)],10,30) → ValueError"
        ),
    ],
}

_KIND_FUN = {
    "orders": "total_paid_cents",
    "inventory": "inventory_low_stock",
    "temperature": "temperature_anomalies",
}


def _reference(function, **overrides):
    file, start, end = _META[function]
    reference = {
        "citationId": "R1-E1",
        "file": file,
        "lineStart": start,
        "lineEnd": end,
        "snippet": inspect.getsource(getattr(checker, function)).strip(),
    }
    reference.update(overrides)
    return reference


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


def _doc(kind, steps=None, reference=None):
    function = _KIND_FUN[kind]
    return {
        "requirement": f"使用 {function} 的匿名投影样例",
        "references": [reference if reference is not None else _reference(function)],
        "draft": {
            "deliverable": "记录文件.csv，含输入、预期、实测、差异列，实测待核验",
            "steps": copy.deepcopy(GOOD[kind] if steps is None else steps),
            "acceptanceChecks": ["核对表达式、预期、实测与差异。"],
        },
    }


class CheckDraftExamplesTest(unittest.TestCase):
    def test_all_three_compliant_documents_pass(self):
        for kind, expected_count in (("orders", 4), ("inventory", 6), ("temperature", 5)):
            with self.subTest(kind=kind):
                result = checker.check_draft(_doc(kind))
                self.assertTrue(result["passed"], result["issues"])
                self.assertEqual(result["issues"], [])
                self.assertEqual(len(result["checks"]), expected_count)
                self.assertTrue(all(check["passed"] for check in result["checks"]))
                self.assertTrue(all(check["outcome"] in ("return", "exception")
                                    for check in result["checks"]))

    def test_type_sensitive_comparison_and_wrong_expectations_fail(self):
        cases = [
            (
                "orders",
                "待测假设：total_paid_cents([{'status':'paid','amount_cents':1}]) → True",
                "不匹配",
            ),
            (
                "inventory",
                "待测假设：inventory_low_stock([('A',1)],2) → ('A',)",
                "不匹配",
            ),
            (
                "orders",
                "待测假设：total_paid_cents([{'status':'paid','amount_cents':-1}]) → TypeError",
                "异常类型不匹配",
            ),
            (
                "orders",
                "待测假设：total_paid_cents([{'status':'paid','amount_cents':1}]) → 2",
                "不匹配",
            ),
        ]
        for kind, bad_step, expected_reason in cases:
            with self.subTest(bad_step=bad_step):
                steps = GOOD[kind] + [bad_step]
                result = checker.check_draft(_doc(kind, steps))
                self.assertFalse(result["passed"])
                failed = [check for check in result["checks"] if not check["passed"]]
                self.assertTrue(failed)
                self.assertTrue(any(expected_reason in check["reason"] for check in failed))
                self.assertTrue(any(expected_reason in issue for issue in result["issues"]))

    def test_dangerous_or_ambiguous_expressions_are_rejected(self):
        bad_clauses = [
            "待测假设：total_paid_cents([{'status':'paid','amount_cents':"
            "__import__('os').system('echo x')}]) → 0",
            "待测假设：total_paid_cents([{'status':'paid','amount_cents':1+2}]) → 3",
            "待测假设：total_paid_cents([{'status':'paid','amount_cents':x}]) → 0",
            "待测假设：inventory_low_stock([('A',1)],len('x')) → []",
            "待测假设：temperature_anomalies([('A',10)],10,30).__class__ → 1",
            "待测假设：temperature_anomalies([('A',1e999)],10,30) → ValueError",
            "待测假设：total_paid_cents([{'status':'paid','amount_cents':1,"
            "'amount_cents':2}]) → 1",
            "待测假设：total_paid_cents([]) → 0 -> 1",
            "待测假设：total_paid_cents([]) → UnknownOutput",
            "待测假设：total_paid_cents(" + "[" * 20 + "]" * 20 + ") → 0",
            "待测假设：total_paid_cents([{'status':'paid','amount_cents':"
            + "1" * 400 + "}]) → 0",
        ]
        for clause in bad_clauses:
            with self.subTest(clause=clause[:80]):
                result = checker.check_draft(_doc("orders", GOOD["orders"] + [clause]))
                self.assertFalse(result["passed"])
                failed = [check for check in result["checks"] if not check["passed"]]
                self.assertEqual(len(failed), 1)
                self.assertIn("解析被拒", failed[0]["reason"])

    def test_missing_argument_is_not_auto_filled(self):
        for expected in ("[]", "TypeError"):
            with self.subTest(expected=expected):
                bad = f"待测假设：inventory_low_stock([('A',1)]) → {expected}"
                result = checker.check_draft(_doc("inventory", GOOD["inventory"] + [bad]))
                self.assertFalse(result["passed"])
                failed = [check for check in result["checks"] if not check["passed"]]
                self.assertEqual(len(failed), 1)
                self.assertIn("参数", failed[0]["reason"])
                self.assertIn("禁止自动补参数", failed[0]["reason"])

    def test_forged_reference_source_file_or_lines_are_rejected(self):
        forged = [
            _reference("total_paid_cents", snippet=
                       inspect.getsource(checker.total_paid_cents).strip() + "\n# forged"),
            _reference("total_paid_cents", file="evil_paid_orders.py"),
            _reference("total_paid_cents", lineEnd=11),
            _reference("total_paid_cents", lineStart=0, lineEnd=9),
        ]
        for reference in forged:
            with self.subTest(reference=reference):
                result = checker.check_draft(_doc("orders", reference=reference))
                self.assertFalse(result["passed"])
                self.assertTrue(result["checks"])
                self.assertTrue(all(not check["passed"] for check in result["checks"]))
                self.assertTrue(all("来源核验失败" in check["reason"]
                                    for check in result["checks"]))
                self.assertTrue(any("来源" in issue or "核验" in issue
                                    for issue in result["issues"]))

    def test_prose_only_document_fails_even_if_it_claims_success(self):
        steps = ["已运行全部测试并确认函数正确，测试全部通过。"]
        doc = _doc("orders", steps)
        doc["draft"]["acceptanceChecks"] = ["全部通过，无需再测。"]
        result = checker.check_draft(doc)
        self.assertFalse(result["passed"])
        self.assertEqual(result["checks"], [])
        self.assertTrue(any("待测假设" in issue for issue in result["issues"]))

    def test_orders_coverage_gaps_are_reported(self):
        cases = [
            (
                [GOOD["orders"][0], GOOD["orders"][2]],
                "已付 0",
            ),
            (
                [
                    "待测假设：total_paid_cents([{'status':'paid','amount_cents':100},"
                    "{'status':'open','amount_cents':50}]) → 100",
                    GOOD["orders"][1],
                    GOOD["orders"][2],
                ],
                "两笔",
            ),
            (
                [
                    GOOD["orders"][0],
                    GOOD["orders"][1],
                    "待测假设：total_paid_cents([{'status':'paid','amount_cents':1.5}]) "
                    "→ ValueError",
                ],
                "负整数",
            ),
            (
                [
                    GOOD["orders"][0],
                    GOOD["orders"][1],
                    "待测假设：total_paid_cents([{'status':'paid','amount_cents':-1}]) "
                    "→ ValueError",
                ],
                "非整数",
            ),
        ]
        for steps, expected_issue in cases:
            with self.subTest(expected_issue=expected_issue):
                result = checker.check_draft(_doc("orders", steps))
                self.assertFalse(result["passed"])
                self.assertTrue(any(expected_issue in issue for issue in result["issues"]))

    def test_zero_quantity_is_distinct_from_an_empty_input(self):
        for original, replacement, issue in [
            ("('A',0)", "('A',1)", "零库存"),
            ("inventory_low_stock([],2)", "inventory_low_stock([('D',4)],2)", "空列表"),
        ]:
            with self.subTest(issue=issue):
                doc = _doc(
                "inventory", [s.replace(original, replacement) for s in GOOD["inventory"]]
            )
                result = checker.check_draft(doc)
                self.assertTrue(all(row["passed"] for row in result["checks"]))
                self.assertFalse(result["passed"])
                self.assertTrue(any(issue in msg for msg in result["issues"]))

    def test_inventory_coverage_gaps_are_reported(self):
        cases = [
            (
                [
                    "待测假设：inventory_low_stock([('A',1),('B',2),('C',5)],2) → ['A']",
                    GOOD["inventory"][1],
                ],
                "保序",
            ),
            (
                [
                    "待测假设：inventory_low_stock([('Z',1),('A',0),('C',5)],2) "
                    "→ ['Z','A']；inventory_low_stock([],2) → []",
                    GOOD["inventory"][1],
                ],
                "等于阈值",
            ),
            (
                [
                    "待测假设：inventory_low_stock([('Z',1),('B',2),('A',0)],2) "
                    "→ ['Z','A']；inventory_low_stock([],2) → []",
                    GOOD["inventory"][1],
                ],
                "大于阈值",
            ),
            (
                [GOOD["inventory"][0]],
                "非法输入",
            ),
        ]
        for steps, expected_issue in cases:
            with self.subTest(expected_issue=expected_issue):
                result = checker.check_draft(_doc("inventory", steps))
                self.assertFalse(result["passed"])
                self.assertTrue(any(expected_issue in issue for issue in result["issues"]))

    def test_inventory_invalid_branches_are_required_separately(self):
        clauses = GOOD["inventory"][1].removeprefix("待测假设：").split("；")
        expected_issues = (
            "漏测（inventory_low_stock）：缺少非法输入（数量非法）"
            "且精确匹配 ValueError 的异常样例",
            "漏测（inventory_low_stock）：缺少非法输入（非序列容器）"
            "且精确匹配 TypeError 的异常样例",
            "漏测（inventory_low_stock）：缺少非法输入（阈值非法）"
            "且精确匹配 ValueError 的异常样例",
            "漏测（inventory_low_stock）：缺少非法输入（空白或非字符串标识）"
            "且精确匹配 ValueError 的异常样例",
        )
        for clause, expected_issue in zip(clauses, expected_issues, strict=True):
            with self.subTest(clause=clause):
                steps = _edit_clause(GOOD["inventory"], clause)
                result = checker.check_draft(_doc("inventory", steps))
                self.assertFalse(result["passed"])
                self.assertTrue(all(check["passed"] for check in result["checks"]))
                self.assertEqual(result["issues"], [expected_issue])

    def test_inventory_bad_threshold_does_not_mask_later_branches(self):
        clauses = GOOD["inventory"][1].removeprefix("待测假设：").split("；")
        for original in (clause for clause in clauses if ",2)→" in clause):
            masked = original.replace(",2)→", ",0)→").replace("→TypeError", "→ValueError")
            with self.subTest(original=original):
                steps = _edit_clause(GOOD["inventory"], original, masked)
                result = checker.check_draft(_doc("inventory", steps))
                self.assertTrue(all(check["passed"] for check in result["checks"]))
                self.assertFalse(result["passed"])
                self.assertTrue(result["issues"])

    def test_inventory_wrong_exception_types_are_rejected(self):
        clauses = GOOD["inventory"][1].removeprefix("待测假设：").split("；")
        for original in clauses:
            actual = original.rsplit("→", 1)[1]
            expected = "ValueError" if actual == "TypeError" else "TypeError"
            wrong = original.removesuffix(actual) + expected
            with self.subTest(original=original):
                steps = _edit_clause(GOOD["inventory"], original, wrong)
                result = checker.check_draft(_doc("inventory", steps))
                self.assertFalse(result["passed"])
                failed = [check for check in result["checks"] if not check["passed"]]
                self.assertEqual(len(failed), 1)
                self.assertEqual(failed[0]["expected"], expected)
                self.assertEqual(failed[0]["actual"], actual)
                self.assertTrue(result["issues"])

    def test_temperature_coverage_gaps_are_reported(self):
        cases = [
            (
                [
                    "待测假设：temperature_anomalies([('C',30)],10,30) → []",
                    "待测假设：temperature_anomalies([('C',31),('B',9)],10,30) "
                    "-> ['C','B']",
                    GOOD["temperature"][2],
                ],
                "下限 low",
            ),
            (
                [
                    "待测假设：temperature_anomalies([('A',10),('B',20)],10,30) → []",
                    GOOD["temperature"][1],
                    GOOD["temperature"][2],
                ],
                "上限 high",
            ),
            (
                [
                    GOOD["temperature"][0],
                    "待测假设：temperature_anomalies([('C',31),('D',32)],10,30) "
                    "→ ['C','D']",
                    GOOD["temperature"][2],
                ],
                "两侧越界",
            ),
            (
                [
                    GOOD["temperature"][0],
                    "待测假设：temperature_anomalies([('A',9),('B',31)],10,30) "
                    "→ ['A','B']",
                    GOOD["temperature"][2],
                ],
                "输出顺序",
            ),
            (
                [GOOD["temperature"][0], GOOD["temperature"][1]],
                "非法输入",
            ),
        ]
        for steps, expected_issue in cases:
            with self.subTest(expected_issue=expected_issue):
                result = checker.check_draft(_doc("temperature", steps))
                self.assertFalse(result["passed"])
                self.assertTrue(any(expected_issue in issue for issue in result["issues"]))

    def test_temperature_endpoints_and_repeated_sensor_ids_are_legal(self):
        steps = [
            "待测假设：temperature_anomalies([('A',30),('A',30)],10,30) → []",
            (
                "待测假设：temperature_anomalies([('C',9),('A',10),('A',31)],10,30) "
                "→ ['C','A']"
            ),
            GOOD["temperature"][2],
        ]
        result = checker.check_draft(_doc("temperature", steps))
        self.assertTrue(result["passed"], result["issues"])
        self.assertEqual(len(result["checks"]), 5)
        self.assertTrue(all(check["passed"] for check in result["checks"]))

    def test_temperature_endpoint_and_duplicate_expectations_are_enforced(self):
        cases = (
            (
                "待测假设：temperature_anomalies([('A',10),('B',30)],10,30) → ['A','B']",
                [],
                ["A", "B"],
            ),
            (
                "待测假设：temperature_anomalies([('C',9),('A',10),('A',31)],10,30) "
                "→ ['A','C']",
                ["C", "A"],
                ["A", "C"],
            ),
            (
                "待测假设：temperature_anomalies([('C',9),('A',10),('A',31)],10,30) "
                "→ ['C','A','A']",
                ["C", "A"],
                ["C", "A", "A"],
            ),
        )
        for bad_step, actual, expected in cases:
            with self.subTest(bad_step=bad_step[:80]):
                result = checker.check_draft(
                    _doc("temperature", [bad_step, GOOD["temperature"][2]])
                )
                self.assertFalse(result["passed"])
                self.assertFalse(result["checks"][0]["passed"])
                self.assertEqual(result["checks"][0]["actual"], actual)
                self.assertEqual(result["checks"][0]["expected"], expected)

    def test_temperature_boundary_and_ordering_gaps_are_not_accepted(self):
        invalid_step = GOOD["temperature"][2]
        cases = (
            (
                "boundary",
                [
                    "待测假设：temperature_anomalies([('B',15),('C',20)],10,30) → []",
                    "待测假设：temperature_anomalies([('C',9),('A',31)],10,30) → ['C','A']",
                    invalid_step,
                ],
            ),
            (
                "ordering",
                [
                    "待测假设：temperature_anomalies([('A',10),('B',30)],10,30) → []",
                    "待测假设：temperature_anomalies([('A',9),('B',31)],10,30) → ['A','B']",
                    invalid_step,
                ],
            ),
        )
        for label, steps in cases:
            with self.subTest(label=label):
                result = checker.check_draft(_doc("temperature", steps))
                self.assertTrue(all(check["passed"] for check in result["checks"]))
                self.assertFalse(result["passed"])
                self.assertTrue(result["issues"])

    def test_persisted_real_drafts_are_not_modified_and_do_not_pass(self):
        root = Path(__file__).resolve().parent / "draft_examples"
        for name in ("orders.json", "inventory.json", "temperature.json"):
            with self.subTest(name=name):
                doc = json.loads((root / name).read_text(encoding="utf-8"))
                before = copy.deepcopy(doc)
                result = checker.check_draft(doc)
                self.assertFalse(result["passed"])
                self.assertTrue(result["issues"])
                self.assertEqual(doc, before)

    def test_anonymous_draft_with_equal_interval_ends_is_rejected(self):
        doc = _doc("temperature")
        doc["draft"]["steps"][0] = "待测假设：temperature_anomalies([('a',5)],5,5) → []"
        result = checker.check_draft(doc)
        self.assertFalse(result["passed"])
        self.assertEqual(result["checks"][0]["actual"], "ValueError")
        self.assertTrue(any("边界" in issue or "下限" in issue for issue in result["issues"]))

    def test_anonymous_order_filter_counts_only_paid_cents(self):
        doc = _doc("orders")
        doc["draft"]["steps"][0] = GOOD["orders"][0].replace("490", "990")
        result = checker.check_draft(doc)
        self.assertFalse(result["passed"])
        self.assertEqual(result["checks"][0]["actual"], 490)
        self.assertEqual(result["checks"][0]["expected"], 990)

    def test_invalid_range_does_not_exercise_sensor_or_reading_checks(self):
        doc = _doc("temperature")
        doc["draft"]["steps"][2] = "待测假设：temperature_anomalies([('', 'bad')],9,2) → ValueError"
        result = checker.check_draft(doc)
        self.assertTrue(all(item["passed"] for item in result["checks"]))
        self.assertFalse(result["passed"])
        self.assertEqual(len(result["issues"]), 2)
        self.assertIn("设备编号", result["issues"][0])
        self.assertIn("读数", result["issues"][1])

    def test_no_silent_skip_or_mixed_sources(self):
        for extra in ["未提供输入", "待测假设：inventory_low_stock([],1) → [] # 注释"]:
            doc = _doc("inventory", [*GOOD["inventory"][:2], extra])
            self.assertFalse(checker.check_draft(doc)["passed"])
        doc = _doc("temperature")
        doc["references"].append(_reference("temperature_anomalies", file="wrong.py"))
        self.assertFalse(checker.check_draft(doc)["passed"])

    def test_comments_and_unhandled_exceptions_are_rejected(self):
        for suffix in ("[] # 注释", "KeyError"):
            test = "待测假设：inventory_low_stock([],1) → " + suffix
            result = checker.check_draft(_doc("inventory", [test]))
            self.assertIn("解析被拒", result["checks"][0]["reason"])


if __name__ == "__main__":
    unittest.main()


def test_trusted_functions_remain_byte_identical_to_the_three_saved_examples():
    for case in ("orders", "inventory", "temperature"):
        fixture = Path(__file__).parent / "draft_examples" / (case + ".json")
        document = json.loads(fixture.read_text(encoding="utf-8"))
        reference, = document["references"]
        code = reference["snippet"].rstrip("\n")
        trusted = [spec for spec in checker._REGISTRY.values() if spec["file"] == reference["file"]]
        assert len(trusted) == 1
        assert code == inspect.getsource(trusted[0]["fn"]).strip()
        assert checker._reference_ok(reference, trusted[0])
