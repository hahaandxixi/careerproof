"""Invite-without-confirmation scoring gate and two-round history on SQLite fixtures."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

from app.tests.test_applications_api import close, setup
from app.tests.test_interview_requests import (
    API,
    ENTERPRISE_ONLY,
    _act,
    _act_ok,
    _create,
    _create_ok,
    _focus,
    _open,
    _requests,
    _set_slot_start,
    _slot,
    _stats,
    _user_id,
)
from app.tests.test_recruitment_v3 import _hr_member
from app.tests.test_team_consent import (
    TEAM_CONSENT,
    _claim,
    _recruitment_items,
    _team_submit,
    _use_scope,
)


async def test_invited_without_confirm_start_gate_and_two_round_preservation(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False
    )
    hr = None
    try:
        _use_scope(reviewer, job, "reviewer")
        hr = await _hr_member(jobs_db[0], factory, job, "simple-rounds-hr@example.com")
        _use_scope(hr, job, "hr")
        hr_id = await _user_id(hr)
        requirement_id, _ = await _focus(student, rid)
        app = await _team_submit(student, rid)
        aid = app["id"]
        assert app["consentVersion"] == TEAM_CONSENT
        await _claim(reviewer, aid)
        opened = await _open(reviewer, aid)
        created = await _create_ok(
            reviewer, aid, opened["workflowVersion"], focusEvidenceIds=[requirement_id]
        )
        request_id, version = created["id"], created["version"]
        assert created["roundNumber"] == 1
        assert created["status"] == "claimed" and created["assigneeHrId"] == str(hr_id)

        # No score is possible before HR sends the official invite.
        no_invite = await _act(
            reviewer, request_id, version, "score", scores=[80, 80, 80, 80], submit=False
        )
        assert no_invite.status_code == 409 and "邀请" in no_invite.json()["message"]

        invited = await _act_ok(
            hr, request_id, version, "invite",
            startsAt=_slot(3).isoformat(), location="  线上   会议室 A ",
            candidateMessage="无需回复确认，请准时参加",
        )
        assert invited["status"] == "invited"
        assert invited["invitedAt"] is not None and invited["confirmedAt"] is None
        assert invited["location"] == "线上 会议室 A"
        version = invited["version"]

        # Staff can never confirm on the candidate's behalf, and the student
        # never confirms: the request simply stays invited.
        for client in (reviewer, hr, outsider):
            assert (await _act(client, request_id, version, "confirm")).status_code in (403, 404)
        row = (await _requests(hr))[0]
        assert row["status"] == "invited" and row["confirmedAt"] is None
        public = (await _requests(student))[0]
        assert public["status"] == "invited" and public["confirmedAt"] is None
        assert "scores" not in public and ENTERPRISE_ONLY.isdisjoint(public)

        # The reviewer scores only once the server-side clock passes the slot
        # start, regardless of confirmation state.
        early = await _act(
            reviewer, request_id, version, "score", scores=[80, 80, 80, 80], submit=False
        )
        assert early.status_code == 409 and "开始" in early.json()["message"]
        assert (
            await _act(hr, request_id, version, "score", scores=[80, 80, 80, 80], submit=False)
        ).status_code == 404
        assert (
            await _act(student, request_id, version, "score",
                        scores=[80, 80, 80, 80], submit=False)
        ).status_code in (403, 404)

        await _set_slot_start(factory, aid, datetime.now(UTC) - timedelta(minutes=5))
        draft = await _act_ok(
            reviewer, request_id, version, "score", scores=[70, None, 85, 60], submit=False
        )
        assert draft["status"] == "invited" and draft["confirmedAt"] is None
        assert draft["scores"] == [70, None, 85, 60]

        # A draft is internal only: the team HR sees no scores and it completes nothing.
        assert (await _requests(hr))[0]["scores"] is None
        assert (await _recruitment_items(hr))[0]["rounds"][0]["scores"] is None
        assert (await _stats(hr))["confirmed"] == 0
        premature = await _create(
            reviewer, aid, draft["version"], roundNumber=2, focusEvidenceIds=[requirement_id]
        )
        assert premature.status_code == 409

        incomplete = await _act(
            reviewer, request_id, draft["version"], "score",
            scores=[70, None, 85, 60], submit=True,
        )
        assert incomplete.status_code == 422

        final1 = [88, 76, 72, 90]
        submitted = await _act_ok(
            reviewer, request_id, draft["version"], "score", scores=final1, submit=True
        )
        assert submitted["status"] == "completed" and submitted["scores"] == final1
        assert submitted["confirmedAt"] is None
        version = submitted["version"]
        assert (
            await _act(reviewer, request_id, version, "score", scores=final1, submit=True)
        ).status_code == 409
        assert (await _stats(hr))["confirmed"] == 1

        # Round 2 only opens after round 1 completed; the same HR invites again.
        second = await _create_ok(
            reviewer, aid, version, roundNumber=2, focusEvidenceIds=[requirement_id]
        )
        assert second["roundNumber"] == 2 and second["status"] == "claimed"
        assert second["assigneeHrId"] == str(hr_id)
        invited2 = await _act_ok(
            hr, second["id"], second["version"], "invite",
            startsAt=_slot(5).isoformat(), location="线上 会议室 B",
        )
        assert invited2["status"] == "invited" and invited2["confirmedAt"] is None

        # Round 2 keeps the same start-time gate and the same HR-scoring denial.
        early2 = await _act(
            reviewer, second["id"], invited2["version"], "score",
            scores=[90, 90, 90, 90], submit=False,
        )
        assert early2.status_code == 409 and "开始" in early2.json()["message"]
        assert (
            await _act(hr, second["id"], invited2["version"], "score",
                        scores=[90, 90, 90, 90], submit=False)
        ).status_code == 404
        await _set_slot_start(factory, aid, datetime.now(UTC) - timedelta(minutes=1), number=2)
        draft2 = await _act_ok(
            reviewer, second["id"], invited2["version"], "score",
            scores=[90, None, None, 80], submit=False,
        )
        assert draft2["status"] == "invited" and draft2["scores"] == [90, None, None, 80]
        final2 = [90, 85, 78, 80]
        submitted2 = await _act_ok(
            reviewer, second["id"], draft2["version"], "score", scores=final2, submit=True
        )
        assert submitted2["status"] == "completed" and submitted2["scores"] == final2
        assert submitted2["confirmedAt"] is None

        # Both rounds stay separate: round 1 keeps its scores, round 2 never overwrites it.
        hr_rows = {row["roundNumber"]: row for row in await _requests(hr)}
        assert set(hr_rows) == {1, 2}
        assert hr_rows[1]["status"] == "completed" and hr_rows[1]["scores"] == final1
        assert hr_rows[2]["status"] == "completed" and hr_rows[2]["scores"] == final2
        assert all(row["confirmedAt"] is None for row in hr_rows.values())
        rounds = (await _recruitment_items(hr))[0]["rounds"]
        assert [(r["roundNumber"], r["status"]) for r in rounds] == [
            (1, "submitted"), (2, "submitted"),
        ]
        assert [r["scores"] for r in rounds] == [final1, final2]

        # The candidate sees two finished appointments and never any score.
        public_rows = await _requests(student)
        assert {row["roundNumber"] for row in public_rows} == {1, 2}
        assert all(row["status"] == "completed" for row in public_rows)
        assert all(row["confirmedAt"] is None for row in public_rows)
        assert all("scores" not in row for row in public_rows)
        student_app = (await student.get(f"{API}/applications/{aid}")).json()["data"]
        assert [row["roundNumber"] for row in student_app["appointments"]] == [1, 2]
        assert all(row["startsAt"] for row in student_app["appointments"])
        assert all("scores" not in row for row in student_app["appointments"])
        assert (await _stats(hr))["confirmed"] == 2
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)
