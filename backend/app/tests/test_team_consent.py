"""Team-consent (includeHr) access boundaries on isolated synthetic SQLite fixtures."""

from __future__ import annotations

import json
from uuid import UUID, uuid4

from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.models.analysis import MatchItem, MatchReport
from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership
from app.models.recruitment import Job
from app.tests.submission_helpers import application_payload
from app.tests.test_applications_api import close, setup
from app.tests.test_interview_requests import (
    API,
    INTERNAL,
    _act,
    _act_ok,
    _create,
    _create_ok,
    _deactivate,
    _focus,
    _open,
    _requests,
    _set_slot_start,
    _slot,
    _submit,
    _user_id,
)
from app.tests.test_jobs_api import register, seed_member
from app.tests.test_recruitment_v3 import _hr_member

TEAM_CONSENT = "application-team-v3"


def _use_scope(client, job, role):
    client.headers.update({
        "X-Enterprise-Id": str(job["enterpriseId"]),
        "X-Enterprise-Role": role,
    })


async def _team_submit(student, report_id):
    payload = await application_payload(student, report_id)
    response = await student.post(f"{API}/applications", json=payload)
    assert response.status_code == 201, response.text
    return response.json()["data"]


async def _claim(client, application_id):
    queue = await client.get(f"{API}/workspace/reviews")
    assert queue.status_code == 200, queue.text
    ticket = next(
        row for row in queue.json()["data"] if row["applicationId"] == application_id
    )
    assert ticket["state"] == "available"
    assert "candidateName" not in ticket
    response = await client.post(
        f"{API}/workspace/reviews/{application_id}/claim",
        json={"version": ticket["version"]},
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _job_counts(client, job_id):
    response = await client.get(f"{API}/jobs/mine")
    assert response.status_code == 200, response.text
    card = next(row for row in response.json()["data"]["items"] if row["id"] == job_id)
    if card["teamApplicationCount"] is not None:
        roster = await client.get(f"{API}/recruitment", params={"job_id": job_id, "page": 1})
        assert roster.status_code == 200, roster.text
        page = roster.json()["data"]
        assert (page["total"], page["visibleMaterialCount"]) == (
            card["teamApplicationCount"], card["applicationCount"]
        )
    return card["teamApplicationCount"], card["applicationCount"], card["pendingApplicationCount"]


async def _candidate_items(client, job_id):
    response = await client.get(f"{API}/jobs/{job_id}/applications")
    assert response.status_code == 200, response.text
    return response.json()["data"]["items"]


async def _recruitment_items(client):
    response = await client.get(f"{API}/recruitment")
    assert response.status_code == 200, response.text
    return response.json()["data"]["items"]


async def test_team_consent_hr_access_before_claim_and_reviewer_open_gate(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    hr = None
    try:
        _use_scope(reviewer, job, "reviewer")
        hr = await _hr_member(jobs_db[0], factory, job, "team-hr@example.com")
        _use_scope(hr, job, "hr")
        requirement_id, _ = await _focus(student, rid)
        app = await _team_submit(student, rid)
        aid = app["id"]
        assert app["consentVersion"] == TEAM_CONSENT
        active_path = f"{API}/applications/mine?jobId={job['id']}&view=active&pageSize=1"
        current = (await student.get(active_path)).json()["data"]
        assert current["total"] == 1 and current["items"][0]["id"] == aid
        assert (await _team_submit(student, rid))["id"] == aid
        assert (await student.get(active_path)).json()["data"]["total"] == 1

        # Even a sole HR gets only progress before the team's first assignment.
        assert await _job_counts(hr, job["id"]) == (1, 0, 0)
        assert await _job_counts(reviewer, job["id"]) == (None, 0, 0)
        assert await _candidate_items(hr, job["id"]) == []
        progress, = await _recruitment_items(hr)
        assert progress["applicationId"] == aid and progress["teamReview"]
        assert progress["awaitingHrClaim"] and not progress["candidateId"]
        assert (await hr.post(f"{API}/applications/{aid}/view")).status_code == 404
        version = app["workflowVersion"]

        # HR cannot use the old schedule route for team consent.
        early_schedule = await hr.put(
            f"{API}/applications/{aid}/rounds/1",
            json={"version": version, "startsAt": _slot(3).isoformat(), "location": "旧流程场地"},
        )
        assert early_schedule.status_code in (404, 409), early_schedule.text

        # Reviewer must claim before viewing or creating anything.
        assert (await reviewer.post(f"{API}/applications/{aid}/view")).status_code == 404
        assert (
            await _create(reviewer, aid, version, focusEvidenceIds=[requirement_id])
        ).status_code == 404
        rail = f"{API}/workspace/reviews?jobId={job['id']}"
        assert (await reviewer.get(rail)).json()["data"] == []
        claimed = await _claim(reviewer, aid)
        assert claimed["state"] == "mine"
        detail = await reviewer.get(f"{API}/applications/{aid}")
        assert detail.status_code == 200, detail.text
        assert detail.json()["data"]["consentVersion"] == TEAM_CONSENT
        mine = (await reviewer.get(f"{API}/workspace/reviews")).json()["data"]
        assigned = next(item for item in mine if item["applicationId"] == aid)
        assert assigned["candidateName"] == detail.json()["data"]["candidateName"]
        assert not {"report", "candidateId", "materials", "ratings"}.intersection(assigned)
        assert (await reviewer.get(rail)).json()["data"] == [assigned]
        assert (await hr.get(rail)).status_code == 403
        assert (await reviewer.get(f"{API}/workspace/reviews?jobId={aid}")).json()["data"] == []

        # An HR request cannot count as a reviewer opening.
        assert (await hr.post(f"{API}/applications/{aid}/view")).status_code == 404
        version = detail.json()["data"]["workflowVersion"]
        blocked = await _create(reviewer, aid, version, focusEvidenceIds=[requirement_id])
        assert blocked.status_code == 409, blocked.text
        handoff = await reviewer.put(
            f"{API}/applications/{aid}/handoff",
            json={"version": version, "transferred": True},
        )
        assert handoff.status_code in (404, 409), handoff.text

        # Only the reviewer's own view unlocks request creation.
        opened = await _open(reviewer, aid)
        created = await _create_ok(
            reviewer, aid, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], internalNote=INTERNAL,
        )
        request_id = created["id"]
        assert created["status"] == "claimed" and created["assigneeHrId"]
        hr_view = await hr.post(f"{API}/applications/{aid}/view")
        assert hr_view.status_code == 200, hr_view.text
        assert hr_view.json()["data"]["report"]["summary"] == "合成证据报告"
        assert [row["id"] for row in await _requests(hr)] == [request_id]
        assert (await hr.get(f"{API}/interview-requests/{request_id}")).status_code == 200
        late_schedule = await hr.put(
            f"{API}/applications/{aid}/rounds/1",
            json={
                "version": created["version"],
                "startsAt": _slot(4).isoformat(),
                "location": "旧流程场地",
            },
        )
        assert late_schedule.status_code in (404, 409), late_schedule.text

        # Candidate receives no internal request, note, handoff or team history.
        assert await _requests(student) == []
        assert (
            await student.get(f"{API}/interview-requests/{request_id}")
        ).status_code == 404
        student_app = (await student.get(f"{API}/applications/{aid}")).json()["data"]
        assert student_app["appointments"] == []
        dumped = json.dumps(student_app, ensure_ascii=False)
        assert INTERNAL not in dumped
        assert "handoff" not in dumped and "team_" not in dumped
        notices = (await student.get(f"{API}/notifications")).json()["data"]["items"]
        assert all(not row["type"].startswith("team_") for row in notices)
        assert INTERNAL not in json.dumps(notices, ensure_ascii=False)

        # Withdrawal removes HR roster, detail, view and request visibility.
        assert (await student.post(f"{API}/applications/{aid}/withdraw")).status_code == 200
        assert await _job_counts(hr, job["id"]) == (0, 0, 0)
        assert await _candidate_items(hr, job["id"]) == []
        assert await _recruitment_items(hr) == []
        assert (await hr.get(f"{API}/applications/{aid}")).status_code == 404
        assert (await hr.post(f"{API}/applications/{aid}/view")).status_code == 404
        assert await _requests(hr) == []
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)


async def test_team_consent_requires_the_whole_report(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    hr = None
    try:
        _use_scope(reviewer, job, "reviewer")
        hr = await _hr_member(jobs_db[0], factory, job, "scoped-team-hr@example.com")
        _use_scope(hr, job, "hr")
        hidden = "整份报告-第二份材料"
        project = {
            "id": str(uuid4()),
            "kind": "project",
            "materialRole": "portfolio",
            "title": hidden,
            "versionNumber": 1,
            "contentHash": uuid4().hex * 2,
        }
        evidence = {
            "citationId": "R1-E2",
            "projectVersionId": project["id"],
            "filePath": f"{project['id']}/hidden.py",
            "projectFileId": str(uuid4()),
            "lineStart": 1,
            "lineEnd": 1,
            "snippet": hidden,
            "contentHash": uuid4().hex * 2,
            "skill": "Python",
            "evidenceType": "code",
            "strength": "strong",
            "contextNote": hidden,
            "explanation": hidden,
        }
        async with factory() as session:
            report = await session.get(MatchReport, rid)
            resume_material = report.materials_snapshot[0]
            shared_id = resume_material["id"]
            report.materials_snapshot = [resume_material, project]
            report.summary = hidden
            item = await session.scalar(
                select(MatchItem).where(MatchItem.report_id == rid)
            )
            item.evidence_snapshot = {
                **item.evidence_snapshot,
                "claimText": hidden,
                "evidence": evidence,
                "evidenceList": [evidence],
            }
            await session.commit()

        payload = await application_payload(student, rid)
        rejected = await student.post(
            f"{API}/applications", json={**payload, "sharedMaterialIds": [shared_id]}
        )
        assert rejected.status_code == 422
        assert await _candidate_items(hr, job["id"]) == []
        created = await _team_submit(student, rid)
        aid = created["id"]
        assert created["consentVersion"] == TEAM_CONSENT
        assert "partialShare" not in created
        assert created["sharedMaterialIds"] == [shared_id, project["id"]]
        assert (await hr.post(f"{API}/applications/{aid}/view")).status_code == 404
        await _claim(reviewer, aid)
        reviewed = await _open(reviewer, aid)
        await _create_ok(reviewer, aid, reviewed["workflowVersion"])
        roster = await _candidate_items(hr, job["id"])
        assert [row["id"] for row in roster] == [aid]
        opened_response = await hr.post(f"{API}/applications/{aid}/view")
        assert opened_response.status_code == 200, opened_response.text
        opened = opened_response.json()["data"]
        assert [row["id"] for row in opened["report"]["materials"]] == created["sharedMaterialIds"]
        assert opened["report"]["items"][0]["evidenceList"][0]["snippet"] == hidden

        assert (await student.post(f"{API}/applications/{aid}/withdraw")).status_code == 200
        assert await _candidate_items(hr, job["id"]) == []
        assert (await hr.post(f"{API}/applications/{aid}/view")).status_code == 404
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)


async def test_legacy_consent_hidden_from_hr_until_explicit_transfer(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    hr = None
    try:
        _use_scope(reviewer, job, "reviewer")
        hr = await _hr_member(jobs_db[0], factory, job, "legacy-team-hr@example.com")
        _use_scope(hr, job, "hr")
        app = await _submit(student, rid, legacy_factory=factory)
        aid = app["id"]
        assert app["consentVersion"] == "application-report-v1"
        replay = await student.post(
            f"{API}/applications", json=await application_payload(student, rid)
        )
        assert replay.status_code == 409

        assert await _job_counts(hr, job["id"]) == (0, 0, 0)
        assert await _candidate_items(hr, job["id"]) == []
        assert await _recruitment_items(hr) == []
        assert (await hr.get(f"{API}/applications/{aid}")).status_code == 404
        assert (await hr.post(f"{API}/applications/{aid}/view")).status_code == 404

        await _claim(reviewer, aid)
        opened = await _open(reviewer, aid)
        assert (await hr.get(f"{API}/applications/{aid}")).status_code == 404
        assert await _recruitment_items(hr) == []

        handed = await reviewer.put(
            f"{API}/applications/{aid}/handoff",
            json={"version": opened["workflowVersion"], "transferred": True},
        )
        assert handed.status_code == 200, handed.text
        assert handed.json()["data"]["transferredToHr"] is True
        assert [row["id"] for row in await _candidate_items(hr, job["id"])] == [aid]
        rows = await _recruitment_items(hr)
        assert [(row["applicationId"], row["teamReview"]) for row in rows] == [(aid, False)]
        assert await _job_counts(hr, job["id"]) == (1, 1, 1)
        assert (await hr.get(f"{API}/applications/{aid}")).status_code == 200
        assert (await hr.post(f"{API}/applications/{aid}/view")).status_code == 200
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)


async def test_team_consent_transfer_requires_new_reviewer_to_open_personally(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    second = hr = None
    try:
        _use_scope(reviewer, job, "reviewer")
        hr = await _hr_member(jobs_db[0], factory, job, "transfer-team-hr@example.com")
        _use_scope(hr, job, "hr")
        second = AsyncClient(transport=ASGITransport(app=jobs_db[0]), base_url="http://test")
        second_user = await register(second, "transfer-team-reviewer@example.com")
        async with factory() as session:
            department_id = (await session.get(Job, UUID(job["id"]))).department_id
            await seed_member(session, EnterpriseMembership(
                enterprise_id=UUID(job["enterpriseId"]),
                user_id=UUID(second_user["id"]),
                department_id=department_id,
                role=MembershipRole.REVIEWER,
                is_active=True,
            ))
            await session.commit()
        _use_scope(second, job, "reviewer")

        requirement_id, _ = await _focus(student, rid)
        aid = (await _team_submit(student, rid))["id"]
        await _claim(reviewer, aid)
        opened = await _open(reviewer, aid)
        access = f"{API}/jobs/{job['id']}/applications/access"
        mine = await reviewer.get(access, params={"application_id": aid})
        assert mine.status_code == 200 and mine.json()["data"]["versions"] == {
            aid: opened["workflowVersion"]
        }
        other = await reviewer.get(access, params={"application_id": str(uuid4())})
        assert other.json()["data"]["versions"] == {}
        moved = await reviewer.post(
            f"{API}/workspace/reviews/{aid}/transfer",
            json={"version": opened["workflowVersion"], "reviewerId": second_user["id"]},
        )
        assert moved.status_code == 200, moved.text
        assert moved.json()["data"] == {"transferred": True}
        assert (await reviewer.get(f"{API}/applications/{aid}")).status_code == 404
        stale = await reviewer.get(access, params={"application_id": aid})
        assert stale.json()["data"]["versions"] == {}
        assert "no-store" in stale.headers["cache-control"]
        now = await second.get(access, params={"application_id": aid})
        assert list(now.json()["data"]["versions"]) == [aid]

        detail = await second.get(f"{API}/applications/{aid}")
        assert detail.status_code == 200, detail.text
        blocked = await _create(
            second, aid, detail.json()["data"]["workflowVersion"],
            focusEvidenceIds=[requirement_id],
        )
        assert blocked.status_code == 409, blocked.text
        opened_second = await _open(second, aid)
        created = await _create_ok(
            second, aid, opened_second["workflowVersion"],
            focusEvidenceIds=[requirement_id],
        )
        assert created["status"] == "claimed"
        assert [row["id"] for row in await _requests(hr)] == [created["id"]]
    finally:
        clients = [reviewer, student, outsider]
        clients.extend(client for client in (second, hr) if client is not None)
        await close(*clients)


async def test_multiple_hr_can_view_and_only_claimant_can_invite(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    hr1 = hr2 = None
    try:
        _use_scope(reviewer, job, "reviewer")
        hr1 = await _hr_member(jobs_db[0], factory, job, "legacy-team-hr1@example.com")
        hr2 = await _hr_member(jobs_db[0], factory, job, "legacy-team-hr2@example.com")
        _use_scope(hr1, job, "hr")
        _use_scope(hr2, job, "hr")
        hr1_id, hr2_id = await _user_id(hr1), await _user_id(hr2)
        requirement_id, _ = await _focus(student, rid)
        app = await _team_submit(student, rid)
        aid = app["id"]
        assert app["consentVersion"] == TEAM_CONSENT

        base = f"{API}/applications/{aid}"
        for hr in (hr1, hr2):
            assert [r["applicationId"] for r in await _recruitment_items(hr)] == [aid]
            assert await _candidate_items(hr, job["id"]) == []
            assert (await hr.get(base)).status_code == 404
            assert (await hr.post(base + "/view")).status_code == 404
            notices = (await hr.get(f"{API}/notifications")).json()["data"]["items"]
            assert len(notices) == 1
        assert (await reviewer.post(base + "/view")).status_code == 404
        await _claim(reviewer, aid)
        opened = await _open(reviewer, aid)
        created = await _create_ok(
            reviewer, aid, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], internalNote=INTERNAL,
        )
        req = created["id"]
        assert created["status"] == "queued" and created["assigneeHrId"] is None
        invite = {"startsAt": _slot(3).isoformat(), "location": "合成会议室"}
        for hr in (hr1, hr2):
            queued, = await _requests(hr)
            assert queued["id"] == req and queued["applicationId"] == aid
            assert queued["candidateName"] != opened["candidateName"]
            assert queued["candidateName"] == (await _recruitment_items(hr))[0]["name"]
            assert queued["teamReview"] and queued["internalNote"] == ""
            assert (await _act(hr, req, created["version"], "invite", **invite)).status_code == 404
        mine = await _act_ok(hr1, req, created["version"], "claim")
        assert mine["assigneeHrId"] == str(hr1_id)
        assert (await _act(hr2, req, created["version"], "claim")).status_code == 409
        assert await _requests(hr2) == []
        assert (await hr2.get(base)).status_code == 404
        assert (await hr2.post(base + "/view")).status_code == 404
        assert (await hr1.post(base + "/view")).json()["data"]["report"]["id"] == str(rid)
        assert (await _recruitment_items(hr2))[0]["managedByAnotherHr"]
        assert await _job_counts(hr1, job["id"]) == (1, 1, 1)
        assert await _job_counts(hr2, job["id"]) == (1, 0, 0)
        assert not (await _recruitment_items(hr1))[0].get("managedByAnotherHr")
        denied = await hr2.post(base + "/reply", json={"kind": "continue", "text": "越权回复"})
        assert denied.status_code == 404
        assert (await _act(hr2, req, mine["version"], "invite", **invite)).status_code == 404
        waiting = await _act_ok(hr1, req, mine["version"], "ask_update", feedback="补充新时间")
        await _act_ok(hr1, req, waiting["version"], "reassign", hrId=str(hr2_id))
        assert await _requests(hr1) == []
        transferred, = await _requests(hr2)
        assert (await _recruitment_items(hr1))[0]["managedByAnotherHr"]
        assert await _job_counts(hr1, job["id"]) == (1, 0, 0)
        assert await _job_counts(hr2, job["id"]) == (1, 1, 1)
        assert not (await _recruitment_items(hr2))[0].get("managedByAnotherHr")
        assert (await hr1.get(base)).status_code == 404
        assert (await hr1.post(base + "/resume-download")).status_code == 404
        assert (await hr2.get(base)).status_code == 200
        assert transferred["assigneeHrId"] == str(hr2_id)
        assert transferred["internalNote"] == INTERNAL
        assert transferred["status"] == "needs_update" and transferred["feedback"] == "补充新时间"
        updated = await _act_ok(
            reviewer, req, transferred["version"], "update", preferredSlots=["下周二上午"]
        )
        assert updated["assigneeHrId"] == str(hr2_id)
        transferred, = await _requests(hr2)
        assert transferred["status"] == "claimed"
        denied = await _act(hr1, req, transferred["version"], "invite", **invite)
        assert denied.status_code == 404
        await _act_ok(hr2, req, transferred["version"], "release")
        pending, = await _requests(hr1)
        assert pending["status"] == "queued"
        assert (await hr2.get(base)).status_code == 404
        current = await _act_ok(hr1, req, pending["version"], "claim")
        invited = await _act_ok(hr1, req, current["version"], "invite", **invite)
        assert invited["status"] == "invited"
        assert len(await _requests(student)) == 1
        assert (await _act(hr2, req, invited["version"], "cancel")).status_code == 404
        await _deactivate(factory, UUID(job["enterpriseId"]), hr2_id, MembershipRole.HR)
        assert (await hr1.get(base)).status_code == 200

        # A stale explicit workspace is refused before any resource is looked up.
        assert (await hr2.get(f"{API}/recruitment")).status_code == 401
        assert (
            await hr2.get(f"{API}/jobs/{job['id']}/applications")
        ).status_code == 401
        assert (await hr2.get(f"{API}/applications/{aid}")).status_code == 401
        assert (await hr2.post(f"{API}/applications/{aid}/view")).status_code == 401
        assert (await hr2.get(f"{API}/interview-requests")).status_code == 401
        assert (
            await hr2.get(f"{API}/interview-requests/{created['id']}")
        ).status_code == 401
        assert (await hr2.get(f"{API}/notifications")).status_code == 401
        hr2.headers.pop("X-Enterprise-Id")
        hr2.headers.pop("X-Enterprise-Role")
        assert (await hr2.get(f"{API}/notifications")).status_code == 401
        assert (await hr2.get(f"{API}/applications/{aid}")).status_code == 401
    finally:
        clients = [reviewer, student, outsider]
        clients.extend(client for client in (hr1, hr2) if client is not None)
        await close(*clients)


async def test_hr_receives_only_submitted_team_scores(jobs_db, tmp_path, monkeypatch):
    reviewer, student, outsider, job, rid, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    hr = None
    try:
        hr = await _hr_member(jobs_db[0], factory, job, "hr-scores@example.com")
        _use_scope(hr, job, "hr")
        _use_scope(reviewer, job, "reviewer")
        aid = (await _team_submit(student, rid))["id"]
        await _claim(reviewer, aid)
        opened = await _open(reviewer, aid)
        meeting = await _create_ok(reviewer, aid, opened["workflowVersion"])
        mid = meeting["id"]
        invited = await _act_ok(
            hr, mid, meeting["version"], "invite", startsAt=_slot(2).isoformat(), location="会议室"
        )
        confirmed = await _act_ok(student, mid, invited["version"], "confirm")
        await _set_slot_start(factory, aid, _slot(-1))
        finished = await _act_ok(reviewer, mid, confirmed["version"], "finish_interview")
        draft = await _act_ok(
            reviewer, mid, finished["version"], "score", scores=[70], submit=False,
            ratingNote="技术侧草稿",
        )
        assert draft["ratings"]["technical"]["scores"] == [70]
        hidden = (await _requests(hr))[0]
        assert hidden["scores"] is None
        masked = hidden["ratings"]["technical"]
        assert masked["interviewFinished"] is True and masked["status"] == "pending"
        assert masked["scores"] is None and masked["note"] == "" and "actorId" not in masked
        assert (await _recruitment_items(hr))[0]["rounds"][0]["scores"] is None
        final = [71]
        signed = await _act_ok(
            reviewer, mid, draft["version"], "score", scores=final, submit=True,
            ratingNote="技术侧正式评语",
        )
        assert signed["ratings"]["technical"]["scores"] == final
        assert (await _requests(hr))[0]["ratings"]["technical"] == masked
        detail = await hr.get(f"{API}/interview-requests/{mid}")
        assert detail.status_code == 200 and detail.json()["data"]["ratings"]["technical"] == masked
        round_one = (await _recruitment_items(hr))[0]["rounds"][0]
        assert round_one["ratings"]["technical"] == masked
        assert round_one["status"] != "submitted" and round_one["scores"] is None
        assert round_one["ratings"]["hr"]["interviewFinished"] is True
        assert (await _act(hr, mid, signed["version"], "finish_interview")).status_code == 409
        done = await _act_ok(
            hr, mid, signed["version"], "score", levels=["良好"] * 4, submit=True,
        )
        assert done["status"] == "completed"
        assert done["ratings"]["technical"]["scores"] == final
        assert done["ratings"]["technical"]["note"] == "技术侧正式评语"
        assert (await _requests(reviewer))[0]["ratings"] == done["ratings"]
        assert (await _requests(hr))[0]["ratings"] == done["ratings"]
        completed = (await _recruitment_items(hr))[0]["rounds"][0]
        assert completed["status"] == "submitted" and completed["ratings"] == done["ratings"]
        public, = await _requests(student)
        assert {"scores", "ratings", "interviewFinished"}.isdisjoint(public)
    finally:
        await close(reviewer, student, outsider, *([hr] if hr else []))
