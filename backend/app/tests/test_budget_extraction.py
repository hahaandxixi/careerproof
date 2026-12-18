"""P2-02 guard rails: budget usage helpers keep their original patch points."""

from __future__ import annotations

from datetime import date
from types import SimpleNamespace
from uuid import uuid4

import pytest

from app.models.analysis import AiUsageLog, AnalysisTask
from app.models.enums import TaskStatus
from app.services import (
    analysis,
    application_verification,
    career_planning,
    interview_practice,
    job_drafting,
    product_assistant,
    visual_evidence,
)
from app.services.budget import usage

EXTRACTED_NAMES = (
    "_daily_ai_budget",
    "_log_interrupted_booking",
    "record_interrupted_usage",
    "_shared_budget_display",
)

CALLER_BINDINGS = (
    (application_verification, "_shared_budget_display"),
    (career_planning, "_daily_ai_budget"),
    (career_planning, "record_interrupted_usage"),
    (interview_practice, "_daily_ai_budget"),
    (job_drafting, "_daily_ai_budget"),
    (job_drafting, "record_interrupted_usage"),
    (product_assistant, "_daily_ai_budget"),
    (product_assistant, "record_interrupted_usage"),
    (visual_evidence, "_daily_ai_budget"),
    (visual_evidence, "_log_interrupted_booking"),
    (visual_evidence, "record_interrupted_usage"),
)


class _FakeSession:
    def __init__(self) -> None:
        self.added = []
        self.commits = 0

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return False

    def add(self, obj) -> None:
        if getattr(obj, "id", None) is None:
            obj.id = uuid4()
        self.added.append(obj)

    async def flush(self) -> None:
        pass

    async def commit(self) -> None:
        self.commits += 1


@pytest.mark.parametrize("name", EXTRACTED_NAMES)
def test_extracted_helpers_live_in_budget_usage(name):
    assert getattr(usage, name).__module__ == "app.services.budget.usage"


@pytest.mark.parametrize("name", EXTRACTED_NAMES)
def test_analysis_reexports_same_helper_objects(name):
    assert getattr(analysis, name) is getattr(usage, name)


@pytest.mark.parametrize(("module", "name"), CALLER_BINDINGS)
def test_callers_import_same_helper_objects(module, name):
    assert getattr(module, name) is getattr(usage, name)


async def test_shared_budget_display_projects_capacity_fields_unchanged(monkeypatch):
    class FakeBudget:
        def today(self):
            return date(2026, 12, 19)

        async def capacity(self, session, user_id, *, day):
            assert day == date(2026, 12, 19)
            return SimpleNamespace(
                task_ids=frozenset({uuid4()}),
                inputs=11,
                outputs=7,
                known_inputs=10,
                known_outputs=6,
                held_inputs=1,
                held_outputs=1,
                adjusted_inputs=2,
                adjusted_outputs=3,
                unknown_count=4,
            )

    monkeypatch.setattr(usage, "SharedBudgetService", FakeBudget)
    assert await usage._shared_budget_display(object(), uuid4()) == {
        "reportCount": 1,
        "inputTokens": 11,
        "outputTokens": 7,
        "admissionMode": "shared_daily_v1",
        "tokenBasis": "capacity_actual_plus_unknown_bounds",
        "knownInputTokens": 10,
        "knownOutputTokens": 6,
        "heldInputBound": 1,
        "heldOutputBound": 1,
        "adjustedInputCapacity": 2,
        "adjustedOutputCapacity": 3,
        "unknownReservationCount": 4,
    }


async def test_record_interrupted_usage_skips_empty_usage_without_a_session():
    opened = []

    async def factory():
        opened.append(1)
        raise AssertionError("empty usage must not open a session")

    for value in (
        None,
        SimpleNamespace(input_tokens=0, output_tokens=0, cache_hit_tokens=0),
    ):
        await usage.record_interrupted_usage(
            created_by=uuid4(),
            task_type="job_draft",
            provider_name="deepseek",
            model="deepseek-flash",
            usage=value,
            session_factory=factory,
        )
    assert opened == []


async def test_record_interrupted_usage_books_via_supplied_factory():
    sessions = []

    def factory():
        session = _FakeSession()
        sessions.append(session)
        return session

    token_usage = SimpleNamespace(
        input_tokens=12,
        output_tokens=4,
        cache_hit_tokens=2,
        latency_ms=9,
        model_dump=lambda: {
            "input_tokens": 12,
            "output_tokens": 4,
            "cache_hit_tokens": 2,
            "latency_ms": 9,
        },
    )
    owner = uuid4()
    await usage.record_interrupted_usage(
        created_by=owner,
        task_type="job_draft",
        provider_name="deepseek",
        model=None,
        usage=token_usage,
        snapshot={"descriptionHash": "digest-only"},
        current_step="取消",
        session_factory=factory,
    )
    assert len(sessions) == 1 and sessions[0].commits == 1
    task = next(obj for obj in sessions[0].added if isinstance(obj, AnalysisTask))
    row = next(obj for obj in sessions[0].added if isinstance(obj, AiUsageLog))
    assert task.created_by == owner
    assert task.task_type == "job_draft"
    assert task.status == TaskStatus.FAILED
    assert task.current_step == "取消"
    assert task.input_snapshot == {
        "descriptionHash": "digest-only",
        "interrupted": "request_cancelled",
        "usage": token_usage.model_dump(),
    }
    assert row.analysis_task_id == task.id
    assert row.model == "unknown"
    assert (row.input_tokens, row.output_tokens, row.cache_hit_tokens, row.latency_ms) == (
        12,
        4,
        2,
        9,
    )
    assert row.unit_price_snapshot == {"provider": "deepseek", "priceVerified": False}
