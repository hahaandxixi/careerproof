"""Focused integration tests for meeting-team reassignment, HR return and slot history."""

from __future__ import annotations

import json
from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import select

from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership
from app.models.recruitment import HiringRound, Job
from app.models.scheduling import SchedulingRequest, SchedulingRequestEvent
from app.tests.test_applications_api import close
from app.tests.test_hr_team_v3 import parse_time
from app.tests.test_interview_requests import (
    API,
    INTERNAL,
    _act,
    _act_ok,
    _create_ok,
    _focus,
    _open,
    _prepare,
    _requests,
    _set_slot_start,
    _slot,
    _submit,
    _user_id,
)
from app.tests.test_jobs_api import login_as_test_admin, seed_member
from app.tests.test_recruitment_v3 import _hr_member
from app.tests.test_workspace_roles import scope


async def _previous_events(factory, request_id):
    async with factory() as session:
        events = (await session.scalars(select(SchedulingRequestEvent).where(
            SchedulingRequestEvent.request_id == UUID(request_id),
            SchedulingRequestEvent.action == "previous_slot",
        ))).all()
    return sorted((parse_time(e.details["startsAt"]), e.details["location"],
                   e.details["durationMin"], e.details["format"]) for e in events)


async def _ready(jobs_db, tmp_path, monkeypatch, email):
    reviewer, _mid, student, outsider, job, rid, factory = await _prepare(
        jobs_db, tmp_path, monkeypatch
    )
    hr = await _hr_member(jobs_db[0], factory, job, email)
    requirement_id, _ = await _focus(student, rid)
    aid = (await _submit(student, rid, legacy_factory=factory))["id"]
    opened = await _open(reviewer, aid)
    created = await _create_ok(
        reviewer, aid, opened["workflowVersion"], focusEvidenceIds=[requirement_id]
    )
    return reviewer, student, outsider, job, factory, hr, aid, created


async def test_reassignment_moves_scoring_and_clears_draft(jobs_db, tmp_path, monkeypatch):
    reviewer, student, outsider, job, factory, hr, aid, created = await _ready(
        jobs_db, tmp_path, monkeypatch, "reassign-hr@example.com"
    )
    try:
        eid = UUID(job["enterpriseId"])
        outsider_id = await _user_id(outsider)
        async with factory() as session:
            dept = (await session.get(Job, UUID(job["id"]))).department_id
            await seed_member(session, EnterpriseMembership(
                enterprise_id=eid, user_id=outsider_id, department_id=dept,
                role=MembershipRole.REVIEWER, is_active=True,
            ))
            await session.commit()
        outsider.headers.update(scope(str(eid), "reviewer"))
        request_id = created["id"]
        invited = await _act_ok(
            hr, request_id, created["version"], "invite",
            startsAt=_slot(4).isoformat(), location="会议室 A",
        )
        confirmed = await _act_ok(student, request_id, invited["version"], "confirm")
        await _set_slot_start(factory, aid, datetime.now(UTC) - timedelta(minutes=5))
        draft = await _act_ok(
            reviewer, request_id, confirmed["version"], "score",
            scores=[85, None, 70, 60], submit=False,
        )
        moved = await reviewer.post(
            f"{API}/workspace/reviews/{aid}/transfer",
            json={"reviewerId": str(outsider_id), "version": draft["version"]},
        )
        assert moved.status_code == 200, moved.text
        assert moved.json()["data"] == {"transferred": True}
        blocked = await _act(
            reviewer, request_id, draft["version"], "score",
            scores=[88, 76, 72, 90], submit=True,
        )
        assert blocked.status_code == 404 and await _requests(reviewer) == []
        async with factory() as session:
            slot = await session.scalar(select(HiringRound).where(
                HiringRound.application_id == UUID(aid), HiringRound.round_number == 1
            ))
            assert (slot.status, slot.scores, slot.assessed_by, slot.interviewer_id) == (
                "pending", None, None, outsider_id
            )
            row = await session.get(SchedulingRequest, UUID(request_id))
            assert (row.status, row.interviewer_id) == ("confirmed", outsider_id)
        new_rows = await _requests(outsider)
        assert [row["id"] for row in new_rows] == [request_id]
        submitted = await _act_ok(
            outsider, request_id, new_rows[0]["version"], "score",
            scores=[88, 76, 72, 90], submit=True,
        )
        assert (submitted["status"], submitted["scores"]) == ("completed", [88, 76, 72, 90])
    finally:
        await close(reviewer, student, outsider, hr)


async def test_deactivated_hr_claim_and_old_hr_return(jobs_db, tmp_path, monkeypatch):
    reviewer, student, outsider, job, factory, hr1, aid, created = await _ready(
        jobs_db, tmp_path, monkeypatch, "confirmed-hr1@example.com"
    )
    hr2 = None
    try:
        eid = UUID(job["enterpriseId"])
        hr2 = await _hr_member(jobs_db[0], factory, job, "confirmed-hr2@example.com")
        hr1_id, hr2_id = await _user_id(hr1), await _user_id(hr2)
        request_id, start = created["id"], _slot(6)
        invited = await _act_ok(
            hr1, request_id, created["version"], "invite",
            startsAt=start.isoformat(), location="会议室 A",
        )
        confirmed = await _act_ok(student, request_id, invited["version"], "confirm")
        items = (await student.get(f"{API}/notifications")).json()["data"]["items"]
        scheduled_before = [n for n in items if n["type"].startswith("scheduled:")]
        await login_as_test_admin(reviewer)
        reviewer.headers.update(scope(str(eid), "owner"))
        for url in (f"{API}/interview-requests", f"{API}/interview-requests/{request_id}"):
            assert (await reviewer.get(url)).status_code == 403
        assert (await _act(reviewer, request_id, confirmed["version"],
                           "claim")).status_code == 404
        team = (await reviewer.get(f"{API}/enterprises/hr-team")).json()["data"]
        owned = next(row for row in team["owned"] if row["enterpriseId"] == str(eid))
        membership_id = next(
            row["membershipId"] for row in owned["members"] if row["userId"] == str(hr1_id)
        )
        deactivated = await reviewer.post(
            f"{API}/enterprises/{eid}/hr-members/{membership_id}/deactivate", json={}
        )
        assert deactivated.status_code == 200, deactivated.text
        row = (await _requests(hr2))[0]
        assert (row["id"], row["status"]) == (request_id, "queued")
        assert row["candidateName"] == "待认领候选人" and row["applicationId"] == ""
        assert row["startsAt"] is None and row["confirmedAt"] is None
        assert row["assigneeHrId"] is None and row["internalNote"] == ""
        assert INTERNAL not in json.dumps(row, ensure_ascii=False)
        assert (await hr2.get(f"{API}/interview-requests/{request_id}")).status_code == 404
        claimed = await _act_ok(hr2, request_id, row["version"], "claim")
        assert claimed["status"] == "confirmed"
        assert claimed["confirmedAt"] == confirmed["confirmedAt"]
        assert (claimed["assigneeHrId"], claimed["location"]) == (str(hr2_id), "会议室 A")
        assert parse_time(claimed["startsAt"]) == start
        row0 = (await _requests(student))[0]
        assert (row0["status"], row0["confirmedAt"]) == ("confirmed", confirmed["confirmedAt"])
        assert parse_time(row0["startsAt"]) == start
        items = (await student.get(f"{API}/notifications")).json()["data"]["items"]
        assert [n for n in items if n["type"].startswith("scheduled:")] == scheduled_before
        # Issuing a new code does not restore the inactive HR's permissions.
        issued = await reviewer.post(f"{API}/enterprises/join-codes", json={"role": "hr"})
        assert issued.status_code == 200 and issued.json()["data"]["maxUses"] == 1
        hr1.headers.update(scope(str(eid), "hr"))
        assert (await hr1.get(f"{API}/interview-requests")).status_code == 401
        assert (await hr1.get(f"{API}/interview-requests/{request_id}")).status_code == 401
        assert (await hr1.get(f"{API}/applications/{aid}")).status_code == 401
        assert (await _act(
            hr1, request_id, claimed["version"], "invite",
            startsAt=_slot(7).isoformat(), location="另一场地",
        )).status_code == 401
        kept = (await _requests(hr2))[0]
        assert (kept["status"], kept["assigneeHrId"]) == ("confirmed", str(hr2_id))
    finally:
        await close(*([reviewer, student, outsider, hr1] + ([hr2] if hr2 else [])))


async def test_reschedule_cancel_keep_previous_slots(jobs_db, tmp_path, monkeypatch):
    reviewer, student, outsider, _job, factory, hr, _aid, created = await _ready(
        jobs_db, tmp_path, monkeypatch, "slot-history-hr@example.com"
    )
    try:
        request_id = created["id"]
        start1, start2, start3 = _slot(4), _slot(5), _slot(6)
        invited1 = await _act_ok(
            hr, request_id, created["version"], "invite",
            startsAt=start1.isoformat(), location="旧场地 101",
        )
        resched1 = await _act_ok(student, request_id, invited1["version"], "reschedule")
        invited2 = await _act_ok(
            hr, request_id, resched1["version"], "invite",
            startsAt=start2.isoformat(), location="新场地 202",
        )
        assert await _previous_events(factory, request_id) == [(start1, "旧场地 101", 45, "video")]
        confirmed2 = await _act_ok(student, request_id, invited2["version"], "confirm")
        resched2 = await _act_ok(hr, request_id, confirmed2["version"], "reschedule")
        invited3 = await _act_ok(
            hr, request_id, resched2["version"], "invite",
            startsAt=start3.isoformat(), location="新场地 303",
        )
        expected = [(start1, "旧场地 101", 45, "video"),
                    (start2, "新场地 202", 45, "video")]
        assert await _previous_events(factory, request_id) == expected
        await _act_ok(hr, request_id, invited3["version"], "cancel")
        assert await _previous_events(factory, request_id) == expected
    finally:
        await close(reviewer, student, outsider, hr)
