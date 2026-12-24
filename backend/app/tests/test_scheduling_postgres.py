"""Concurrent interview-request checks on the isolated synthetic PostgreSQL schema."""

from __future__ import annotations

import os
from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.models.audit import AuditLog
from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership, StudentProfile
from app.models.recruitment import Application, ApplicationEvent, HiringRound, Job
from app.models.scheduling import SchedulingRequest, SchedulingRequestEvent
from app.tests import test_real_matching as pg_fixtures
from app.tests.test_applications_api import close, setup
from app.tests.test_interview_receipts import live_invitation
from app.tests.test_interview_requests import _requests, _set_slot_start
from app.tests.test_jobs_api import register, seed_member
from app.tests.test_recruitment_postgres import _race
from app.tests.test_recruitment_v3 import _hr_member, _slot, _submit
from app.tests.test_z57_pagination import seed_owned_applications, source_scope

matching_db = pg_fixtures.matching_db
pytestmark = pytest.mark.skipif(
    not os.environ.get("CAREERPROOF_TEST_DATABASE_URL", "").startswith("postgresql+asyncpg://"),
    reason="Requires an explicitly selected synthetic PostgreSQL database",
)


@pytest.fixture
async def jobs_db(matching_db):
    return matching_db


def _form(version, **overrides):
    payload = {
        "version": version,
        "roundNumber": 1,
        "format": "video",
        "durationMin": 45,
        "preferredSlots": [],
        "focusEvidenceIds": [],
        "internalNote": "合成约面并发测试",
        "urgent": False,
    }
    payload.update(overrides)
    return payload


async def _user_id(client):
    response = await client.get("/api/v1/users/me")
    assert response.status_code == 200, response.text
    return response.json()["data"]["id"]


async def _open(client, application_id):
    response = await client.post(f"/api/v1/applications/{application_id}/view")
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _create_request(client, application_id, version, **overrides):
    response = await client.post(
        f"/api/v1/applications/{application_id}/interview-requests",
        json=_form(version, **overrides),
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]


async def _action(client, request_id, **payload):
    return await client.post(
        f"/api/v1/interview-requests/{request_id}/actions", json=payload
    )


@pytest.mark.parametrize("first", ["confirm", "decline", "finish_interview", "no_show"])
async def test_receipt_and_finish_races_are_serialized(jobs_db, tmp_path, monkeypatch, first):
    async with live_invitation(jobs_db, tmp_path, monkeypatch) as case:
        if first in ("finish_interview", "no_show"):
            await _set_slot_start(case.factory, case.aid, datetime.now(UTC) - timedelta(minutes=3))
        competing = {
            "confirm": "decline", "decline": "confirm",
            "finish_interview": "no_show", "no_show": "finish_interview",
        }

        async def respond(action):
            actor = {"finish_interview": case.tech, "no_show": case.hr}.get(action, case.student)
            return await _action(actor, case.rid, version=case.version, action=action)

        winner, conflict = await _race(
            monkeypatch, case.factory, lambda: respond(first),
            lambda: respond(competing[first]), table="enterprises",
        )
        assert winner.status_code == 200, winner.text
        assert conflict.status_code == 409, conflict.text
        record, = await _requests(case.hr)
        assert record["version"] == case.version + 1
        if first == "finish_interview":
            assert record["status"] == "invited"
            assert record["ratings"]["technical"]["interviewFinished"] is True
            assert record["ratings"]["hr"]["interviewFinished"] is True
            assert record["ratings"]["technical"]["scores"] is None
            assert record["ratings"]["technical"]["status"] == "pending"
            invalid = await _action(case.hr, case.rid, version=record["version"], action="no_show")
            assert invalid.status_code == 409
            submitted = await _action(
                case.tech, case.rid, version=record["version"], action="score",
                scores=[86], submit=True,
            )
            assert submitted.status_code == 200, submitted.text
            assert submitted.json()["data"]["ratings"]["technical"]["scores"] == [86]
            assert submitted.json()["data"]["ratings"]["technical"]["status"] == "submitted"
            assert (await _requests(case.hr))[0]["ratings"] == record["ratings"]
        elif first == "confirm":
            assert record["status"] == "confirmed" and record["confirmedAt"]
        else:
            assert record["status"] == "cancelled" and record["cancellationReason"] == first
            assert not record["ratings"]


@pytest.mark.parametrize("legacy", [False, True])
async def test_concurrent_claim_two_hr_single_winner(jobs_db, tmp_path, monkeypatch, legacy):
    reviewer, student, outsider, job, report_id, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False
    )
    hr_one = await _hr_member(jobs_db[0], factory, job, "claim-one@example.com")
    hr_two = await _hr_member(jobs_db[0], factory, job, "claim-two@example.com")
    try:
        hr_one_id = await _user_id(hr_one)
        application_id = await _submit(
            student, report_id, legacy_factory=factory if legacy else None
        )
        opened = await _open(reviewer, application_id)
        request = await _create_request(reviewer, application_id, opened["workflowVersion"])
        assert request["status"] == "queued"
        assert request["assigneeHrId"] is None
        body = {"version": request["version"], "action": "claim"}

        winner, conflict = await _race(
            monkeypatch,
            factory,
            lambda: _action(hr_one, request["id"], **body),
            lambda: _action(hr_two, request["id"], **body),
            table="enterprises",
        )
        assert winner.status_code == 200, winner.text
        assert conflict.status_code == 409, conflict.text
        winner_name = (await hr_one.get("/api/v1/users/me")).json()["data"]["displayName"]
        assert conflict.json()["message"] == f"该候选人已由 HR {winner_name}认领。请刷新待办。"
        forbidden = await _action(outsider, request["id"], **body)
        assert forbidden.status_code in (403, 404) and winner_name not in forbidden.text
        claimed = winner.json()["data"]
        assert claimed["status"] == "claimed"
        assert claimed["assigneeHrId"] == hr_one_id

        async with factory() as session:
            requests = (await session.scalars(select(SchedulingRequest))).all()
            assert len(requests) == 1
            row = requests[0]
            assert row.status == "claimed"
            assert str(row.assignee_hr_id) == hr_one_id
            event_actions = (
                await session.scalars(select(SchedulingRequestEvent.action))
            ).all()
            assert event_actions.count("create") == 1
            assert event_actions.count("claim") == 1
            claim_audits = (
                await session.scalars(
                    select(AuditLog.action).where(AuditLog.action == "interview.claim")
                )
            ).all()
            assert len(claim_audits) == 1
            application = await session.get(Application, UUID(application_id))
            assert application.version == claimed["version"]
            assert str(application.assigned_hr_id) == hr_one_id

        assert (
            await hr_two.get(f"/api/v1/interview-requests/{request['id']}")
        ).status_code == 404
    finally:
        await close(hr_one, hr_two, reviewer, student, outsider)


async def test_concurrent_duplicate_request_creation_keeps_one_request(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, student, outsider, job, report_id, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False
    )
    hr = await _hr_member(jobs_db[0], factory, job, "duplicate-create@example.com")
    try:
        application_id = await _submit(student, report_id, legacy_factory=factory)
        opened = await _open(reviewer, application_id)
        body = _form(opened["workflowVersion"])

        async def create():
            return await reviewer.post(
                f"/api/v1/applications/{application_id}/interview-requests", json=body
            )

        winner, conflict = await _race(
            monkeypatch, factory, create, create, table="enterprises"
        )
        assert winner.status_code == 201, winner.text
        assert conflict.status_code == 409, conflict.text
        created = winner.json()["data"]
        assert created["status"] == "claimed"

        async with factory() as session:
            requests = (await session.scalars(select(SchedulingRequest))).all()
            assert len(requests) == 1
            event_actions = (
                await session.scalars(select(SchedulingRequestEvent.action))
            ).all()
            assert event_actions.count("create") == 1
            creates = (
                await session.scalars(
                    select(AuditLog.action).where(AuditLog.action == "interview.create")
                )
            ).all()
            assert len(creates) == 1
            application = await session.get(Application, UUID(application_id))
            assert application.version == created["version"]

        assert (
            await hr.get(f"/api/v1/interview-requests/{created['id']}")
        ).status_code == 200
    finally:
        await close(hr, reviewer, student, outsider)


async def test_same_request_double_invite_conflicts_on_version(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, student, outsider, job, report_id, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False
    )
    hr = await _hr_member(jobs_db[0], factory, job, "version-invite@example.com")
    try:
        application_id = await _submit(student, report_id, legacy_factory=factory)
        opened = await _open(reviewer, application_id)
        request = await _create_request(reviewer, application_id, opened["workflowVersion"])
        assert request["status"] == "claimed"
        body = {
            "version": request["version"],
            "action": "invite",
            "startsAt": _slot(24),
            "location": "甲会议室",
        }

        async def invite():
            return await _action(hr, request["id"], **body)

        winner, conflict = await _race(
            monkeypatch, factory, invite, invite, table="enterprises"
        )
        assert winner.status_code == 200, winner.text
        assert conflict.status_code == 409, conflict.text
        invited = winner.json()["data"]
        assert invited["status"] == "invited"

        async with factory() as session:
            rounds = (
                await session.scalars(
                    select(HiringRound).where(
                        HiringRound.application_id == UUID(application_id)
                    )
                )
            ).all()
            assert len(rounds) == 1
            assert rounds[0].status == "pending"
            assert rounds[0].location == "甲会议室"
            row = await session.get(SchedulingRequest, UUID(request["id"]))
            assert row.status == "invited"
            invite_events = (
                await session.scalars(
                    select(SchedulingRequestEvent.action).where(
                        SchedulingRequestEvent.request_id == UUID(request["id"]),
                        SchedulingRequestEvent.action == "invite",
                    )
                )
            ).all()
            assert len(invite_events) == 1
            application = await session.get(Application, UUID(application_id))
            assert application.version == request["version"] + 1
    finally:
        await close(hr, reviewer, student, outsider)


@pytest.mark.parametrize("first_action", ["withdraw", "invite"])
async def test_withdrawal_race_never_leaves_active_invitation(
    jobs_db, tmp_path, monkeypatch, first_action
):
    reviewer, student, outsider, job, report_id, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False
    )
    hr = await _hr_member(
        jobs_db[0], factory, job, f"withdraw-{first_action}@example.com"
    )
    try:
        application_id = await _submit(student, report_id, legacy_factory=factory)
        opened = await _open(reviewer, application_id)
        request = await _create_request(reviewer, application_id, opened["workflowVersion"])
        assert request["status"] == "claimed"
        body = {
            "version": request["version"],
            "action": "invite",
            "startsAt": _slot(24),
            "location": "甲会议室",
        }

        async def invite():
            return await _action(hr, request["id"], **body)

        async def withdraw():
            return await student.post(f"/api/v1/applications/{application_id}/withdraw")

        first, second = (
            (withdraw, invite) if first_action == "withdraw" else (invite, withdraw)
        )
        first_response, second_response = await _race(
            monkeypatch, factory, first, second, table="applications"
        )
        if first_action == "withdraw":
            assert first_response.status_code == 200, first_response.text
            assert second_response.status_code == 404, second_response.text
        else:
            assert first_response.status_code == 200, first_response.text
            assert second_response.status_code == 200, second_response.text

        async with factory() as session:
            application = await session.get(Application, UUID(application_id))
            row = await session.get(SchedulingRequest, UUID(request["id"]))
            rounds = (
                await session.scalars(
                    select(HiringRound).where(
                        HiringRound.application_id == UUID(application_id)
                    )
                )
            ).all()
            events = (
                await session.scalars(
                    select(ApplicationEvent.event_type).where(
                        ApplicationEvent.application_id == UUID(application_id)
                    )
                )
            ).all()
        assert application.status == "withdrawn"
        assert row.status == "revoked"
        assert events.count("withdrawn") == 1
        if first_action == "withdraw":
            assert rounds == []
        else:
            assert len(rounds) == 1
            assert rounds[0].status == "cancelled"
            assert rounds[0].scores is None
    finally:
        await close(hr, reviewer, student, outsider)


async def test_simultaneous_invites_same_room_different_applications_respect_duration(
    jobs_db, tmp_path, monkeypatch
):
    reviewer_one, student_one, reviewer_two, job_one, report_id, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False
    )
    hr_one = await _hr_member(jobs_db[0], factory, job_one, "room-hr-one@example.com")
    hr_two = await _hr_member(jobs_db[0], factory, job_one, "room-hr-two@example.com")
    second_student = AsyncClient(
        transport=ASGITransport(app=jobs_db[0]), base_url="http://test"
    )
    try:
        hr_one_id = await _user_id(hr_one)
        hr_two_id = await _user_id(hr_two)
        reviewer_two_id = await _user_id(reviewer_two)
        enterprise_id = UUID(job_one["enterpriseId"])
        async with factory() as session:
            await seed_member(session,
                EnterpriseMembership(
                    enterprise_id=enterprise_id,
                    user_id=UUID(reviewer_two_id),
                    department_id=(await session.get(Job, UUID(job_one["id"]))).department_id,
                    role=MembershipRole.REVIEWER,
                    is_active=True,
                )
            )
            await session.commit()

        second_user = await register(
            second_student, "room-candidate-two@example.com", "student"
        )
        async with factory() as session:
            second_profile_id = await session.scalar(
                select(StudentProfile.id).where(
                    StudentProfile.user_id == UUID(second_user["id"])
                )
            )
        scope = await source_scope(factory, job_one["id"], str(report_id))
        seeded = await seed_owned_applications(
            factory,
            {**scope, "student_id": second_profile_id, "reviewer_id": UUID(reviewer_two_id)},
            count=1,
            statuses=["viewed"],
        )
        second_application_id = seeded[0]["application_id"]
        async with factory() as session:
            second_job = await session.get(Job, UUID(seeded[0]["job_id"]))
            second_job.reviewer_id = UUID(reviewer_two_id)
            await session.commit()

        first_application_id = await _submit(student_one, report_id, legacy_factory=factory)
        first_opened = await _open(reviewer_one, first_application_id)
        first_request = await _create_request(
            reviewer_one,
            first_application_id,
            first_opened["workflowVersion"],
            durationMin=90,
            hrId=hr_one_id,
        )
        assert first_request["status"] == "claimed"
        assert first_request["assigneeHrId"] == hr_one_id

        second_view_response = await reviewer_two.get(
            f"/api/v1/applications/{second_application_id}"
        )
        assert second_view_response.status_code == 200, second_view_response.text
        second_request = await _create_request(
            reviewer_two,
            second_application_id,
            second_view_response.json()["data"]["workflowVersion"],
            durationMin=45,
            hrId=hr_two_id,
        )
        assert second_request["status"] == "claimed"
        assert second_request["assigneeHrId"] == hr_two_id

        start = (datetime.now(UTC) + timedelta(hours=24)).replace(microsecond=0)
        first_invite = {
            "version": first_request["version"],
            "action": "invite",
            "startsAt": start.isoformat(),
            "location": "  Room   Duration  ",
        }
        second_invite = {
            "version": second_request["version"],
            "action": "invite",
            "startsAt": (start + timedelta(minutes=60)).isoformat(),
            "location": "room duration",
        }
        winner, conflict = await _race(
            monkeypatch,
            factory,
            lambda: _action(hr_one, first_request["id"], **first_invite),
            lambda: _action(hr_two, second_request["id"], **second_invite),
            table="enterprises",
        )
        assert winner.status_code == 200, winner.text
        assert conflict.status_code == 409, conflict.text
        assert conflict.json()["message"] == "该场地在此时段已有面试"
        invited = winner.json()["data"]
        assert invited["status"] == "invited"
        assert invited["durationMin"] == 90
        assert invited["location"] == "Room Duration"
        assert datetime.fromisoformat(invited["startsAt"]) == start

        async with factory() as session:
            first_row = await session.get(SchedulingRequest, UUID(first_request["id"]))
            second_row = await session.get(SchedulingRequest, UUID(second_request["id"]))
            assert first_row.status == "invited"
            assert second_row.status == "claimed"
            assert str(second_row.assignee_hr_id) == hr_two_id
            rounds = (
                await session.scalars(
                    select(HiringRound).where(HiringRound.status != "cancelled")
                )
            ).all()
            assert len(rounds) == 1
            slot = rounds[0]
            assert str(slot.application_id) == first_application_id
            assert slot.status == "pending"
            assert slot.duration_min == 90
            second_application = await session.get(
                Application, UUID(second_application_id)
            )
            assert second_application.version == second_request["version"]

        retry_time = start + timedelta(minutes=90)
        retry = await _action(
            hr_two,
            second_request["id"],
            version=second_request["version"],
            action="invite",
            startsAt=retry_time.isoformat(),
            location="Room Duration",
        )
        assert retry.status_code == 200, retry.text
        retried = retry.json()["data"]
        assert retried["status"] == "invited"
        assert retried["durationMin"] == 45
        assert retried["location"] == "Room Duration"
        assert datetime.fromisoformat(retried["startsAt"]) == retry_time

        async with factory() as session:
            rounds = (await session.scalars(select(HiringRound))).all()
            assert sorted(round.duration_min for round in rounds) == [45, 90]
            assert all(round.status == "pending" for round in rounds)
    finally:
        await close(hr_one, hr_two, reviewer_one, reviewer_two, student_one, second_student)


async def test_concurrent_score_reminders_send_only_once(jobs_db, tmp_path, monkeypatch):
    async with live_invitation(jobs_db, tmp_path, monkeypatch) as case:
        await _set_slot_start(case.factory, case.aid, datetime.now(UTC) - timedelta(minutes=2))
        response = await _action(
            case.hr, case.rid, version=case.version, action="finish_interview",
        )
        assert response.status_code == 200, response.text
        signed = await _action(
            case.tech, case.rid, version=response.json()["data"]["version"],
            action="score", scores=[82], submit=True,
        )
        assert signed.status_code == 200, signed.text
        version = signed.json()["data"]["version"]

        async def remind():
            return await _action(case.tech, case.rid, version=version, action="remind_score")

        sent, conflict = await _race(monkeypatch, case.factory, remind, remind, table="enterprises")
        assert sent.status_code == 200, sent.text
        assert conflict.status_code == 409, conflict.text
        async with case.factory() as session:
            records = await session.scalars(select(ApplicationEvent).where(
                ApplicationEvent.application_id == UUID(case.aid),
                ApplicationEvent.event_type.startswith("team_rate:"),
            ))
            assert len(records.all()) == 1
        done = await _action(
            case.hr, case.rid, version=version, action="score", levels=["正常"] * 4, submit=True,
        )
        assert done.status_code == 200 and done.json()["data"]["status"] == "completed"
