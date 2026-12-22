"""Interview request API matrix on isolated synthetic SQLite fixtures."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import select, update

from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership
from app.models.recruitment import HiringRound, Job
from app.models.scheduling import SchedulingRequest
from app.tests.submission_helpers import submit_receipt as _submit
from app.tests.test_applications_api import close, setup
from app.tests.test_jobs_api import organization
from app.tests.test_recruitment_v3 import _hr_member
from app.tests.test_z57_pagination import seed_owned_applications, source_scope

API = "/api/v1"
INTERNAL = "内部备注-仅企业可见"
FEEDBACK = "内部反馈-仅企业可见"
ENTERPRISE_ONLY = {
    "candidateName", "interviewerId", "interviewerName", "assigneeHrId",
    "assigneeName", "preferredSlots", "focusEvidenceIds", "focusLabels",
    "internalNote", "urgent", "feedback", "claimedAt", "overdue", "scores",
}


async def _prepare(jobs_db, tmp_path, monkeypatch):
    reviewer, student, outsider, job, report_id, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False
    )
    user = (await reviewer.get(f"{API}/users/me")).json()["data"]
    reviewer_id = UUID(user["id"])
    enterprise_id = UUID(job["enterpriseId"])
    async with factory() as session:
        existing = await session.scalar(
            select(EnterpriseMembership.id).where(
                EnterpriseMembership.enterprise_id == enterprise_id,
                EnterpriseMembership.user_id == reviewer_id,
                EnterpriseMembership.role == MembershipRole.REVIEWER,
                EnterpriseMembership.is_active.is_(True),
            )
        )
        if existing is None:
            session.add(
                EnterpriseMembership(
                    enterprise_id=enterprise_id,
                    user_id=reviewer_id,
                    role=MembershipRole.REVIEWER,
                    is_active=True,
                )
            )
        job_row = await session.get(Job, UUID(job["id"]))
        if job_row.reviewer_id != reviewer_id:
            job_row.reviewer_id = reviewer_id
        await session.commit()
    reviewer.headers.update({
        "X-Enterprise-Id": str(enterprise_id),
        "X-Enterprise-Role": "reviewer",
    })
    return reviewer, reviewer_id, student, outsider, job, report_id, factory


async def _user_id(client):
    response = await client.get(f"{API}/users/me")
    assert response.status_code == 200, response.text
    return UUID(response.json()["data"]["id"])


async def _focus(student, report_id):
    response = await student.get(f"{API}/match-reports/{report_id}")
    assert response.status_code == 200, response.text
    item = response.json()["data"]["items"][0]
    title = item.get("requirementTitle") or item.get("skill") or "岗位要求"
    return item["requirementId"], title


async def _open(reviewer, application_id):
    response = await reviewer.post(f"{API}/applications/{application_id}/view")
    assert response.status_code == 200, response.text
    return response.json()["data"]


def _request_body(version, **values):
    body = {
        "version": version,
        "roundNumber": 1,
        "format": "video",
        "durationMin": 45,
        "preferredSlots": ["  周三   14:00 ", "周四 10:00"],
        "focusEvidenceIds": [],
        "internalNote": INTERNAL,
        "urgent": False,
    }
    body.update(values)
    return body


async def _create(reviewer, application_id, version, **values):
    return await reviewer.post(
        f"{API}/applications/{application_id}/interview-requests",
        json=_request_body(version, **values),
    )


async def _create_ok(reviewer, application_id, version, **values):
    response = await _create(reviewer, application_id, version, **values)
    assert response.status_code == 201, response.text
    return response.json()["data"]


async def _act(client, request_id, version, action, **values):
    return await client.post(
        f"{API}/interview-requests/{request_id}/actions",
        json={"version": version, "action": action, **values},
    )


async def _act_ok(client, request_id, version, action, **values):
    response = await _act(client, request_id, version, action, **values)
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _requests(client, **params):
    response = await client.get(f"{API}/interview-requests", params=params)
    assert response.status_code == 200, response.text
    data = response.json()["data"]
    assert isinstance(data, list)
    return data


async def _stats(client):
    response = await client.get(f"{API}/interview-requests/stats")
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _update_request(factory, request_id, **values):
    async with factory() as session:
        await session.execute(
            update(SchedulingRequest)
            .where(SchedulingRequest.id == UUID(request_id))
            .values(**values)
        )
        await session.commit()


async def _set_slot_start(factory, application_id, starts_at, number=1):
    async with factory() as session:
        await session.execute(
            update(HiringRound)
            .where(
                HiringRound.application_id == UUID(application_id),
                HiringRound.round_number == number,
            )
            .values(starts_at=starts_at)
        )
        await session.commit()


async def _deactivate(factory, enterprise_id, user_id, role):
    async with factory() as session:
        await session.execute(
            update(EnterpriseMembership)
            .where(
                EnterpriseMembership.enterprise_id == enterprise_id,
                EnterpriseMembership.user_id == user_id,
                EnterpriseMembership.role == role,
                EnterpriseMembership.is_active.is_(True),
            )
            .values(is_active=False)
        )
        await session.commit()


def _slot(hours):
    return datetime.now(UTC).replace(microsecond=0) + timedelta(hours=hours)


async def test_create_matrix_zero_one_hr_focus_auth_and_preinvite_visibility(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, reviewer_id, student, outsider, job, rid, factory = await _prepare(
        jobs_db, tmp_path, monkeypatch
    )
    hr = other_hr = None
    try:
        requirement_id, title = await _focus(student, rid)
        initial = await _hr_member(jobs_db[0], factory, job, "leaving-hr@example.com")
        try:
            app = await _submit(student, rid, legacy_factory=factory)
            await _deactivate(
                factory, UUID(job["enterpriseId"]), await _user_id(initial), MembershipRole.HR,
            )
        finally:
            await close(initial)
        aid, version = app["id"], app["workflowVersion"]

        # The assigned reviewer must open the frozen report first.
        before_open = await _create(reviewer, aid, version, focusEvidenceIds=[requirement_id])
        assert before_open.status_code == 409
        opened = await _open(reviewer, aid)
        version = opened["workflowVersion"]

        # Non-reviewers cannot create.
        for client in (student, outsider):
            denied = await _create(client, aid, version, focusEvidenceIds=[requirement_id])
            assert denied.status_code == 403

        # Zero active HR rejects with configuration guidance and creates nothing.
        no_hr = await _create(reviewer, aid, version, focusEvidenceIds=[requirement_id])
        assert no_hr.status_code == 409 and "配置" in no_hr.json()["message"]
        assert await _requests(reviewer) == []

        # Focus must come from this frozen snapshot, without duplicate ids.
        for bad_focus in ([str(uuid4())], [requirement_id, requirement_id]):
            bad = await _create(reviewer, aid, version, focusEvidenceIds=bad_focus)
            assert bad.status_code == 422
        assert await _requests(reviewer) == []

        # One active HR is assigned automatically.
        hr = await _hr_member(jobs_db[0], factory, job, "create-hr@example.com")
        hr_id = await _user_id(hr)
        hr_create = await _create(hr, aid, version, focusEvidenceIds=[requirement_id])
        assert hr_create.status_code == 403

        stale = await _create(
            reviewer, aid, version - 1, focusEvidenceIds=[requirement_id]
        )
        assert stale.status_code == 409

        # Another enterprise's HR and a non-HR member are rejected as mismatched HR.
        org = await organization(outsider, "另一企业")
        other_hr = await _hr_member(
            jobs_db[0], factory, {"enterpriseId": org["id"]}, "other-hr@example.com"
        )
        other_hr_id = await _user_id(other_hr)
        for bad_hr in (str(other_hr_id), str(reviewer_id)):
            mismatched = await _create(
                reviewer, aid, version,
                focusEvidenceIds=[requirement_id], hrId=bad_hr,
            )
            assert mismatched.status_code == 422

        created = await _create_ok(
            reviewer, aid, version, focusEvidenceIds=[requirement_id]
        )
        request_id = created["id"]
        assert created["status"] == "claimed"
        assert created["assigneeHrId"] == str(hr_id)
        assert created["claimedAt"] is not None
        assert created["focusLabels"] == [title]
        assert created["internalNote"] == INTERNAL
        assert created["preferredSlots"] == ["周三 14:00", "周四 10:00"]
        assert created["version"] == version + 1

        duplicate = await _create(
            reviewer, aid, created["version"], focusEvidenceIds=[requirement_id]
        )
        assert duplicate.status_code == 409

        assert [row["id"] for row in await _requests(reviewer)] == [request_id]
        assert [row["id"] for row in await _requests(hr)] == [request_id]
        assert (await hr.get(f"{API}/interview-requests/{request_id}")).json()["data"][
            "id"
        ] == request_id
        assert await _requests(other_hr) == []
        assert (
            await other_hr.get(f"{API}/interview-requests/{request_id}")
        ).status_code == 404
        assert (
            await _act(other_hr, request_id, created["version"], "claim")
        ).status_code == 404
        assert (await outsider.get(f"{API}/interview-requests/{request_id}")).status_code in (
            403, 404,
        )

        # No candidate-visible request, schedule or internal/handoff data before invite.
        assert await _requests(student) == []
        assert (await student.get(f"{API}/interview-requests/{request_id}")).status_code == 404
        detail = (await student.get(f"{API}/applications/{aid}")).json()["data"]
        assert detail["appointments"] == []
        dumped = json.dumps(detail, ensure_ascii=False)
        assert INTERNAL not in dumped and "team_" not in dumped and "handoff" not in dumped
        mine = (await student.get(f"{API}/applications/mine")).json()["data"]["items"][0]
        assert "handoff" not in json.dumps(mine, ensure_ascii=False)
    finally:
        clients = [reviewer, student, outsider]
        clients.extend(c for c in (hr, other_hr) if c is not None)
        await close(*clients)


async def test_two_hr_queue_claim_reassign_ask_update_and_revocation(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, reviewer_id, student, outsider, job, rid, factory = await _prepare(
        jobs_db, tmp_path, monkeypatch
    )
    hr1 = hr2 = None
    try:
        requirement_id, _ = await _focus(student, rid)
        hr1 = await _hr_member(jobs_db[0], factory, job, "queue-hr1@example.com")
        hr2 = await _hr_member(jobs_db[0], factory, job, "queue-hr2@example.com")
        hr1_id, hr2_id = await _user_id(hr1), await _user_id(hr2)

        app = await _submit(student, rid, legacy_factory=factory)
        aid = app["id"]
        opened = await _open(reviewer, aid)
        created = await _create_ok(
            reviewer, aid, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], internalNote=INTERNAL,
        )
        request_id = created["id"]
        assert created["status"] == "queued" and created["assigneeHrId"] is None
        assert created["claimedAt"] is None

        # A queued request is visible to both HRs but hides candidate materials and notes.
        for client in (hr1, hr2):
            items = await _requests(client)
            assert [row["id"] for row in items] == [request_id]
            row = items[0]
            assert row["status"] == "queued"
            assert row["candidateName"] == "待认领候选人"
            assert row["applicationId"] == "" and row["preferredSlots"] == []
            assert (await client.get(f"{API}/interview-requests/{request_id}")).status_code == 404
            assert row["focusLabels"] == [] and row["focusEvidenceIds"] == []
            assert row["internalNote"] == "" and row["feedback"] == ""
            assert INTERNAL not in json.dumps(row, ensure_ascii=False)
            assert (await client.get(f"{API}/applications/{aid}")).status_code == 404
            assert (
                await client.post(f"{API}/applications/{aid}/resume-download")
            ).status_code == 404

        version = created["version"]
        claimed = await _act_ok(hr1, request_id, version, "claim")
        assert claimed["status"] == "claimed"
        assert claimed["assigneeHrId"] == str(hr1_id)
        assert claimed["claimedAt"] is not None
        assert (await hr1.get(f"{API}/applications/{aid}")).status_code == 200
        version = claimed["version"]

        # Mismatched HR cannot view or act on another HR's claimed request.
        assert await _requests(hr2) == []
        assert (await hr2.get(f"{API}/interview-requests/{request_id}")).status_code == 404
        assert (await hr2.get(f"{API}/applications/{aid}")).status_code == 404
        invite_body = {"startsAt": _slot(3).isoformat(), "location": "会议室"}
        for action, extra in (
            ("release", {}),
            ("ask_update", {"feedback": "越权"}),
            ("invite", invite_body),
            ("reassign", {"hrId": str(hr2_id)}),
        ):
            assert (await _act(hr2, request_id, version, action, **extra)).status_code == 404
        assert (await _act(hr2, request_id, version, "claim")).status_code == 409

        released = await _act_ok(hr1, request_id, version, "release")
        assert released is None
        released = (await _requests(hr1))[0]
        assert released["status"] == "queued" and released["assigneeHrId"] is None
        assert released["claimedAt"] is None
        assert (await hr1.get(f"{API}/applications/{aid}")).status_code == 404
        version = released["version"]

        claimed = await _act_ok(hr1, request_id, version, "claim")
        reassigned = await _act_ok(
            hr1, request_id, claimed["version"], "reassign", hrId=str(hr2_id)
        )
        assert reassigned is None  # The sender loses visibility immediately.
        reassigned = (await _requests(hr2))[0]
        assert reassigned["status"] == "claimed"
        assert reassigned["assigneeHrId"] == str(hr2_id)
        assert (await hr1.get(f"{API}/applications/{aid}")).status_code == 404
        assert (await hr2.get(f"{API}/applications/{aid}")).status_code == 200
        version = reassigned["version"]

        invalid_target = await _act(
            hr2, request_id, version, "reassign", hrId=str(reviewer_id)
        )
        assert invalid_target.status_code == 422

        asked = await _act_ok(
            hr2, request_id, version, "ask_update", feedback=FEEDBACK
        )
        assert asked["status"] == "needs_update" and asked["feedback"] == FEEDBACK
        assert (await _stats(hr2))["pendingSchedule"] == 0
        version = asked["version"]
        assert (await _act(student, request_id, version, "update")).status_code in (403, 404)
        assert (await _act(hr2, request_id, version, "update")).status_code in (403, 404)

        updated = await _act_ok(
            reviewer, request_id, version, "update",
            preferredSlots=[" 下周一 9:00 "], feedback="已补充作品链接",
        )
        assert updated["status"] == "claimed"
        assert updated["assigneeHrId"] == str(hr2_id)
        assert updated["preferredSlots"] == ["下周一 9:00"]
        assert updated["feedback"] == "已补充作品链接"
        version = updated["version"]

        asked_again = await _act_ok(
            hr2, request_id, version, "ask_update", feedback="仍需补充"
        )
        version = asked_again["version"]

        # Deactivated HR is denied immediately; reviewer update falls back to queue.
        await _deactivate(factory, UUID(job["enterpriseId"]), hr2_id, MembershipRole.HR)
        assert (await hr2.get(f"{API}/interview-requests")).status_code == 401
        assert (await hr2.get(f"{API}/applications/{aid}")).status_code == 401
        assert (await _act(hr2, request_id, version, "update")).status_code == 401

        fallback = await _act_ok(
            reviewer, request_id, version, "update", feedback="HR 已停用"
        )
        assert fallback["status"] == "queued"
        assert fallback["assigneeHrId"] is None and fallback["claimedAt"] is None
        version = fallback["version"]

        reclaimed = await _act_ok(hr1, request_id, version, "claim")
        assert reclaimed["status"] == "claimed"
        assert reclaimed["assigneeHrId"] == str(hr1_id)

        # Still no candidate visibility before an official invite.
        assert await _requests(student) == []
        student_app = (await student.get(f"{API}/applications/{aid}")).json()["data"]
        assert student_app["appointments"] == []
        dumped = json.dumps(student_app, ensure_ascii=False)
        assert INTERNAL not in dumped and FEEDBACK not in dumped and "handoff" not in dumped
        notices = (await student.get(f"{API}/notifications")).json()["data"]["items"]
        assert all(not row["type"].startswith("team_") for row in notices)
        assert INTERNAL not in json.dumps(notices, ensure_ascii=False)
    finally:
        clients = [reviewer, student, outsider]
        clients.extend(c for c in (hr1, hr2) if c is not None)
        await close(*clients)


async def test_invite_reschedule_confirm_scoring_result_and_candidate_projection(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, _reviewer_id, student, outsider, job, rid, factory = await _prepare(
        jobs_db, tmp_path, monkeypatch
    )
    hr = None
    try:
        requirement_id, _ = await _focus(student, rid)
        hr = await _hr_member(jobs_db[0], factory, job, "flow-hr@example.com")
        app = await _submit(student, rid, legacy_factory=factory)
        aid = app["id"]
        opened = await _open(reviewer, aid)
        created = await _create_ok(
            reviewer, aid, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], internalNote=INTERNAL, urgent=True,
        )
        request_id = created["id"]
        version = created["version"]
        action_url = f"{API}/interview-requests/{request_id}/actions"

        # Before official invite the candidate has no request or appointment.
        assert await _requests(student) == []
        assert (await student.get(f"{API}/interview-requests/{request_id}")).status_code == 404

        # Invite validation.
        naive = datetime(2026, 12, 20, 10, tzinfo=UTC).replace(tzinfo=None).isoformat()
        for bad in (
            {"version": version, "action": "invite", "startsAt": naive, "location": "会议室"},
            {"version": version, "action": "invite", "startsAt": _slot(3).isoformat()},
            {"version": version, "action": "invite",
             "startsAt": _slot(3).isoformat(), "location": "   "},
        ):
            assert (await hr.post(action_url, json=bad)).status_code == 422
        past = await _act(
            hr, request_id, version, "invite",
            startsAt=(datetime.now(UTC) - timedelta(hours=1)).isoformat(),
            location="会议室",
        )
        assert past.status_code == 409

        start1 = _slot(3)
        invited = await _act_ok(
            hr, request_id, version, "invite",
            startsAt=start1.isoformat(), location="  线上   会议室 A ",
            candidateMessage="请准时参加",
        )
        assert invited["status"] == "invited"
        assert invited["invitedAt"] is not None and invited["confirmedAt"] is None
        assert invited["location"] == "线上 会议室 A"
        assert (
            datetime.fromisoformat(invited["startsAt"].replace("Z", "+00:00")) == start1
        )
        assert invited["candidateMessage"] == "请准时参加"
        version = invited["version"]

        # Candidate sees only the public projection after an official invite.
        public_rows = await _requests(student)
        assert [row["id"] for row in public_rows] == [request_id]
        public = public_rows[0]
        assert public["status"] == "invited"
        assert public["startsAt"] is not None and public["location"] == "线上 会议室 A"
        assert public["candidateMessage"] == "请准时参加"
        assert ENTERPRISE_ONLY.isdisjoint(public)
        public_dumped = json.dumps(public, ensure_ascii=False)
        assert INTERNAL not in public_dumped and "handoff" not in public_dumped
        public_detail = (await student.get(
            f"{API}/interview-requests/{request_id}"
        )).json()["data"]
        assert ENTERPRISE_ONLY.isdisjoint(public_detail)
        assert INTERNAL not in json.dumps(public_detail, ensure_ascii=False)

        app_view = (await student.get(f"{API}/applications/{aid}")).json()["data"]
        assert len(app_view["appointments"]) == 1
        assert app_view["appointments"][0]["status"] == "pending"
        assert not any(
            event["type"].startswith(("team_", "handoff", "revoked"))
            for event in app_view["events"]
        )
        assert INTERNAL not in json.dumps(app_view, ensure_ascii=False)
        notices = (await student.get(f"{API}/notifications")).json()["data"]["items"]
        assert any(row["type"].startswith("scheduled:") for row in notices)
        assert all(not row["type"].startswith("team_") for row in notices)
        assert INTERNAL not in json.dumps(notices, ensure_ascii=False)

        # Confirm only by the owning candidate; staff/outsider deny.
        assert (await _act(hr, request_id, version, "confirm")).status_code in (403, 404)
        assert (await _act(outsider, request_id, version, "confirm")).status_code in (403, 404)
        confirmed = await _act_ok(student, request_id, version, "confirm")
        assert confirmed["status"] == "confirmed" and confirmed["confirmedAt"] is not None
        assert (
            await _act(student, request_id, confirmed["version"], "confirm")
        ).status_code == 409
        version = confirmed["version"]

        # Staff reschedules a confirmed request, candidate reschedules an invited one.
        staff_resched = await _act_ok(
            hr, request_id, version, "reschedule",
            preferredSlots=["周五 15:00"], candidateMessage="改期",
        )
        assert staff_resched["status"] == "reschedule"
        assert staff_resched["confirmedAt"] is None
        assert staff_resched["preferredSlots"] == ["周五 15:00"]
        cancelled_view = (await student.get(
            f"{API}/applications/{aid}"
        )).json()["data"]["appointments"][0]
        assert cancelled_view["status"] == "cancelled"
        assert cancelled_view["startsAt"] == "" and cancelled_view["location"] == ""

        start2 = _slot(4)
        reinvited = await _act_ok(
            hr, request_id, staff_resched["version"], "invite",
            startsAt=start2.isoformat(), location="线下 302",
            candidateMessage="改期后请准时",
        )
        assert reinvited["status"] == "invited"
        candidate_resched = await _act_ok(
            student, request_id, reinvited["version"], "reschedule",
            preferredSlots=[" 周六   11:00 "],
        )
        assert candidate_resched["status"] == "reschedule"
        assert "preferredSlots" not in candidate_resched
        assert (await _requests(hr))[0]["preferredSlots"] == ["周六 11:00"]

        start3 = _slot(5)
        reinvited = await _act_ok(
            hr, request_id, candidate_resched["version"], "invite",
            startsAt=start3.isoformat(), location="线上 会议室 B",
        )
        confirmed = await _act_ok(student, request_id, reinvited["version"], "confirm")
        version = confirmed["version"]

        # Reviewer cannot score before the slot start or from another role.
        scores = [88, 76, 72, 90]
        early = await _act(reviewer, request_id, version, "score", scores=scores, submit=True)
        assert early.status_code == 409 and "开始" in early.json()["message"]
        assert (
            await _act(hr, request_id, version, "score", scores=scores, submit=False)
        ).status_code == 404
        assert (
            await _act(student, request_id, version, "score", scores=scores, submit=False)
        ).status_code in (403, 404)

        # Advance synthetic time past the slot start.
        await _set_slot_start(factory, aid, datetime.now(UTC) - timedelta(minutes=5))
        draft = await _act_ok(
            reviewer, request_id, version, "score",
            scores=[85, None, 70, 60], submit=False,
        )
        assert draft["status"] == "confirmed"
        assert draft["scores"] == [85, None, 70, 60]
        incomplete_submit = await _act(
            reviewer, request_id, draft["version"], "score",
            scores=[85, None, 70, 60], submit=True,
        )
        assert incomplete_submit.status_code == 422
        submitted = await _act_ok(
            reviewer, request_id, draft["version"], "score",
            scores=scores, submit=True,
        )
        assert submitted["status"] == "completed" and submitted["scores"] == scores
        version = submitted["version"]
        assert (
            await _act(reviewer, request_id, version, "score",
                        scores=[1, 2, 3, 4], submit=True)
        ).status_code == 409

        # Candidate never receives scores or internal fields after completion.
        completed_public = (await _requests(student))[0]
        assert completed_public["status"] == "completed"
        assert ENTERPRISE_ONLY.isdisjoint(completed_public)
        assert INTERNAL not in json.dumps(completed_public, ensure_ascii=False)
        candidate_app = (await student.get(f"{API}/applications/{aid}")).json()["data"]
        assert all("scores" not in row for row in candidate_app["appointments"])
        assert INTERNAL not in json.dumps(candidate_app, ensure_ascii=False)

        # Only HR confirms the final result, once, with an explicit valid decision.
        result_url = f"{API}/applications/{aid}/result"
        final_body = {"version": version, "kind": "passed", "confirmed": True}
        assert (await reviewer.post(result_url, json=final_body)).status_code == 404
        assert (await student.post(result_url, json=final_body)).status_code == 404
        assert (
            await hr.post(result_url, json={
                "version": version, "kind": "closed_without_interview", "confirmed": True
            })
        ).status_code == 409
        assert (
            await hr.post(result_url, json={
                "version": version - 1, "kind": "passed", "confirmed": True
            })
        ).status_code == 409
        final = await hr.post(result_url, json=final_body)
        assert final.status_code == 200, final.text
        final_data = final.json()["data"]
        assert final_data["finalResult"]["kind"] == "passed"
        assert final_data["version"] == version + 1
        assert (
            await hr.post(result_url, json={
                "version": final_data["version"], "kind": "passed", "confirmed": True
            })
        ).status_code == 409

        # No new round/request after the final result.
        after_final = await _create(
            reviewer, aid, final_data["version"],
            roundNumber=2, focusEvidenceIds=[requirement_id],
        )
        assert after_final.status_code == 409

        final_view = (await student.get(f"{API}/applications/{aid}")).json()["data"]
        assert final_view["finalResult"]["kind"] == "passed"
        assert all("scores" not in row for row in final_view["appointments"])
        final_notices = (await student.get(f"{API}/notifications")).json()["data"]["items"]
        result_notices = [row for row in final_notices if row["type"] == "final_result"]
        assert len(result_notices) == 1
        assert "passed" not in json.dumps(result_notices, ensure_ascii=False)
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)


async def test_scoped_stats_median_first_pass_and_24h_overdue(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, reviewer_id, student, outsider, job, rid, factory = await _prepare(
        jobs_db, tmp_path, monkeypatch
    )
    hr1 = hr2 = None
    try:
        requirement_id, _ = await _focus(student, rid)
        hr1 = await _hr_member(jobs_db[0], factory, job, "stats-hr1@example.com")
        hr2 = await _hr_member(jobs_db[0], factory, job, "stats-hr2@example.com")
        hr1_id = await _user_id(hr1)

        # Request A: explicit HR, invited, candidate reschedule, re-invite, confirm.
        app_a = await _submit(student, rid, legacy_factory=factory)
        aid_a = app_a["id"]
        opened = await _open(reviewer, aid_a)
        req_a = await _create_ok(
            reviewer, aid_a, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], hrId=str(hr1_id),
        )
        assert req_a["status"] == "claimed" and req_a["assigneeHrId"] == str(hr1_id)
        assert (await _stats(hr1))["pendingSchedule"] == 1
        assert (await _stats(hr2))["pendingSchedule"] == 0
        invite_a = await _act_ok(
            hr1, req_a["id"], req_a["version"], "invite",
            startsAt=_slot(3).isoformat(), location="A 室",
        )
        assert (await _stats(hr1))["pendingSchedule"] == 0
        resched_a = await _act_ok(student, req_a["id"], invite_a["version"], "reschedule")
        assert (await _stats(hr1))["pendingSchedule"] == 1
        reinvite_a = await _act_ok(
            hr1, req_a["id"], resched_a["version"], "invite",
            startsAt=_slot(3).isoformat(), location="A 室",
        )
        await _act_ok(student, req_a["id"], reinvite_a["version"], "confirm")

        # Request B: second application on an assigned job, queued with two HRs.
        scope = await source_scope(factory, job["id"], str(rid))
        seeded = await seed_owned_applications(factory, scope, count=1, statuses=["viewed"])
        aid_b, job_b = seeded[0]["application_id"], UUID(seeded[0]["job_id"])
        async with factory() as session:
            job_row = await session.get(Job, job_b)
            job_row.reviewer_id = reviewer_id
            await session.commit()
        req_b = await _create_ok(reviewer, aid_b, 1)
        assert req_b["status"] == "queued" and req_b["assigneeHrId"] is None

        now = datetime.now(UTC)
        base_a = now - timedelta(hours=2)
        await _update_request(
            factory, req_a["id"],
            created_at=base_a,
            claimed_at=base_a + timedelta(minutes=10),
            invited_at=base_a + timedelta(minutes=30),
            confirmed_at=base_a + timedelta(minutes=45),
        )
        await _update_request(
            factory, req_b["id"],
            created_at=now - timedelta(hours=3),
            updated_at=now - timedelta(hours=25),
        )

        # HR1 sees own claimed + all queued; HR2 sees only queued; overdue is 24h+.
        hr1_list = await _requests(hr1)
        by_id = {row["id"]: row for row in hr1_list}
        assert set(by_id) == {req_a["id"], req_b["id"]}
        assert by_id[req_a["id"]]["overdue"] is False
        assert by_id[req_b["id"]]["overdue"] is True
        assert [row["id"] for row in await _requests(hr2)] == [req_b["id"]]
        assert (await _requests(hr2))[0]["overdue"] is True

        stats_response = await hr1.get(f"{API}/interview-requests/stats")
        assert stats_response.status_code == 200
        assert "no-store" in stats_response.headers["cache-control"]
        assert stats_response.json()["data"] == {
            "total": 2,
            "queued": 1,
            "pendingSchedule": 1,
            "overdue": 1,
            "medianClaimMinutes": 10.0,
            "medianInviteMinutes": 30.0,
            "confirmed": 1,
            "firstPass": 0,
        }
        assert await _stats(hr2) == {
            "total": 1,
            "queued": 1,
            "pendingSchedule": 1,
            "overdue": 1,
            "medianClaimMinutes": None,
            "medianInviteMinutes": None,
            "confirmed": 0,
            "firstPass": 0,
        }
        for client in (reviewer, student):
            assert (await client.get(f"{API}/interview-requests/stats")).status_code == 403

        # HR1 claims B; overdue clears; candidate confirms with no reschedule/ask update.
        claimed_b = await _act_ok(hr1, req_b["id"], req_b["version"], "claim")
        assert claimed_b["status"] == "claimed"
        assert (await _stats(hr1))["overdue"] == 0
        invite_b = await _act_ok(
            hr1, req_b["id"], claimed_b["version"], "invite",
            startsAt=_slot(8).isoformat(), location="B 室",
        )
        await _act_ok(student, req_b["id"], invite_b["version"], "confirm")
        assert await _stats(hr2) == {
            "total": 0,
            "queued": 0,
            "pendingSchedule": 0,
            "overdue": 0,
            "medianClaimMinutes": None,
            "medianInviteMinutes": None,
            "confirmed": 0,
            "firstPass": 0,
        }

        base_b = now - timedelta(hours=1)
        await _update_request(
            factory, req_b["id"],
            created_at=base_b,
            claimed_at=base_b + timedelta(minutes=5),
            invited_at=base_b + timedelta(minutes=15),
            confirmed_at=base_b + timedelta(minutes=20),
        )
        assert await _stats(hr1) == {
            "total": 2,
            "queued": 0,
            "pendingSchedule": 0,
            "overdue": 0,
            "medianClaimMinutes": 7.5,
            "medianInviteMinutes": 22.5,
            "confirmed": 2,
            "firstPass": 1,
        }
    finally:
        clients = [reviewer, student, outsider]
        clients.extend(c for c in (hr1, hr2) if c is not None)
        await close(*clients)


async def test_withdraw_at_multiple_points_and_membership_revocation(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, reviewer_id, student, outsider, job, rid, factory = await _prepare(
        jobs_db, tmp_path, monkeypatch
    )
    hr1 = hr2 = None
    try:
        requirement_id, _ = await _focus(student, rid)
        hr1 = await _hr_member(jobs_db[0], factory, job, "withdraw-hr1@example.com")
        hr2 = await _hr_member(jobs_db[0], factory, job, "withdraw-hr2@example.com")
        hr1_id = await _user_id(hr1)
        enterprise_id = UUID(job["enterpriseId"])

        # 1. Withdraw while queued (before any invite).
        app1 = await _submit(student, rid, legacy_factory=factory)
        aid1 = app1["id"]
        opened = await _open(reviewer, aid1)
        req1 = await _create_ok(
            reviewer, aid1, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], internalNote=INTERNAL,
        )
        assert req1["status"] == "queued"
        assert len(await _requests(hr1)) == 1 and len(await _requests(hr2)) == 1
        assert (await student.post(f"{API}/applications/{aid1}/withdraw")).status_code == 200
        assert await _requests(student) == []
        assert await _requests(reviewer) == []
        assert await _requests(hr1) == [] and await _requests(hr2) == []
        for client in (reviewer, hr1, hr2):
            assert (
                await client.get(f"{API}/applications/{aid1}")
            ).status_code == 404
            assert (
                await client.get(f"{API}/interview-requests/{req1['id']}")
            ).status_code in (403, 404)
        assert (
            await _act(hr1, req1["id"], req1["version"], "claim")
        ).status_code in (403, 404)
        detail1 = (await student.get(f"{API}/applications/{aid1}")).json()["data"]
        assert detail1["status"] == "withdrawn" and detail1["appointments"] == []
        assert INTERNAL not in json.dumps(detail1, ensure_ascii=False)
        assert "handoff" not in json.dumps(detail1, ensure_ascii=False)

        # 2. Withdraw after official invite: the held slot is cancelled and hidden.
        app2 = await _submit(student, rid, legacy_factory=factory)
        aid2 = app2["id"]
        opened = await _open(reviewer, aid2)
        req2 = await _create_ok(
            reviewer, aid2, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], hrId=str(hr1_id),
        )
        invited2 = await _act_ok(
            hr1, req2["id"], req2["version"], "invite",
            startsAt=_slot(3).isoformat(), location="泄露场地 9F",
        )
        assert invited2["status"] == "invited"
        assert len(await _requests(student)) == 1
        assert (await student.post(f"{API}/applications/{aid2}/withdraw")).status_code == 200
        assert await _requests(student) == []
        assert await _requests(reviewer) == [] and await _requests(hr1) == []
        assert (
            await _act(hr1, req2["id"], invited2["version"], "invite",
                        startsAt=_slot(4).isoformat(), location="新场地")
        ).status_code in (403, 404)
        assert (
            await _act(reviewer, req2["id"], invited2["version"], "reschedule")
        ).status_code in (403, 404)
        detail2 = (await student.get(f"{API}/applications/{aid2}")).json()["data"]
        appointment2 = detail2["appointments"][0]
        assert appointment2["status"] == "cancelled"
        assert appointment2["startsAt"] == "" and appointment2["location"] == ""
        dumped2 = json.dumps(detail2, ensure_ascii=False)
        assert "泄露场地" not in dumped2 and INTERNAL not in dumped2
        assert "handoff" not in dumped2

        # 3. Withdraw after candidate confirmation.
        app3 = await _submit(student, rid, legacy_factory=factory)
        aid3 = app3["id"]
        opened = await _open(reviewer, aid3)
        req3 = await _create_ok(
            reviewer, aid3, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], hrId=str(hr1_id),
        )
        invited3 = await _act_ok(
            hr1, req3["id"], req3["version"], "invite",
            startsAt=_slot(5).isoformat(), location="确认后场地",
        )
        confirmed3 = await _act_ok(
            student, req3["id"], invited3["version"], "confirm"
        )
        assert confirmed3["status"] == "confirmed"
        assert (await student.post(f"{API}/applications/{aid3}/withdraw")).status_code == 200
        assert await _requests(student) == []
        assert await _requests(reviewer) == [] and await _requests(hr1) == []
        assert (
            await _act(reviewer, req3["id"], confirmed3["version"], "score",
                        scores=[80, 80, 80, 80], submit=False)
        ).status_code in (403, 404)
        assert (
            await hr1.post(
                f"{API}/applications/{aid3}/result",
                json={
                    "version": confirmed3["version"],
                    "kind": "closed_without_interview",
                    "confirmed": True,
                },
            )
        ).status_code in (403, 404)
        detail3 = (await student.get(f"{API}/applications/{aid3}")).json()["data"]
        assert detail3["appointments"][0]["status"] == "cancelled"
        assert "确认后场地" not in json.dumps(detail3, ensure_ascii=False)
        assert await _stats(hr1) == {
            "total": 0,
            "queued": 0,
            "pendingSchedule": 0,
            "overdue": 0,
            "medianClaimMinutes": None,
            "medianInviteMinutes": None,
            "confirmed": 0,
            "firstPass": 0,
        }

        # 4. Reviewer and HR membership revocation deny immediately; candidate stays valid.
        app4 = await _submit(student, rid, legacy_factory=factory)
        aid4 = app4["id"]
        opened = await _open(reviewer, aid4)
        req4 = await _create_ok(
            reviewer, aid4, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], hrId=str(hr1_id),
        )
        invited4 = await _act_ok(
            hr1, req4["id"], req4["version"], "invite",
            startsAt=_slot(6).isoformat(), location="权限场地",
        )
        assert len(await _requests(student)) == 1

        await _deactivate(
            factory, enterprise_id, reviewer_id, MembershipRole.REVIEWER
        )
        assert (await reviewer.get(f"{API}/interview-requests")).status_code == 401
        assert (
            await reviewer.get(f"{API}/applications/{aid4}")
        ).status_code == 401
        assert (
            await _create(
                reviewer, aid4, invited4["version"],
                focusEvidenceIds=[requirement_id],
            )
        ).status_code == 401

        confirmed4 = await _act_ok(
            student, req4["id"], invited4["version"], "confirm"
        )
        assert confirmed4["status"] == "confirmed"

        await _deactivate(factory, enterprise_id, hr1_id, MembershipRole.HR)
        assert (await hr1.get(f"{API}/interview-requests")).status_code == 401
        assert (await hr1.get(f"{API}/interview-requests/stats")).status_code == 401
        assert (
            await hr1.get(f"{API}/interview-requests/{req4['id']}")
        ).status_code == 401
        assert (await hr1.get(f"{API}/applications/{aid4}")).status_code == 401
        assert (
            await _act(hr1, req4["id"], confirmed4["version"], "cancel")
        ).status_code == 401
        assert await _requests(hr2) == []
        assert len(await _requests(student)) == 1
    finally:
        clients = [reviewer, student, outsider]
        clients.extend(c for c in (hr1, hr2) if c is not None)
        await close(*clients)


async def test_legacy_schedule_score_and_interview_reply_are_obsolete(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, _reviewer_id, student, outsider, job, rid, factory = await _prepare(
        jobs_db, tmp_path, monkeypatch
    )
    hr = None
    try:
        requirement_id, _ = await _focus(student, rid)
        hr = await _hr_member(jobs_db[0], factory, job, "legacy-hr@example.com")
        app = await _submit(student, rid, legacy_factory=factory)
        aid = app["id"]
        opened = await _open(reviewer, aid)
        created = await _create_ok(
            reviewer, aid, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id],
        )
        version = created["version"]

        legacy_schedule = await hr.put(
            f"{API}/applications/{aid}/rounds/1",
            json={
                "version": version,
                "startsAt": _slot(3).isoformat(),
                "location": "旧流程场地",
            },
        )
        assert legacy_schedule.status_code in (404, 409), legacy_schedule.text
        legacy_score = await hr.put(
            f"{API}/applications/{aid}/rounds/1/scores",
            json={"version": version, "scores": [70, 70, 70, 70], "submit": True},
        )
        assert legacy_score.status_code in (404, 409), legacy_score.text
        legacy_reply = await hr.post(
            f"{API}/applications/{aid}/reply",
            json={"kind": "interview", "text": "旧式面试邀请"},
        )
        assert legacy_reply.status_code in (404, 409), legacy_reply.text

        detail = (await reviewer.get(
            f"{API}/interview-requests/{created['id']}"
        )).json()["data"]
        assert detail["status"] == "claimed" and detail["startsAt"] is None
        assert await _requests(student) == []
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)


async def test_legacy_default_handoff_cancel_keeps_roster_and_closed_archive(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, _reviewer_id, student, outsider, job, rid, factory = await _prepare(
        jobs_db, tmp_path, monkeypatch
    )
    hr = None
    try:
        requirement_id, _ = await _focus(student, rid)
        hr = await _hr_member(jobs_db[0], factory, job, "legacy-cancel-hr@example.com")
        app = await _submit(student, rid, legacy_factory=factory)
        aid = app["id"]
        assert app["consentVersion"] != "application-team-v3"

        opened = await _open(reviewer, aid)
        handed = await reviewer.put(
            f"{API}/applications/{aid}/handoff",
            json={"version": opened["workflowVersion"], "transferred": True},
        )
        assert handed.status_code == 200, handed.text
        handed_view = handed.json()["data"]
        assert handed_view["transferredToHr"] is True
        version = handed_view["workflowVersion"]

        created = await _create_ok(
            reviewer, aid, version,
            focusEvidenceIds=[requirement_id], internalNote=INTERNAL,
        )
        request_id = created["id"]
        assert created["status"] == "claimed"

        location = "保密面试场地 9F"
        invited = await _act_ok(
            hr, request_id, created["version"], "invite",
            startsAt=_slot(3).isoformat(), location=location,
            candidateMessage="请按时参加",
        )
        assert invited["status"] == "invited"
        cancelled = await _act_ok(hr, request_id, invited["version"], "cancel")
        assert cancelled["status"] == "cancelled"

        # Cancelling the round keeps the HR roster and recruitment list visible.
        roster = await hr.get(f"{API}/jobs/{job['id']}/applications")
        assert roster.status_code == 200, roster.text
        assert aid in [row["id"] for row in roster.json()["data"]["items"]]
        recruitment = await hr.get(f"{API}/recruitment")
        assert recruitment.status_code == 200, recruitment.text
        assert aid in [
            row["applicationId"] for row in recruitment.json()["data"]["items"]
        ]
        hr_rows = await _requests(hr)
        assert [row["id"] for row in hr_rows] == [request_id]
        assert hr_rows[0]["status"] == "cancelled"
        assert (await hr.get(f"{API}/interview-requests/{request_id}")).status_code == 200

        # The candidate sees a cancellation with no time, location or internal data.
        student_rows = await _requests(student)
        assert [row["id"] for row in student_rows] == [request_id]
        public = student_rows[0]
        assert public["status"] == "cancelled"
        assert public["startsAt"] is None and public["location"] is None
        assert ENTERPRISE_ONLY.isdisjoint(public)
        public_dump = json.dumps(public, ensure_ascii=False)
        assert location not in public_dump and INTERNAL not in public_dump
        app_view = (await student.get(f"{API}/applications/{aid}")).json()["data"]
        appointment = app_view["appointments"][0]
        assert appointment["status"] == "cancelled"
        assert appointment["startsAt"] == "" and appointment["location"] == ""
        app_dump = json.dumps(app_view, ensure_ascii=False)
        assert location not in app_dump and INTERNAL not in app_dump

        # HR confirms closed_without_interview with the latest version, then archives.
        result_url = f"{API}/applications/{aid}/result"
        latest = cancelled["version"]
        stale_result = await hr.post(
            result_url,
            json={
                "version": invited["version"],
                "kind": "closed_without_interview",
                "confirmed": True,
            },
        )
        assert stale_result.status_code == 409
        result_response = await hr.post(
            result_url,
            json={
                "version": latest,
                "kind": "closed_without_interview",
                "confirmed": True,
            },
        )
        assert result_response.status_code == 200, result_response.text
        result = result_response.json()["data"]
        assert result["finalResult"]["kind"] == "closed_without_interview"
        assert result["rounds"][0]["status"] == "cancelled"
        assert result["rounds"][0]["location"] == ""
        assert result["version"] == latest + 1
        stale_archive = await hr.post(
            f"{API}/applications/{aid}/archive", json={"version": latest}
        )
        assert stale_archive.status_code == 409
        archive_response = await hr.post(
            f"{API}/applications/{aid}/archive", json={"version": result["version"]}
        )
        assert archive_response.status_code == 200, archive_response.text
        archived = archive_response.json()["data"]
        assert archived["archived"] is True
        assert archived["finalResult"]["kind"] == "closed_without_interview"
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)


async def test_hr_reschedule_notices_and_withdraw_revokes_hr_access(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, _reviewer_id, student, outsider, job, rid, factory = await _prepare(
        jobs_db, tmp_path, monkeypatch
    )
    hr = None
    try:
        requirement_id, _ = await _focus(student, rid)
        hr = await _hr_member(jobs_db[0], factory, job, "resched-notice-hr@example.com")
        app = await _submit(student, rid, legacy_factory=factory)
        aid = app["id"]
        opened = await _open(reviewer, aid)
        created = await _create_ok(
            reviewer, aid, opened["workflowVersion"],
            focusEvidenceIds=[requirement_id], internalNote=INTERNAL,
        )
        request_id, version = created["id"], created["version"]

        async def scheduled_notices():
            response = await student.get(f"{API}/notifications")
            assert response.status_code == 200, response.text
            return response.json()["data"]["items"]

        def scheduled_ids(items):
            return {row["id"] for row in items if row["type"].startswith("scheduled:")}

        async def assert_new_scheduled(before_items):
            after_items = await scheduled_notices()
            before = scheduled_ids(before_items)
            added = [row for row in after_items if row["id"] not in before]
            scheduled_added = [
                row for row in added if row["type"].startswith("scheduled:")
            ]
            assert len(scheduled_added) == 1, added
            notice = scheduled_added[0]
            assert notice["type"].startswith("scheduled:")
            assert notice["accessible"] is True
            dumped = json.dumps(after_items, ensure_ascii=False)
            assert INTERNAL not in dumped and FEEDBACK not in dumped
            assert "internalNote" not in dumped and "feedback" not in dumped
            assert all(not row["type"].startswith("team_") for row in after_items)
            assert all(ENTERPRISE_ONLY.isdisjoint(row) for row in after_items)
            target_response = await student.get(
                f"{API}/notifications/{notice['id']}/target"
            )
            assert target_response.status_code == 200, target_response.text
            target = target_response.json()["data"]
            assert target["href"] == f"/applications#application-{aid}"
            assert INTERNAL not in json.dumps(target, ensure_ascii=False)
            assert (
                await outsider.get(f"{API}/notifications/{notice['id']}/target")
            ).status_code == 403
            return after_items

        # HR reschedules while the invitation is awaiting confirmation.
        invited = await _act_ok(
            hr, request_id, version, "invite",
            startsAt=_slot(3).isoformat(), location="待确认场地 8F",
            candidateMessage="首次邀请",
        )
        assert invited["status"] == "invited"
        version = invited["version"]
        before = await scheduled_notices()
        resched_invited = await _act_ok(
            hr, request_id, version, "reschedule",
            preferredSlots=["周五 15:00"], candidateMessage="待确认改期",
        )
        assert resched_invited["status"] == "reschedule"
        version = resched_invited["version"]
        await assert_new_scheduled(before)

        # HR reschedules again after the candidate has confirmed.
        reinvited = await _act_ok(
            hr, request_id, version, "invite",
            startsAt=_slot(4).isoformat(), location="已确认场地 7F",
        )
        assert reinvited["status"] == "invited"
        confirmed = await _act_ok(student, request_id, reinvited["version"], "confirm")
        assert confirmed["status"] == "confirmed"
        before_resched = await scheduled_notices()
        resched_confirmed = await _act_ok(
            hr, request_id, confirmed["version"], "reschedule",
            preferredSlots=["周六 11:00"], candidateMessage="已确认改期",
        )
        assert resched_confirmed["status"] == "reschedule"
        version = resched_confirmed["version"]
        await assert_new_scheduled(before_resched)

        # A candidate reschedule creates no new candidate notification of its own.
        reinvited = await _act_ok(
            hr, request_id, version, "invite",
            startsAt=_slot(5).isoformat(), location="学生改期场地 6F",
        )
        assert reinvited["status"] == "invited"
        before_student = await scheduled_notices()
        student_resched = await _act_ok(
            student, request_id, reinvited["version"], "reschedule",
            preferredSlots=["周日 10:00"],
        )
        assert student_resched["status"] == "reschedule"
        after_student = await scheduled_notices()
        assert {row["id"] for row in after_student} == {
            row["id"] for row in before_student
        }
        assert scheduled_ids(after_student) == scheduled_ids(before_student)
        assert INTERNAL not in json.dumps(after_student, ensure_ascii=False)

        # HR access remains until the candidate withdraws the application consent.
        assert [row["id"] for row in await _requests(hr)] == [request_id]
        assert (await hr.get(f"{API}/interview-requests/{request_id}")).status_code == 200
        assert (await hr.get(f"{API}/applications/{aid}")).status_code == 200
        roster = await hr.get(f"{API}/jobs/{job['id']}/applications")
        assert roster.status_code == 200, roster.text
        assert aid in [row["id"] for row in roster.json()["data"]["items"]]

        withdrawn = await student.post(f"{API}/applications/{aid}/withdraw")
        assert withdrawn.status_code == 200, withdrawn.text
        assert await _requests(hr) == []
        assert await _requests(student) == []
        assert (await hr.get(f"{API}/applications/{aid}")).status_code == 404
        assert (
            await hr.get(f"{API}/interview-requests/{request_id}")
        ).status_code in (403, 404)
        roster = await hr.get(f"{API}/jobs/{job['id']}/applications")
        assert roster.status_code == 200, roster.text
        assert aid not in [row["id"] for row in roster.json()["data"]["items"]]
    finally:
        clients = [reviewer, student, outsider]
        if hr is not None:
            clients.append(hr)
        await close(*clients)
