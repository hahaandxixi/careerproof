"""Tests for hardened plan guards over V1-8 drafts and unseen independent holdout suite."""

from __future__ import annotations

import sys
from pathlib import Path

BACKEND_ROOT = Path(__file__).resolve().parents[2]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

from evals.run_plan_guard_holdout import evaluate  # noqa: E402


def test_v1_and_unseen_holdout_plan_guards():
    report = evaluate()
    v1 = report["v1Baseline"]
    holdout = report["unseenHoldout"]
    assert v1["goodAccepted"] == 3 and v1["goodTotal"] == 3
    assert v1["badRejected"] == 5 and v1["badTotal"] == 5
    assert v1["matched"] == 8
    assert holdout["totalPairs"] >= 5
    assert holdout["badRejectedCount"] == holdout["totalPairs"]
    assert holdout["goodAcceptedCount"] == holdout["totalPairs"]
    assert holdout["allPassed"] is True
