"""Check real row-lock contention on independent scorecards in a disposable schema."""

import os
from datetime import UTC, datetime, timedelta

import pytest

from app.tests.test_applications_api import close, setup
from app.tests.test_interview_requests import (
    _act,
    _act_ok,
    _create_ok,
    _open,
    _set_slot_start,
    _slot,
)
from app.tests.test_real_matching import matching_db  # noqa: F401
from app.tests.test_recruitment_postgres import _race
from app.tests.test_recruitment_v3 import _hr_member
from app.tests.test_team_consent import _claim, _team_submit, _use_scope


@pytest.mark.skipif(
    not os.environ.get("CAREERPROOF_TEST_DATABASE_URL", "").startswith("postgresql+asyncpg://"),
    reason="Requires a disposable PostgreSQL test database",
)
async def test_simultaneous_scorecards_never_overwrite_each_other(
    matching_db, tmp_path, monkeypatch,  # noqa: F811
):
    reviewer, student, outsider, job, rid, _, _, factory = await setup(
        matching_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    hr = None
    try:
        _use_scope(reviewer, job, "reviewer")
        hr = await _hr_member(matching_db[0], factory, job, "cards-hr@example.com")
        _use_scope(hr, job, "hr")
        aid = (await _team_submit(student, rid))["id"]
        await _claim(reviewer, aid)
        opened = await _open(reviewer, aid)
        created = await _create_ok(reviewer, aid, opened["workflowVersion"])
        request = created["id"]
        invited = await _act_ok(
            hr, request, created["version"], "invite",
            startsAt=_slot(3).isoformat(), location="会议室 303",
        )
        await _set_slot_start(factory, aid, datetime.now(UTC) - timedelta(minutes=5))
        with monkeypatch.context() as scoped:
            finished, outdated = await _race(
                scoped, factory,
                lambda: _act(reviewer, request, invited["version"], "finish_interview"),
                lambda: _act(hr, request, invited["version"], "finish_interview"),
                table="enterprises",
            )
        assert finished.status_code == 200, finished.text
        assert outdated.status_code == 409, outdated.text
        row = finished.json()["data"]
        assert row["ratings"]["technical"]["interviewFinished"] is True
        assert row["ratings"]["hr"]["interviewFinished"] is False
        both = await _act_ok(hr, request, row["version"], "finish_interview")
        assert all(card["interviewFinished"] for card in both["ratings"].values())
        version = both["version"]
        winning, stale = await _race(
            monkeypatch, factory,
            lambda: _act(reviewer, request, version, "score", scores=[81], submit=True),
            lambda: _act(hr, request, version, "score", levels=["正常"] * 4, submit=True),
            table="enterprises",
        )
        assert winning.status_code == 200, winning.text
        assert stale.status_code == 409, stale.text
        first = winning.json()["data"]
        assert first["ratings"]["technical"]["scores"] == [81]
        assert first["ratings"]["technical"]["status"] == "submitted"
        assert first["ratings"]["hr"]["status"] == "pending"
        done = await _act_ok(
            hr, request, first["version"], "score", levels=["正常"] * 4, submit=True,
        )
        assert done["status"] == "completed"
        assert done["ratings"]["technical"]["scores"] == [81]
        assert done["ratings"]["hr"]["levels"] == ["正常"] * 4
        assert done["ratings"]["hr"]["scores"] is None
    finally:
        await close(reviewer, student, outsider, *([hr] if hr is not None else []))
