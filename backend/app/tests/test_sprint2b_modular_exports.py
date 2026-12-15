"""Sprint 2B guard rails: pure-logic split behind unchanged import paths.

Every symbol that moved out of ``interview_practice``, ``ai_budget`` and
``analysis`` must still be reachable from its original module and be the very
same object, so nobody has to change an import, and every existing
``monkeypatch.setattr(<module>, ...)`` keeps patching the object the code calls.

The OpenAPI export script is covered too: it must build the schema offline and
serialize it deterministically so CI can diff it for contract drift.
"""

from __future__ import annotations

import json

import pytest

from app.services import ai_budget, analysis, interview_practice
from app.services.budget import policy
from app.services.interview import contracts
from app.services.matching import ledger, snapshot

INTERVIEW_CONTRACT_NAMES = (
    "ASKS",
    "CODE_CLAIM",
    "CONSENT_SCOPE",
    "FEEDBACK_PROMPT",
    "FILE_HINT",
    "LINE_CLAIM",
    "MAX_ANSWER_CHARS",
    "MAX_TURNS",
    "PROMPT_VERSION",
    "QUESTION_PROMPT",
    "PracticeOutputError",
    "_Evidence",
    "_answer_quote",
    "_clean_ids",
    "_clean_items",
    "_failure_reason",
    "_issue_records",
    "_pick",
    "_public_knowledge",
    "_reject_unsupported_code_claims",
    "_snapshot_knowledge",
    "build_summary",
    "parse_evidence",
    "validate_feedback",
    "validate_question",
)

BUDGET_POLICY_NAMES = (
    "BudgetAdmissionError",
    "BudgetPolicy",
    "Capacity",
    "approve_output",
    "inventory_hash",
    "reservation_cost",
)

MATCHING_SNAPSHOT_NAMES = (
    "_authorize_matching_snapshot",
    "_configured_ai_identity",
    "_materials_still_frozen",
    "analysis_cache_key",
)

MATCHING_LEDGER_NAMES = (
    "USAGE_LEDGER_TIMEOUT_SECONDS",
    "_DurableMatchingLedger",
    "_log_ledger_outcome",
    "_matching_observer_factory",
    "_settle_durable_receipts",
)


@pytest.mark.parametrize("name", INTERVIEW_CONTRACT_NAMES)
def test_interview_practice_reexports_contracts_unchanged(name):
    assert getattr(interview_practice, name) is getattr(contracts, name)


@pytest.mark.parametrize("name", BUDGET_POLICY_NAMES)
def test_ai_budget_reexports_policy_unchanged(name):
    assert getattr(ai_budget, name) is getattr(policy, name)


@pytest.mark.parametrize("name", MATCHING_SNAPSHOT_NAMES)
def test_analysis_reexports_matching_snapshot_unchanged(name):
    assert getattr(analysis, name) is getattr(snapshot, name)


@pytest.mark.parametrize("name", MATCHING_LEDGER_NAMES)
def test_analysis_reexports_matching_ledger_unchanged(name):
    assert getattr(analysis, name) is getattr(ledger, name)


def test_extracted_logic_lives_in_the_new_modules():
    # Orchestration, locking and transaction boundaries stay where they were.
    assert interview_practice.InterviewPracticeService.__module__ == (
        "app.services.interview_practice"
    )
    assert ai_budget.SharedBudgetService.__module__ == "app.services.ai_budget"
    assert analysis.AnalysisService.__module__ == "app.services.analysis"
    # Pure contracts, policy arithmetic and the snapshot/ledger bridge moved.
    assert contracts.build_summary.__module__ == "app.services.interview.contracts"
    assert contracts.validate_feedback.__module__ == "app.services.interview.contracts"
    assert policy.BudgetPolicy.__module__ == "app.services.budget.policy"
    assert policy.approve_output.__module__ == "app.services.budget.policy"
    assert snapshot._authorize_matching_snapshot.__module__ == (
        "app.services.matching.snapshot"
    )
    assert ledger._settle_durable_receipts.__module__ == "app.services.matching.ledger"
    # The cache key is a thin, patchable entry point on the original module.
    assert analysis._analysis_cache_key.__module__ == "app.services.analysis"


def test_analysis_cache_key_still_honours_patchable_version_globals(monkeypatch):
    frozen = {"job": {}, "materials": [], "externalAiConsent": False}
    baseline = analysis._analysis_cache_key(frozen)
    monkeypatch.setattr(analysis, "FORMULA_VERSION", "evidence-v3")
    formula_changed = analysis._analysis_cache_key(frozen)
    monkeypatch.setattr(analysis, "FORMULA_VERSION", "evidence-v4")
    assert formula_changed != baseline
    assert analysis._analysis_cache_key(frozen) != formula_changed

    monkeypatch.setattr(analysis, "EVIDENCE_LEVEL_VERSION", "practice-evidence-v9-probe")
    assert analysis._analysis_cache_key(frozen) != formula_changed


def test_analysis_cache_key_separates_history_pins():
    frozen = {"job": {}, "materials": [], "externalAiConsent": False}
    plain = analysis._analysis_cache_key(frozen)
    opted = analysis._analysis_cache_key({**frozen, "usePreviousReport": True})
    pinned = analysis._analysis_cache_key(
        {**frozen, "usePreviousReport": True, "previousReportId": "synthetic-first"}
    )
    assert len({plain, opted, pinned}) == 3


def test_policy_arithmetic_is_pure_and_bounded():
    policy_view = policy.BudgetPolicy(2, 100, 50, 40, 20)
    assert policy_view.daily_reports == 2
    daily = policy.Capacity(inputs=0, outputs=0, task_ids=frozenset())
    report = policy.Capacity(inputs=0, outputs=0, task_ids=frozenset())
    assert policy.approve_output(policy_view, daily, report, object(), 10, 25) == 20
    with pytest.raises(policy.BudgetAdmissionError):
        policy.approve_output(policy_view, daily, report, object(), 10, 0)


def test_openapi_export_is_offline_and_deterministic(capsys, tmp_path):
    from scripts.export_openapi import build_schema, main, render_schema

    schema = build_schema()
    assert schema["openapi"].startswith("3.")
    assert schema["paths"]

    text = render_schema(schema)
    # Canonical form: re-rendering the parsed document reproduces the bytes, so
    # a committed file only changes when the contract really changes.
    assert render_schema(json.loads(text)) == text
    assert list(json.loads(text)) == sorted(json.loads(text))

    target = tmp_path / "openapi.json"
    assert main(["--output", str(target)]) == 0
    written = target.read_text(encoding="utf-8")
    assert written == text
    assert written.endswith("\n")
    assert json.loads(written)["paths"] == schema["paths"]

    capsys.readouterr()
    assert main([]) == 0
    assert capsys.readouterr().out == text
