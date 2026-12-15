"""Local plan-verifier loop tests (stdlib unittest, no model or network calls)."""

from __future__ import annotations

import asyncio
import contextvars
import sys
import unittest
from pathlib import Path

_BACKEND = Path(__file__).resolve().parents[1]
if str(_BACKEND) not in sys.path:
    sys.path.insert(0, str(_BACKEND))

from app.agents import contracts  # noqa: E402
from app.agents.contracts import (  # noqa: E402
    DRAFT_EXAMPLE_INVALID_PREFIX,
    AIRequirementAnalysis,
    DraftExampleMismatch,
    EvidenceAnalysis,
    RequirementEvidenceContext,
    validate_grounded_analysis,
)
from app.agents.evidence_workflow import (  # noqa: E402
    _capture_guard_interceptions,
    _full_repair_feedback,
    _guard_reason_code,
    _repair_hint,
)


def _context(requirement_id: str = "R1") -> RequirementEvidenceContext:
    return RequirementEvidenceContext(
        requirement_id=requirement_id,
        requirement_title="核对提交材料",
        skill="Python",
        verdict="gap",
        rule_score=0.0,
        claimed=False,
    )


def _item(requirement_id: str = "R1") -> AIRequirementAnalysis:
    return AIRequirementAnalysis(
        requirement_id=requirement_id,
        explanation="缺少记录，待核验",
        citation_ids=[],
        information_gap="缺少记录：尚未核验项",
        suggestion="待补材料或核验点",
        confidence=0.5,
        rating=None,
        task_plan=None,
    )


def _analysis(*items: AIRequirementAnalysis) -> EvidenceAnalysis:
    return EvidenceAnalysis(
        summary="结论：缺少记录，待核验",
        items=list(items) or [_item()],
        model="local-test",
    )


class PlanVerifierTest(unittest.TestCase):
    def setUp(self) -> None:
        self._cleanup_token = contracts.plan_verifier.set(None)

    def tearDown(self) -> None:
        contracts.plan_verifier.reset(self._cleanup_token)

    def test_default_disabled_and_non_strict_validation_skips_verifier(self):
        self.assertIsNone(contracts.plan_verifier.get())
        validate_grounded_analysis([_context()], _analysis(), enforce_plan_completeness=True)

        calls = []

        def verifier(context, item):
            calls.append((context.requirement_id, item.requirement_id))
            raise ValueError("must not run when completeness is not enforced")

        token = contracts.plan_verifier.set(verifier)
        try:
            validate_grounded_analysis([_context()], _analysis())
        finally:
            contracts.plan_verifier.reset(token)
        self.assertEqual(calls, [])

    def test_strict_validation_calls_verifier_for_every_item_even_without_plan(self):
        calls = []

        def verifier(context, item):
            calls.append((context.requirement_id, item.requirement_id, item.task_plan))

        token = contracts.plan_verifier.set(verifier)
        try:
            validate_grounded_analysis(
                [_context("R1"), _context("R2")],
                _analysis(_item("R1"), _item("R2")),
                enforce_plan_completeness=True,
            )
        finally:
            contracts.plan_verifier.reset(token)
        self.assertEqual(calls, [("R1", "R1", None), ("R2", "R2", None)])

    def test_existing_validation_still_blocks_before_verifier(self):
        calls = []

        def verifier(context, item):
            calls.append(item.requirement_id)

        bad_item = _item().model_copy(update={"information_gap": None})
        token = contracts.plan_verifier.set(verifier)
        try:
            with self.assertRaisesRegex(ValueError, "information gap"):
                validate_grounded_analysis(
                    [_context()],
                    _analysis(bad_item),
                    enforce_plan_completeness=True,
                )
        finally:
            contracts.plan_verifier.reset(token)
        self.assertEqual(calls, [])

    def test_failure_raises_fixed_safe_error_and_is_not_swallowed(self):
        def verifier(context, item):
            raise ValueError("SENSITIVE_DRAFT_TEXT_SHOULD_NOT_LEAK")

        token = contracts.plan_verifier.set(verifier)
        try:
            with self.assertRaises(ValueError) as caught:
                validate_grounded_analysis(
                    [_context()], _analysis(), enforce_plan_completeness=True
                )
        finally:
            contracts.plan_verifier.reset(token)
        message = str(caught.exception)
        self.assertTrue(message.startswith("draft_example_invalid: "))
        self.assertGreater(len(message), len("draft_example_invalid: "))
        self.assertNotIn("SENSITIVE_DRAFT_TEXT_SHOULD_NOT_LEAK", message)

        def crashing(context, item):
            raise RuntimeError("verifier bug")

        token = contracts.plan_verifier.set(crashing)
        try:
            with self.assertRaisesRegex(RuntimeError, "verifier bug"):
                validate_grounded_analysis(
                    [_context()], _analysis(), enforce_plan_completeness=True
                )
        finally:
            contracts.plan_verifier.reset(token)

    def test_failure_feedback_is_specific_concise_and_sanitized(self):
        def verifier(context, item):
            raise ValueError("raw private draft text")

        token = contracts.plan_verifier.set(verifier)
        try:
            with self.assertRaises(ValueError) as caught:
                validate_grounded_analysis(
                    [_context()], _analysis(), enforce_plan_completeness=True
                )
        finally:
            contracts.plan_verifier.reset(token)
        error = caught.exception
        reason = str(error)
        contexts = [_context()]
        failures = {"R1": reason[:160]}

        feedback = _full_repair_feedback(error, failures)
        hint = _repair_hint(reason)
        self.assertTrue(hint)
        self.assertIn(reason, feedback)
        self.assertEqual(feedback.count(reason), 1)
        self.assertIn(hint, feedback)
        self.assertNotIn("raw private draft text", feedback)

        self.assertEqual(_guard_reason_code(reason), "draft_example_invalid")
        rows = _capture_guard_interceptions(
            contexts, failures, error, "blocked_fallback", "analysis"
        )
        self.assertEqual(rows[0]["reasonCode"], "draft_example_invalid")
        self.assertEqual(rows[0]["requirementId"], "R1")
        self.assertNotIn("raw private draft text", repr(rows))

    def test_trusted_mismatch_body_is_prefixed_sanitized_and_bounded(self):
        error = DraftExampleMismatch("缺少待测样例")
        self.assertIsInstance(error, ValueError)
        self.assertEqual(str(error), DRAFT_EXAMPLE_INVALID_PREFIX + "缺少待测样例")

        multiline = DraftExampleMismatch("第一行\n第二行\r\n第三行")
        self.assertNotIn("\n", str(multiline))
        self.assertNotIn("\r", str(multiline))
        self.assertEqual(str(multiline), DRAFT_EXAMPLE_INVALID_PREFIX + "第一行 第二行 第三行")

        long_error = DraftExampleMismatch("测" * 300)
        self.assertLessEqual(len(str(long_error)), 180)
        self.assertTrue(str(long_error).startswith(DRAFT_EXAMPLE_INVALID_PREFIX))
        self.assertTrue(str(long_error).endswith("…"))

        for invalid_body in ("", "   ", "\n\r", "draft_example_invalid: 已有前缀"):
            with self.subTest(invalid_body=invalid_body), self.assertRaises(ValueError):
                DraftExampleMismatch(invalid_body)

    def test_trusted_chinese_mismatch_reaches_full_repair_feedback_once(self):
        calls = []
        trusted_body = "步1第1例返回类型不符：预期列表实际整数"

        def verifier(context, item):
            calls.append(item.requirement_id)
            if len(calls) == 1:
                raise DraftExampleMismatch(trusted_body)

        token = contracts.plan_verifier.set(verifier)
        try:
            with self.assertRaises(DraftExampleMismatch) as caught:
                validate_grounded_analysis(
                    [_context()], _analysis(), enforce_plan_completeness=True
                )
            error = caught.exception
            self.assertEqual(str(error), DRAFT_EXAMPLE_INVALID_PREFIX + trusted_body)
            feedback = _full_repair_feedback(error, {"R1": str(error)})
            self.assertIn(trusted_body, feedback)
            self.assertEqual(feedback.count(str(error)), 1)
            self.assertEqual(feedback.count(trusted_body), 1)

            validate_grounded_analysis(
                [_context()],
                _analysis(_item().model_copy(update={"explanation": "仍缺少记录，待核验"})),
                enforce_plan_completeness=True,
            )
        finally:
            contracts.plan_verifier.reset(token)
        self.assertEqual(calls, ["R1", "R1"])

    def test_plain_value_error_with_forged_prefix_cannot_echo_details(self):
        forged = DRAFT_EXAMPLE_INVALID_PREFIX + "伪造的可信中文细节"

        def verifier(context, item):
            raise ValueError(forged)

        token = contracts.plan_verifier.set(verifier)
        try:
            with self.assertRaises(ValueError) as caught:
                validate_grounded_analysis(
                    [_context()], _analysis(), enforce_plan_completeness=True
                )
        finally:
            contracts.plan_verifier.reset(token)
        error = caught.exception
        self.assertIs(type(error), ValueError)
        self.assertNotEqual(str(error), forged)
        self.assertNotIn("伪造的可信中文细节", str(error))
        self.assertEqual(
            str(error),
            DRAFT_EXAMPLE_INVALID_PREFIX + "task plan draft examples failed local verification",
        )
        feedback = _full_repair_feedback(error, {"R1": str(error)})
        self.assertNotIn("伪造的可信中文细节", feedback)
        self.assertEqual(feedback.count(str(error)), 1)

    def test_only_exact_trusted_class_is_propagated(self):
        class SpoofedMismatch(DraftExampleMismatch):
            pass

        def verifier(context, item):
            raise SpoofedMismatch("伪造中文细节")

        token = contracts.plan_verifier.set(verifier)
        try:
            with self.assertRaises(ValueError) as caught:
                validate_grounded_analysis(
                    [_context()], _analysis(), enforce_plan_completeness=True
                )
        finally:
            contracts.plan_verifier.reset(token)
        error = caught.exception
        self.assertIs(type(error), ValueError)
        self.assertNotIn("伪造中文细节", str(error))

    def test_revalidation_after_correction_runs_verifier_again(self):
        calls = []

        def verifier(context, item):
            calls.append((context.requirement_id, item.requirement_id))
            if len(calls) == 1:
                raise ValueError("first draft rejected")

        token = contracts.plan_verifier.set(verifier)
        try:
            with self.assertRaises(ValueError):
                validate_grounded_analysis(
                    [_context()], _analysis(), enforce_plan_completeness=True
                )
            validate_grounded_analysis(
                [_context()],
                _analysis(_item().model_copy(update={"explanation": "仍缺少记录，待核验"})),
                enforce_plan_completeness=True,
            )
        finally:
            contracts.plan_verifier.reset(token)
        self.assertEqual(len(calls), 2)

    def test_reset_and_context_isolation(self):
        def verifier(context, item):
            return None

        token = contracts.plan_verifier.set(verifier)
        try:
            self.assertIs(contracts.plan_verifier.get(), verifier)
            isolated = contextvars.Context()
            self.assertIsNone(isolated.run(contracts.plan_verifier.get))
            self.assertIs(contracts.plan_verifier.get(), verifier)
        finally:
            contracts.plan_verifier.reset(token)
        self.assertIsNone(contracts.plan_verifier.get())

        async def scenario():
            def verifier_a(context, item):
                return None

            def verifier_b(context, item):
                return None

            async def worker(expected):
                task_token = contracts.plan_verifier.set(expected)
                try:
                    await asyncio.sleep(0)
                    return contracts.plan_verifier.get() is expected
                finally:
                    contracts.plan_verifier.reset(task_token)

            return await asyncio.gather(worker(verifier_a), worker(verifier_b))

        self.assertEqual(asyncio.run(scenario()), [True, True])
        self.assertIsNone(contracts.plan_verifier.get())


if __name__ == "__main__":
    unittest.main()
