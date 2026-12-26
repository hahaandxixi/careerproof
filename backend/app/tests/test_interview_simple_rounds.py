"""Invite-without-confirmation scoring gate and two-round history on SQLite fixtures."""

from __future__ import annotations

import csv
from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest
from sqlalchemy import select

from app.models.scheduling import SchedulingRequest
from app.tests.submission_helpers import resume_payload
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
from app.tests.test_jobs_api import login_as_test_admin
from app.tests.test_recruitment_v3 import _hr_member
from app.tests.test_team_consent import (
    TEAM_CONSENT,
    _claim,
    _job_counts,
    _recruitment_items,
    _team_submit,
    _use_scope,
)


async def _check_stage(hr, aid, stage):
    query = f"{API}/recruitment?page=1&page_size=1&stage={stage}"
    response = await hr.get(query)
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert data["total"] == 1
    assert [(r["applicationId"], r["stage"]) for r in data["items"]] == [(aid, stage)]
    access = (await hr.get(query + "&scope=access")).json()["data"]
    assert access == {
        "versions": {aid: data["items"][0]["version"]}, "total": 1, "page": 1, "page_size": 1
    }
    other = "verify" if stage != "verify" else "arrange"
    assert (await hr.get(f"{API}/recruitment?page=1&stage={other}")).json()["data"]["total"] == 0


@pytest.mark.parametrize("direct", [False, True])
async def test_invited_without_confirm_start_gate_and_two_round_preservation(
    jobs_db, tmp_path, monkeypatch, direct
):
    reviewer, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    hr = None
    try:
        _use_scope(reviewer, job, "reviewer")
        hr = await _hr_member(jobs_db[0], factory, job, "simple-rounds-hr@example.com")
        _use_scope(hr, job, "hr")
        hr_id = await _user_id(hr)
        requirement_id, _ = await _focus(student, rid)
        if direct:
            payload = await resume_payload(student, rid, job, factory)
            receipt = await student.post(f"{API}/applications/resume", json=payload)
            assert receipt.status_code == 201, receipt.text
            app = receipt.json()["data"]
        else:
            app = await _team_submit(student, rid)
        aid = app["id"]
        assert app["consentVersion"] == TEAM_CONSENT
        assert await _recruitment_items(hr) == []
        assert (await hr.get(f"{API}/recruitment?stage=other")).status_code == 422
        assert (await reviewer.get(f"{API}/recruitment?stage=verify")).status_code == 403
        await _claim(reviewer, aid)
        opened = await _open(reviewer, aid)
        created = await _create_ok(
            reviewer,
            aid,
            opened["workflowVersion"],
            focusEvidenceIds=[] if direct else [requirement_id],
        )
        request_id, version = created["id"], created["version"]
        assert created["roundNumber"] == 1
        assert created["status"] == "claimed" and created["assigneeHrId"] == str(hr_id)
        await _check_stage(hr, aid, "arrange")

        # No score is possible before HR sends the official invite.
        no_invite = await _act(
            reviewer, request_id, version, "score", scores=[80, 80, 80, 80], submit=False
        )
        assert no_invite.status_code == 409 and "邀请" in no_invite.json()["message"]
        assert (await _act(reviewer, request_id, version, "finish_interview")).status_code == 409

        invited = await _act_ok(
            hr, request_id, version, "invite",
            startsAt=_slot(3).isoformat(), location="  线上   会议室 A ",
            candidateMessage="无需回复确认，请准时参加",
        )
        assert invited["status"] == "invited"
        assert invited["invitedAt"] is not None and invited["confirmedAt"] is None
        assert invited["location"] == "线上 会议室 A"
        await _check_stage(hr, aid, "interview")

        async def meeting_notice_url(client):
            notices = (await client.get(f"{API}/notifications")).json()["data"]["items"]
            notice = next(n for n in notices if n["type"].startswith("team_"))
            return f"{API}/notifications/{notice['id']}/target"

        async def href(client, url):
            reply = await client.get(url)
            assert reply.status_code == 200, reply.text
            return reply.json()["data"]["href"]

        tech_notice = await meeting_notice_url(reviewer)
        hr_notice = await meeting_notice_url(hr)
        tech_url = await href(reviewer, tech_notice)
        assert tech_url.endswith(f"applicationId={aid}#technical-handoff")
        assert (await href(hr, hr_notice)).endswith(f"applicationId={aid}#schedule")
        for view in ("priority", "action", "waiting"):
            result = await student.get(f"{API}/applications/mine?view={view}&pageSize=1")
            assert result.status_code == 200
            results = result.json()["data"]
            assert results["total"] == (0 if view == "waiting" else 1)
            if view != "waiting":
                assert results["items"][0]["id"] == aid
                assert "ratings" not in str(results)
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
            early_finish = await _act(client, request_id, version, "finish_interview")
            assert early_finish.status_code == 409 and "开始" in early_finish.json()["message"]
            early = await _act(client, request_id, version, "score", **data, submit=False)
            assert early.status_code == 409 and "开始" in early.json()["message"]
        assert (
            await _act(student, request_id, version, "score", scores=[80], submit=False)
        ).status_code in (403, 404)

        await _set_slot_start(factory, aid, datetime.now(UTC) - timedelta(minutes=5))
        await _check_stage(hr, aid, "rate")
        assert (await href(reviewer, tech_notice)).endswith(f"applicationId={aid}#technical-score")
        assert (await href(hr, hr_notice)).endswith(f"applicationId={aid}#score")
        cards = invited["ratings"]
        assert [axis["base"] for axis in cards["hr"]["axes"]] == [None] * 4
        for role in ("technical", "hr"):
            assert cards[role]["scores"] is None
            assert cards[role]["interviewFinished"] is False
        tech_finished = await _act_ok(reviewer, request_id, version, "finish_interview")
        assert tech_finished["ratings"]["technical"]["interviewFinished"] is True
        assert tech_finished["ratings"]["hr"]["interviewFinished"] is True
        version = tech_finished["version"]
        assert (await _act(hr, request_id, version, "finish_interview")).status_code == 409
        hr_row, = await _requests(hr)
        assert hr_row["status"] == "invited" and hr_row["confirmedAt"] is None
        assert all(r["interviewFinished"] for r in hr_row["ratings"].values())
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
        assert submitted["ratings"]["technical"]["scores"] == final1
        assert submitted["ratings"]["technical"]["status"] == "submitted"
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
            reviewer,
            aid,
            version,
            roundNumber=2,
            focusEvidenceIds=[] if direct else [requirement_id],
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
        await _check_stage(hr, aid, "feedback")
        assert (await href(hr, hr_notice)).endswith(f"applicationId={aid}#feedback")
        priority = await student.get(f"{API}/applications/mine?view=priority")
        assert priority.json()["data"]["total"] == 0
        assert done["ratings"]["technical"]["scores"] == final1
        assert done["ratings"]["hr"]["levels"] == soft1
        assert done["ratings"]["hr"]["scores"] is None
        assert (await _stats(hr))["confirmed"] == 1

        # In round two HR goes first. Drafts remain private and the first round is immutable.
        second = await _create_ok(
            reviewer,
            aid,
            done["version"],
            roundNumber=2,
            focusEvidenceIds=[] if direct else [requirement_id],
        )
        assert second["roundNumber"] == 2 and second["status"] == "claimed"
        await _check_stage(hr, aid, "arrange")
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
        assert not any(card["interviewFinished"] for card in invited2["ratings"].values())
        finished2 = await _act_ok(hr, second["id"], invited2["version"], "finish_interview")
        draft2 = await _act_ok(
            hr, second["id"], finished2["version"], "score",
            levels=["优秀", None, None, "良好"], submit=False, ratingNote="HR 草稿",
        )
        assert draft2["ratings"]["hr"]["levels"] == ["优秀", None, None, "良好"]
        reloaded = next(r for r in await _requests(hr) if r["roundNumber"] == 2)
        assert reloaded["ratings"]["hr"] == draft2["ratings"]["hr"]
        visible = next(r for r in await _requests(reviewer) if r["roundNumber"] == 2)
        assert visible["ratings"]["hr"]["status"] == "pending"
        assert visible["ratings"]["hr"]["interviewFinished"] is True
        assert visible["ratings"]["hr"]["scores"] is None
        assert "levels" not in visible["ratings"]["hr"]
        assert visible["ratings"]["hr"]["note"] == ""
        assert [a["base"] for a in draft2["ratings"]["hr"]["axes"]] == [None] * 4
        soft2, final2 = ["正常"] * 4, [90]
        one = await _act_ok(hr, second["id"], draft2["version"], "score",
                            levels=soft2, submit=True)
        assert one["status"] == "invited"
        assert one["ratings"]["hr"]["status"] == "submitted"
        assert one["ratings"]["hr"]["levels"] == soft2
        hidden = next(r for r in await _requests(reviewer) if r["roundNumber"] == 2)
        assert hidden["ratings"]["hr"] == visible["ratings"]["hr"]
        await _check_stage(hr, aid, "rate")
        assert hidden["ratings"]["technical"]["interviewFinished"] is True
        duplicate = await _act(reviewer, second["id"], one["version"], "finish_interview")
        assert duplicate.status_code == 409
        await _act_ok(hr, second["id"], one["version"], "remind_score")
        notice = await meeting_notice_url(reviewer)
        link = await href(reviewer, notice)
        assert link.endswith(f"applicationId={aid}&round=2#technical-score")
        submitted2 = await _act_ok(
            reviewer, second["id"], one["version"], "score", scores=final2, submit=True
        )
        assert submitted2["status"] == "completed" and submitted2["confirmedAt"] is None
        assert (await reviewer.get(notice)).status_code == 404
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
            assert all(card["interviewFinished"] for card in r["ratings"].values())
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

        decision = {"version": submitted2["version"], "kind": "passed", "confirmed": True}
        assert (await hr.post(result_url, json=decision)).status_code == 409
        handed = await reviewer.post(f"{API}/applications/{aid}/review-decision", json=decision)
        assert handed.status_code == 200, handed.text
        decision["version"] = handed.json()["data"]["workflowVersion"]
        assert (await hr.post(result_url, json={
            **decision, "kind": "declined",
        })).status_code == 409
        feedback = (await _recruitment_items(hr))[0]
        assert feedback["reviewDecision"] == "passed" and not feedback["finalResult"]
        assert "reviewDecision" not in (await student.get(f"{API}/applications/{aid}")).text
        for number in (2, 1):
            notices = (await student.get(f"{API}/notifications")).json()["data"]["total"]
            for kind in ("passed", "declined"):
                blocked = await hr.post(result_url, json={**decision, "kind": kind})
                assert blocked.status_code == 409 and "报告" in blocked.json()["message"]
            assert (await student.get(f"{API}/notifications")).json()["data"]["total"] == notices
            current = (await _recruitment_items(hr))[0]
            assert not current["finalResult"] and current["version"] == decision["version"]
            confirmed = await hr.post(f"{API}/applications/{aid}/rounds/{number}/report", json={
                "action": "confirm", "confirmed": True, "comment": f"第{number}轮核对完成",
                "version": decision["version"],
            })
            assert confirmed.status_code == 200, confirmed.text
            decision["version"] = confirmed.json()["data"]["version"]
        if direct:
            decision["kind"] = "declined"
        result = await hr.post(result_url, json={**decision, "message": "感谢参加两轮面试。"})
        assert result.status_code == 200, result.text
        archived = await hr.post(
            f"{API}/applications/{aid}/archive", json={"version": result.json()["data"]["version"]}
        )
        assert archived.status_code == 200, archived.text
        await _check_stage(hr, aid, "archived")
        assert await _job_counts(hr, job["id"]) == (1, 1, 0)
        assert (await _stats(hr))["pendingSchedule"] == 0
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
        assert (await href(hr, hr_notice)).endswith(f"applicationId={aid}#archive")
        colleague = await _hr_member(jobs_db[0], factory, job, "progress-hr@example.com")
        try:
            _use_scope(colleague, job, "hr")
            progress, = await _recruitment_items(colleague)
            assert progress["managedByAnotherHr"] and not progress["awaitingHrClaim"]
            query = f"{API}/recruitment?mine=true&page=1&stage=archived"
            mine = (await hr.get(query)).json()["data"]
            assert mine["total"] == 1 and mine["items"][0]["applicationId"] == str(aid)
            other = (await colleague.get(query)).json()["data"]
            assert other["total"] == 0 and other["items"] == []
            assert not (await colleague.get(query + "&scope=access")).json()["data"]["versions"]
            assert progress["name"] != opened["candidateName"] and progress["assignedHrName"]
            assert progress["stage"] == "archived" and not progress["candidateId"]
            assert progress["rounds"] == [] and "finalResult" not in progress
            assert not progress["replyText"] and not progress["replyKind"]
            assert await _requests(colleague) == []
            assert await _job_counts(colleague, job["id"]) == (1, 0, 0)
            assert (await _stats(colleague))["pendingSchedule"] == 0
            await _check_stage(colleague, aid, "archived")
            filtered = await colleague.get(
                f"{API}/recruitment", params={"application_id": aid, "page": 1}
            )
            assert filtered.json()["data"]["items"] == [progress]
            search = await colleague.get(
                f"{API}/recruitment", params={"q": opened["candidateName"], "page": 1}
            )
            assert search.json()["data"]["total"] == 0
            base = f"{API}/applications/{aid}"
            assert (await colleague.get(base)).status_code == 404
            assert (await colleague.post(base + "/view")).status_code == 404
            assert (await colleague.post(base + "/resume-download")).status_code == 404
            assert (await colleague.post(download, json=args)).status_code == 404
            request = await colleague.get(f"{API}/interview-requests/{request_id}")
            assert request.status_code == 404
        finally:
            await close(colleague)

        # Removing the HR seat releases every round, not only the last invite.
        await login_as_test_admin(reviewer)
        _use_scope(reviewer, job, "owner")
        teams = (await reviewer.get(f"{API}/enterprises/hr-team")).json()["data"]["owned"]
        org = next(team for team in teams if team["enterpriseId"] == job["enterpriseId"])
        membership = next(m["membershipId"] for m in org["members"] if m["userId"] == str(hr_id))
        removed = await reviewer.post(
            f"{API}/enterprises/{job['enterpriseId']}/hr-members/{membership}/deactivate",
            json={},
        )
        assert removed.status_code == 200, removed.text
        assert (await hr.get(hr_notice)).status_code in (401, 403, 404)
        async with factory() as db:
            meetings = (await db.scalars(select(SchedulingRequest).where(
                SchedulingRequest.application_id == UUID(aid)
            ))).all()
            assert len(meetings) == 2
            assert all(r.status == "completed" and r.assignee_hr_id is None for r in meetings)
        successor = await _hr_member(jobs_db[0], factory, job, "next-seat@example.com")
        try:
            _use_scope(successor, job, "hr")
            pending, = await _recruitment_items(successor)
            assert pending["awaitingHrClaim"] and pending["rounds"] == []
            denied = await successor.post(download, json={"version": pending["version"]})
            assert denied.status_code == 404
            released = await _requests(successor)
            assert [r["roundNumber"] for r in released] == [2]
            assert not released[0]["ratings"] and not released[0]["scores"]
            assert released[0]["historyClaim"] is True
            stats = await _stats(successor)
            assert stats["pendingSchedule"] == stats["queued"] == 0
            stale = await _act(successor, request_id, pending["version"], "claim")
            assert stale.status_code == 409
            await _act_ok(successor, released[0]["id"], pending["version"], "claim")
            history = (await _recruitment_items(successor))[0]
            assert history["archived"] and len(history["rounds"]) == 2
            for row, tech, soft in zip(
                history["rounds"], (final1, final2), (soft1, soft2), strict=True
            ):
                assert row["ratings"]["technical"]["scores"] == tech
                assert row["ratings"]["hr"]["levels"] == soft
        finally:
            await close(successor)
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)
