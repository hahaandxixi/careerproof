"""Strict synthetic PostgreSQL races for department claims and HR join-code capacity."""

from __future__ import annotations

import os
from uuid import UUID

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.models.audit import AuditLog
from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership, TeamJoinCode
from app.models.recruitment import Application, ApplicationEvent, Job
from app.tests import test_real_matching as pg_fixtures
from app.tests.submission_helpers import application_payload
from app.tests.test_applications_api import close, setup
from app.tests.test_jobs_api import add_role, login_as_test_admin, register, seed_member
from app.tests.test_recruitment_postgres import _race
from app.tests.test_recruitment_v3 import _submit
from app.tests.test_team_consent import (  # noqa: F401 - same grants exercised on PostgreSQL
    test_hr_receives_only_submitted_team_scores,
    test_legacy_consent_hidden_from_hr_until_explicit_transfer,
    test_multiple_hr_can_view_and_only_claimant_can_invite,
    test_team_consent_hr_access_before_claim_and_reviewer_open_gate,
    test_team_consent_requires_the_whole_report,
    test_team_consent_transfer_requires_new_reviewer_to_open_personally,
)
from app.tests.test_workspace_roles import scope

matching_db = pg_fixtures.matching_db
pytestmark = pytest.mark.skipif(
    not os.environ.get("CAREERPROOF_TEST_DATABASE_URL", "").startswith("postgresql+asyncpg://"),
    reason="Requires an explicitly selected synthetic PostgreSQL database",
)

API = "/api/v1"
REVIEW_TICKET_FIELDS = {
    "applicationId",
    "jobId",
    "jobTitle",
    "departmentName",
    "submittedAt",
    "version",
    "state",
}


@pytest.fixture
async def jobs_db(matching_db):
    return matching_db


async def _user_id(client):
    response = await client.get(f"{API}/users/me")
    assert response.status_code == 200, response.text
    return UUID(response.json()["data"]["id"])


async def _reviewer_client(app, factory, enterprise_id, department_id, email):
    client = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    user = await register(client, email)
    async with factory() as session:
        await seed_member(session,
            EnterpriseMembership(
                enterprise_id=UUID(str(enterprise_id)),
                user_id=UUID(user["id"]),
                role=MembershipRole.REVIEWER,
                department_id=UUID(str(department_id)),
                is_active=True,
            )
        )
        await session.commit()
    client.headers.update(scope(str(enterprise_id), "reviewer"))
    return client, UUID(user["id"])


async def _queue(client):
    response = await client.get(f"{API}/workspace/reviews")
    assert response.status_code == 200, response.text
    return response.json()["data"]


@pytest.mark.parametrize("pause_first", [True, False])
async def test_last_hr_suspension_serializes_with_new_delivery(
    jobs_db, tmp_path, monkeypatch, pause_first,
):
    owner, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False,
    )
    try:
        await login_as_test_admin(owner)
        team = (await owner.get(f"{API}/enterprises/hr-team")).json()["data"]["owned"][0]
        hr, = [row for row in team["members"] if row["role"] == "hr"]
        base = f"{API}/enterprises/{job['enterpriseId']}/hr-members"
        payload = await application_payload(student, rid)

        async def pause():
            return await owner.post(
                f"{base}/{hr['membershipId']}/deactivate", params={"confirmLastMember": True},
            )

        async def submit():
            return await student.post(f"{API}/applications", json=payload)

        first, second = (pause, submit) if pause_first else (submit, pause)
        a, b = await _race(monkeypatch, factory, first, second, table="enterprises")
        paused, submitted = (a, b) if pause_first else (b, a)
        assert paused.status_code == 200
        assert submitted.status_code == (409 if pause_first else 201)
        listed = (await student.get(f"{API}/applications/mine")).json()["data"]
        assert listed["total"] == (0 if pause_first else 1)
        if not pause_first:
            receipt, = listed["items"]
            assert receipt["id"] == submitted.json()["data"]["id"]
            assert receipt["jobAcceptingApplications"] is False
    finally:
        await close(owner, student, outsider)


async def test_one_person_concurrent_department_joins_and_department_rotation(jobs_db, monkeypatch):
    from app.tests.test_jobs_api import admin_organization, seed_hr
    from app.tests.test_team_codes import codes_of, issue, make_client, redeem

    async with (
        make_client(jobs_db) as creator, make_client(jobs_db) as employee,
        make_client(jobs_db) as peer,
    ):
        await register(creator, "race-company@example.com")
        org = await admin_organization(creator)
        await seed_hr(jobs_db[0], org)
        await register(employee, "race-worker@example.com")
        await register(peer, "race-peer@example.com")
        tech = await issue(creator, org, role="reviewer", departmentName="技术部")
        finance = await issue(creator, org, role="reviewer", departmentName="财务部")
        with monkeypatch.context() as guard:
            joined = await _race(
                guard, jobs_db[1],
                lambda: redeem(employee, tech["code"]),
                lambda: redeem(employee, finance["code"]),
                table="enterprises",
            )
        assert sorted(row.status_code for row in joined) == [200, 409]
        mine = (await employee.get(f"{API}/enterprises/me")).json()["data"]
        assert len(mine) == 1
        group = mine[0]["departmentName"]
        winner, other = (tech, finance) if group == "技术部" else (finance, tech)
        codes = await codes_of(creator, org)
        assert (codes[winner["id"]]["usedCount"], codes[other["id"]]["usedCount"]) == (1, 0)
        async def rotate():
            return await creator.post(f"{API}/enterprises/join-codes", json={
                "role": "reviewer", "departmentName": group,
            })

        rotated = await _race(monkeypatch, jobs_db[1], rotate, rotate, table="enterprises")
        assert all(r.status_code == 200 for r in rotated)
        issued = [r.json()["data"] for r in rotated]
        codes = await codes_of(creator, org)
        assert codes[other["id"]]["status"] == "active"
        assert codes[winner["id"]]["status"] == "revoked"
        assert sorted(codes[c["id"]]["status"] for c in issued) == ["active", "revoked"]
        for code in [winner, *issued]:
            result = await redeem(peer, code["code"])
            assert result.status_code == (200 if codes[code["id"]]["status"] == "active" else 404)
        assert (await employee.get(f"{API}/enterprises/me")).json()["data"] == mine


async def test_concurrent_hr_code_redeem_has_one_winner_then_new_code_admits_second_hr(
    jobs_db, tmp_path, monkeypatch
):
    owner, student, outsider, job, _report_id, _resume_id, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    app = jobs_db[0]
    enterprise_id = job["enterpriseId"]
    owner_headers = scope(enterprise_id, "owner")
    first = second = third = None
    try:
        await login_as_test_admin(owner)
        issued = await owner.post(
            f"{API}/enterprises/join-codes",
            headers=owner_headers,
            json={"role": "hr"},
        )
        assert issued.status_code == 200, issued.text
        code = issued.json()["data"]
        assert code["role"] == "hr" and code["maxUses"] == 1
        assert code["departmentId"] is None and code["usedCount"] == 0

        first = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
        second = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
        first_user = await register(first, "dept-hr-race-one@example.com")
        second_user = await register(second, "dept-hr-race-two@example.com")
        first_id, second_id = UUID(first_user["id"]), UUID(second_user["id"])

        first_response, second_response = await _race(
            monkeypatch,
            factory,
            lambda: first.post(f"{API}/enterprises/join", json={"code": code["code"]}),
            lambda: second.post(f"{API}/enterprises/join", json={"code": code["code"]}),
            table="enterprises",
        )
        assert sorted((first_response.status_code, second_response.status_code)) == [200, 404]
        if first_response.status_code == 200:
            winner_response, loser_response = first_response, second_response
        else:
            winner_response, loser_response = second_response, first_response
        workspace = winner_response.json()["data"]
        assert workspace["id"] == enterprise_id
        assert workspace["role"] == "hr"
        assert workspace["departmentId"] is None
        assert workspace["departmentName"] is None
        assert loser_response.json()["code"] == 4049

        async with factory() as session:
            active_hr = list(
                await session.scalars(
                    select(EnterpriseMembership).where(
                        EnterpriseMembership.enterprise_id == UUID(enterprise_id),
                        EnterpriseMembership.role == MembershipRole.HR,
                        EnterpriseMembership.is_active.is_(True),
                    )
                )
            )
            memberships = list(
                await session.scalars(
                    select(EnterpriseMembership).where(
                        EnterpriseMembership.enterprise_id == UUID(enterprise_id),
                        EnterpriseMembership.user_id.in_([first_id, second_id]),
                    )
                )
            )
            code_row = await session.get(TeamJoinCode, UUID(code["id"]))
            assert (code_row.used_count, code_row.max_uses, code_row.revoked_at) == (
                1,
                1,
                None,
            )
            redeems = list(
                await session.scalars(
                    select(AuditLog).where(
                        AuditLog.action == "join_codes.redeem",
                        AuditLog.resource_id == code["id"],
                    )
                )
            )
        assert len(active_hr) == 1
        winner_id = active_hr[0].user_id
        assert winner_id in {first_id, second_id}
        assert len(memberships) == 1
        assert memberships[0].user_id == winner_id
        assert memberships[0].role == MembershipRole.HR
        assert memberships[0].is_active is True
        assert len(redeems) == 1 and redeems[0].actor_id == winner_id

        winner = first if winner_id == first_id else second
        loser = second if winner_id == first_id else first
        assert (winner is first) == (first_response.status_code == 200)
        assert (await loser.get(f"{API}/enterprises/me")).json()["data"] == []
        mine = (await winner.get(f"{API}/enterprises/me")).json()["data"]
        assert [(row["id"], row["role"]) for row in mine] == [(enterprise_id, "hr")]

        listed = await owner.get(f"{API}/enterprises/join-codes", headers=owner_headers)
        assert listed.status_code == 200, listed.text
        rows = listed.json()["data"]
        assert len(rows) == 1
        assert rows[0]["id"] == code["id"] and rows[0]["status"] == "full"
        assert "code" not in rows[0]

        # A newly issued HR code retires the full one and admits a second HR of the enterprise.
        rotated = await owner.post(
            f"{API}/enterprises/join-codes",
            headers=owner_headers,
            json={"role": "hr"},
        )
        assert rotated.status_code == 200, rotated.text
        next_code = rotated.json()["data"]
        assert next_code["id"] != code["id"] and next_code["status"] == "active"

        third = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
        third_user = await register(third, "dept-hr-race-three@example.com")
        third_response = await third.post(
            f"{API}/enterprises/join", json={"code": next_code["code"]}
        )
        assert third_response.status_code == 200, third_response.text
        assert third_response.json()["data"]["role"] == "hr"
        # The first code is now revoked and unusable by the remaining outsider.
        stale = await loser.post(f"{API}/enterprises/join", json={"code": code["code"]})
        assert stale.status_code == 404
        mine = (await third.get(f"{API}/enterprises/me")).json()["data"]
        assert [(row["id"], row["role"]) for row in mine] == [(enterprise_id, "hr")]

        async with factory() as session:
            code_rows = list(
                await session.scalars(
                    select(TeamJoinCode).where(
                        TeamJoinCode.enterprise_id == UUID(enterprise_id)
                    )
                )
            )
            assert sorted(row.id for row in code_rows) == sorted(
                [UUID(code["id"]), UUID(next_code["id"])]
            )
            by_id = {row.id: row for row in code_rows}
            assert by_id[UUID(code["id"])].revoked_at is not None
            assert by_id[UUID(next_code["id"])].revoked_at is None
            assert by_id[UUID(next_code["id"])].used_count == 1
            active_hr = list(
                await session.scalars(
                    select(EnterpriseMembership).where(
                        EnterpriseMembership.enterprise_id == UUID(enterprise_id),
                        EnterpriseMembership.role == MembershipRole.HR,
                        EnterpriseMembership.is_active.is_(True),
                    )
                )
            )
            assert {row.user_id for row in active_hr} == {winner_id, UUID(third_user["id"])}
    finally:
        await close(*(c for c in (owner, student, outsider, first, second, third) if c is not None))


async def test_same_department_claim_race_allows_one_reviewer_and_denies_loser(
    jobs_db, tmp_path, monkeypatch
):
    first, student, outsider, job, report_id, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False
    )
    app = jobs_db[0]
    enterprise_id = job["enterpriseId"]
    second = None
    try:
        first.headers.update(scope(enterprise_id, "reviewer"))
        async with factory() as session:
            department_id = (await session.get(Job, UUID(job["id"]))).department_id
        assert department_id is not None
        second, second_id = await _reviewer_client(
            app,
            factory,
            enterprise_id,
            department_id,
            "dept-claim-race-two@example.com",
        )
        first_id = await _user_id(first)
        application_id = await _submit(student, report_id)
        aid = UUID(application_id)

        first_ticket = next(
            row for row in await _queue(first) if row["applicationId"] == application_id
        )
        second_ticket = next(
            row for row in await _queue(second) if row["applicationId"] == application_id
        )
        assert set(first_ticket) == REVIEW_TICKET_FIELDS
        assert first_ticket == second_ticket
        assert first_ticket["state"] == "available"
        assert first_ticket["applicationId"] == application_id
        assert first_ticket["jobId"] == job["id"]
        version = first_ticket["version"]

        first_response, second_response = await _race(
            monkeypatch,
            factory,
            lambda: first.post(
                f"{API}/workspace/reviews/{application_id}/claim",
                json={"version": version},
            ),
            lambda: second.post(
                f"{API}/workspace/reviews/{application_id}/claim",
                json={"version": version},
            ),
            table="enterprises",
        )
        assert sorted((first_response.status_code, second_response.status_code)) == [200, 409]
        if first_response.status_code == 200:
            winner, loser = first_response, second_response
            winner_client, loser_client = first, second
            winner_id = first_id
        else:
            winner, loser = second_response, first_response
            winner_client, loser_client = second, first
            winner_id = second_id
        claimed = winner.json()["data"]
        assert set(claimed) == REVIEW_TICKET_FIELDS
        assert claimed["state"] == "mine"
        assert claimed["applicationId"] == application_id
        assert claimed["version"] == version + 1
        assert loser.json()["code"] == 4098

        async with factory() as session:
            application = await session.get(Application, aid)
            assert application.assigned_reviewer_id == winner_id
            assert application.version == claimed["version"]
            claims = list(
                await session.scalars(
                    select(AuditLog).where(
                        AuditLog.action == "review.claim",
                        AuditLog.resource_id == application_id,
                    )
                )
            )
            assert len(claims) == 1 and claims[0].actor_id == winner_id

        assert all(
            row["applicationId"] != application_id for row in await _queue(loser_client)
        )
        mine = await _queue(winner_client)
        assert [
            (row["applicationId"], row["state"])
            for row in mine
            if row["applicationId"] == application_id
        ] == [(application_id, "mine")]

        denied_detail = await loser_client.get(f"{API}/applications/{application_id}")
        assert denied_detail.status_code == 404, denied_detail.text
        assert denied_detail.json()["code"] == 4049
        denied_open = await loser_client.post(
            f"{API}/applications/{application_id}/view"
        )
        assert denied_open.status_code == 404, denied_open.text
        assert denied_open.json()["code"] == 4049
        async with factory() as session:
            events = list(
                await session.scalars(
                    select(ApplicationEvent.event_type).where(
                        ApplicationEvent.application_id == aid
                    )
                )
            )
            assert "viewed" not in events

        opened = await winner_client.post(f"{API}/applications/{application_id}/view")
        assert opened.status_code == 200, opened.text
        details = opened.json()["data"]
        assert details["id"] == application_id
        assert isinstance(details["report"], dict)
    finally:
        await close(*(c for c in (first, student, outsider, second) if c is not None))


async def test_transfer_after_claim_revokes_previous_reviewer(
    jobs_db, tmp_path, monkeypatch
):
    first, student, outsider, job, report_id, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False
    )
    app = jobs_db[0]
    enterprise_id = job["enterpriseId"]
    second = None
    try:
        first.headers.update(scope(enterprise_id, "reviewer"))
        async with factory() as session:
            department_id = (await session.get(Job, UUID(job["id"]))).department_id
        assert department_id is not None
        second, second_id = await _reviewer_client(
            app,
            factory,
            enterprise_id,
            department_id,
            "dept-transfer-two@example.com",
        )
        first_id = await _user_id(first)
        application_id = await _submit(student, report_id)
        async with factory() as session:
            version = (await session.get(Application, UUID(application_id))).version

        claimed = await first.post(
            f"{API}/workspace/reviews/{application_id}/claim",
            json={"version": version},
        )
        assert claimed.status_code == 200, claimed.text
        claimed_data = claimed.json()["data"]
        assert claimed_data["state"] == "mine"
        assert claimed_data["version"] == version + 1

        before = await first.get(f"{API}/applications/{application_id}")
        assert before.status_code == 200, before.text
        assert before.json()["data"]["workflowVersion"] == claimed_data["version"]
        assert all(
            row["applicationId"] != application_id for row in await _queue(second)
        )

        moved = await first.post(
            f"{API}/workspace/reviews/{application_id}/transfer",
            json={
                "version": claimed_data["version"],
                "reviewerId": str(second_id),
            },
        )
        assert moved.status_code == 200, moved.text
        assert moved.json()["data"] == {"transferred": True}

        for response in (
            await first.get(f"{API}/applications/{application_id}"),
            await first.post(f"{API}/applications/{application_id}/view"),
            await first.post(f"{API}/applications/{application_id}/resume-download"),
        ):
            assert response.status_code == 404, response.text
            assert response.json()["code"] == 4049
        assert all(
            row["applicationId"] != application_id for row in await _queue(first)
        )

        new_ticket = next(
            row for row in await _queue(second) if row["applicationId"] == application_id
        )
        assert new_ticket["state"] == "mine"
        assert new_ticket["version"] == claimed_data["version"] + 1
        async with factory() as session:
            application = await session.get(Application, UUID(application_id))
            assert application.assigned_reviewer_id == second_id
            transfers = list(
                await session.scalars(
                    select(AuditLog).where(
                        AuditLog.action == "review.transfer",
                        AuditLog.resource_id == application_id,
                    )
                )
            )
            assert len(transfers) == 1 and transfers[0].actor_id == first_id
        opened = await second.post(f"{API}/applications/{application_id}/view")
        assert opened.status_code == 200, opened.text
    finally:
        await close(*(c for c in (first, student, outsider, second) if c is not None))


async def test_department_reassignment_after_claim_revokes_previous_reviewer(
    jobs_db, tmp_path, monkeypatch
):
    reviewer, student, outsider, job, report_id, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False
    )
    enterprise_id = job["enterpriseId"]
    reviewer_headers = scope(enterprise_id, "reviewer")
    owner_headers = scope(enterprise_id, "owner")
    try:
        reviewer.headers.update(reviewer_headers)
        async with factory() as session:
            department_id = (await session.get(Job, UUID(job["id"]))).department_id
        assert department_id is not None
        # Keep the explicit claim path. A sole reviewer would already own this receipt.
        await add_role(outsider, {"id": enterprise_id}, "reviewer")
        application_id = await _submit(student, report_id)
        async with factory() as session:
            receipt = await session.get(Application, UUID(application_id))
            assert receipt.assigned_reviewer_id is None
            version = receipt.version

        claimed = await reviewer.post(
            f"{API}/workspace/reviews/{application_id}/claim",
            json={"version": version},
        )
        assert claimed.status_code == 200, claimed.text
        assert (
            await reviewer.get(f"{API}/applications/{application_id}")
        ).status_code == 200

        async with AsyncClient(
            transport=ASGITransport(app=jobs_db[0]), base_url="http://test"
        ) as admin:
            admin.test_admin_login = reviewer.test_admin_login
            await login_as_test_admin(admin)
            summaries = await admin.get(f"{API}/workspace/jobs", headers=owner_headers)
            assert summaries.status_code == 200, summaries.text
            job_summary = next(
                row for row in summaries.json()["data"] if row["jobId"] == job["id"]
            )
            assert job_summary["departmentId"] == str(department_id)
            moved = await admin.put(
                f"{API}/workspace/jobs/{job['id']}",
                headers=owner_headers,
                json={
                    "departmentId": None,
                    "hrId": None,
                    "version": job_summary["version"],
                },
            )
            assert moved.status_code == 200, moved.text
        moved_data = moved.json()["data"]
        assert moved_data["departmentId"] is None
        assert moved_data["hrId"] is None
        assert moved_data["version"] == job_summary["version"] + 1

        for response in (
            await reviewer.get(f"{API}/applications/{application_id}"),
            await reviewer.post(f"{API}/applications/{application_id}/view"),
        ):
            assert response.status_code == 404, response.text
            assert response.json()["code"] == 4049
        assert all(
            row["applicationId"] != application_id for row in await _queue(reviewer)
        )
        async with factory() as session:
            application = await session.get(Application, UUID(application_id))
            job_row = await session.get(Job, UUID(job["id"]))
            assert application.assigned_reviewer_id is None
            assert job_row.department_id is None
            assert job_row.version == job_summary["version"] + 1
            assignments = list(
                await session.scalars(
                    select(AuditLog).where(
                        AuditLog.action == "workspace.assign",
                        AuditLog.resource_id == job["id"],
                    )
                )
            )
            assert len(assignments) == 1
    finally:
        await close(reviewer, student, outsider)
