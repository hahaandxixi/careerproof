"""Invite-without-confirmation scoring gate and two-round history on SQLite fixtures."""

from __future__ import annotations

import csv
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

        for client, data in ((reviewer, {"scores": [80]}), (hr, {"levels": ["正常"] * 4})):
            early = await _act(client, request_id, version, "score", **data, submit=False)
            assert early.status_code == 409 and "开始" in early.json()["message"]
        assert (
            await _act(student, request_id, version, "score", scores=[80], submit=False)
        ).status_code in (403, 404)

        await _set_slot_start(factory, aid, datetime.now(UTC) - timedelta(minutes=5))
        cards = invited["ratings"]
        assert [axis["base"] for axis in cards["hr"]["axes"]] == [None] * 4
        for role in ("technical", "hr"):
            assert cards[role]["scores"] is None
        for client, marks in ((reviewer, [None]), (hr, [None] * 4), (hr, [0, 60, None, 100])):
            blank = await _act(client, request_id, version, "score", scores=marks, submit=True)
            assert blank.status_code == 422
        assert cards["technical"]["axes"] == opened["technicalAxes"]
        assert [axis["base"] for axis in opened["technicalAxes"]] == [None]
        assert (
            await _act(reviewer, request_id, version, "score", scores=[60] * 4, submit=True)
        ).status_code == 409
        for client, fields in (
            (hr, {"scores": [60] * 4}),
            (hr, {"levels": ["良好", None, "正常", "优秀"]}),
            (hr, {"levels": ["正常"] * 3}),
            (hr, {"levels": ["一般"] * 4}),
            (hr, {"levels": [60] * 4}),
            (hr, {"levels": ["正常"] * 4, "scores": [60] * 4}),
            (reviewer, {"levels": ["优秀"] * 4}),
        ):
            rejected = await _act(client, request_id, version, "score", **fields, submit=True)
            assert rejected.status_code == 422
        for fields in ({"role": "hr"}, {"axes": []}, {"scores": [101]}, {"scores": [True]}):
            payload = {"scores": [80], **fields}
            assert (
                await _act(reviewer, request_id, version, "score", **payload)
            ).status_code == 422
        draft = await _act_ok(
            reviewer, request_id, version, "score",
            scores=[None], ratingNote="技术草稿", submit=False,
        )
        assert draft["status"] == "invited" and draft["confirmedAt"] is None
        assert draft["ratings"]["technical"]["scores"] == [None]
        assert (await _requests(hr))[0]["ratings"]["technical"]["note"] == ""
        assert (await _recruitment_items(hr))[0]["rounds"][0]["scores"] is None
        assert (await _stats(hr))["confirmed"] == 0
        incomplete = await _act(
            reviewer, request_id, draft["version"], "score", scores=[None], submit=True,
        )
        assert incomplete.status_code == 422
        final1 = [88]
        submitted = await _act_ok(
            reviewer, request_id, draft["version"], "score", scores=final1, submit=True
        )
        assert submitted["status"] == "invited" and submitted["confirmedAt"] is None
        version = submitted["version"]
        assert (
            await _act(reviewer, request_id, version, "score", scores=final1, submit=True)
        ).status_code == 409
        assert (
            await _act(hr, request_id, draft["version"], "score", levels=["正常"] * 4, submit=True)
        ).status_code == 409
        assert (await _act(hr, request_id, version, "cancel")).status_code == 409
        assert (await _act(student, request_id, version, "reschedule")).status_code == 409
        premature = await _create(
            reviewer, aid, version, roundNumber=2, focusEvidenceIds=[requirement_id]
        )
        assert premature.status_code == 409
        result_url = f"{API}/applications/{aid}/result"
        early_result = await hr.post(result_url, json={
            "version": version, "kind": "passed", "confirmed": True,
        })
        assert early_result.status_code == 409
        soft1 = ["良好", "较差", "优秀", "正常"]
        done = await _act_ok(
            hr, request_id, version, "score", levels=soft1, ratingNote="一面 HR", submit=True
        )
        assert done["status"] == "completed"
        assert done["ratings"]["technical"]["scores"] == final1
        assert done["ratings"]["hr"]["levels"] == soft1
        assert done["ratings"]["hr"]["scores"] is None
        assert (await _stats(hr))["confirmed"] == 1

        # In round two HR goes first. Drafts remain private and the first round is immutable.
        second = await _create_ok(
            reviewer, aid, done["version"], roundNumber=2, focusEvidenceIds=[requirement_id]
        )
        assert second["roundNumber"] == 2 and second["status"] == "claimed"
        assert second["assigneeHrId"] == str(hr_id)
        invited2 = await _act_ok(
            hr, second["id"], second["version"], "invite",
            startsAt=_slot(5).isoformat(), location="线上 会议室 B",
        )
        assert invited2["status"] == "invited" and invited2["confirmedAt"] is None
        assert (
            await _act(hr, second["id"], invited2["version"], "score",
                       levels=["优秀"] * 4, submit=False)
        ).status_code == 409
        await _set_slot_start(factory, aid, datetime.now(UTC) - timedelta(minutes=1), number=2)
        draft2 = await _act_ok(
            hr, second["id"], invited2["version"], "score",
            levels=["优秀", None, None, "良好"], submit=False, ratingNote="HR 草稿",
        )
        assert draft2["ratings"]["hr"]["levels"] == ["优秀", None, None, "良好"]
        reloaded = next(r for r in await _requests(hr) if r["roundNumber"] == 2)
        assert reloaded["ratings"]["hr"] == draft2["ratings"]["hr"]
        visible = next(r for r in await _requests(reviewer) if r["roundNumber"] == 2)
        assert visible["ratings"]["hr"]["scores"] is None
        assert "levels" not in visible["ratings"]["hr"]
        assert visible["ratings"]["hr"]["note"] == ""
        assert [a["base"] for a in draft2["ratings"]["hr"]["axes"]] == [None] * 4
        soft2, final2 = ["正常"] * 4, [90]
        one = await _act_ok(hr, second["id"], draft2["version"], "score",
                            levels=soft2, submit=True)
        assert one["status"] == "invited"
        submitted2 = await _act_ok(
            reviewer, second["id"], one["version"], "score", scores=final2, submit=True
        )
        assert submitted2["status"] == "completed" and submitted2["confirmedAt"] is None
        hr_rows = {row["roundNumber"]: row for row in await _requests(hr)}
        assert set(hr_rows) == {1, 2}
        assert all(row["status"] == "completed" and not row["confirmedAt"]
                   for row in hr_rows.values())
        rounds = (await _recruitment_items(hr))[0]["rounds"]
        assert [(r["roundNumber"], r["status"]) for r in rounds] == [
            (1, "submitted"), (2, "submitted"),
        ]
        for r, tech, soft in zip(rounds, [final1, final2], [soft1, soft2], strict=True):
            assert r["ratings"]["technical"]["scores"] == tech
            assert r["ratings"]["hr"]["levels"] == soft
            assert r["ratings"]["hr"]["scores"] is None
            assert hr_rows[r["roundNumber"]]["ratings"] == r["ratings"]
            assert "actorId" not in r["ratings"]["hr"]

        # The candidate sees two finished appointments and never any score.
        public_rows = await _requests(student)
        assert {row["roundNumber"] for row in public_rows} == {1, 2}
        assert all(row["status"] == "completed" for row in public_rows)
        assert all(row["confirmedAt"] is None for row in public_rows)
        assert all("scores" not in row and "ratings" not in row for row in public_rows)
        student_app = (await student.get(f"{API}/applications/{aid}")).json()["data"]
        assert [row["roundNumber"] for row in student_app["appointments"]] == [1, 2]
        assert all(row["startsAt"] for row in student_app["appointments"])
        assert all("scores" not in row for row in student_app["appointments"])
        assert (await _stats(hr))["confirmed"] == 2

        result = await hr.post(result_url, json={
            "version": submitted2["version"], "kind": "passed", "confirmed": True,
        })
        assert result.status_code == 200, result.text
        archived = await hr.post(
            f"{API}/applications/{aid}/archive", json={"version": result.json()["data"]["version"]}
        )
        assert archived.status_code == 200, archived.text
        args = {"version": archived.json()["data"]["version"]}
        download = f"{API}/applications/{aid}/archive/export"
        assert (await reviewer.post(download, json=args)).status_code in (403, 404)
        exported = await hr.post(download, json=args)
        assert exported.status_code == 200, exported.text
        rows = list(csv.reader(exported.content.decode("utf-8-sig").splitlines()))
        assert rows[0][3:8] == ["评分方", "评分项", "材料参考分", "面试分", "HR 评价"]
        assert len(rows) == 11
        for number, tech, soft in [(1, final1, soft1), (2, final2, soft2)]:
            group = [row for row in rows[1:] if row[2] == str(number)]
            assert [int(row[6]) for row in group if row[3] == "用人部门"] == tech
            assert [row[7] for row in group if row[3] == "HR"] == soft
            assert all(row[5:7] == ["", ""] for row in group if row[3] == "HR")
            assert all(row[7] == "" for row in group if row[3] == "用人部门")
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)
