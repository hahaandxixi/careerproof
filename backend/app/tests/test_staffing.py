"""The recruiting unit gates new grants and receipts, never existing history."""

from uuid import UUID

from app.models.identity import User
from app.tests.submission_helpers import application_payload
from app.tests.test_applications_api import close, setup
from app.tests.test_jobs_api import admin_organization, job_payload, login_as_test_admin
from app.tests.test_team_codes import API, codes_of, issue, make_client, redeem, register


async def _deactivation_path(owner, org, role):
    team = (await owner.get(f"{API}/enterprises/hr-team")).json()["data"]["owned"][0]
    member = next(m for m in team["members"] if m["role"] == role)
    return f"{API}/enterprises/{org['id']}/hr-members/{member['membershipId']}/deactivate"


async def test_department_code_waits_for_hr_even_after_preview_and_resumes(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as hr,
        make_client(jobs_db) as next_hr,
        make_client(jobs_db) as reviewer,
    ):
        await register(owner, "staff-owner@example.com")
        org = await admin_organization(owner)
        await register(hr, "staff-hr@example.com")
        await register(next_hr, "staff-next@example.com")
        await register(reviewer, "staff-reviewer@example.com")
        hr_code = await issue(owner, org)
        path = f"{API}/enterprises/join-codes"
        payload = {"role": "reviewer", "departmentName": "技术部"}
        denied = await owner.post(path, json=payload)
        assert denied.status_code == 409 and "HR" in denied.json()["message"]
        assert (await owner.get(f"{API}/enterprises/departments")).json()["data"] == []
        assert (await redeem(hr, hr_code["code"])).status_code == 200
        job = await hr.post(f"{API}/jobs", json=job_payload(org))
        assert job.status_code == 201
        assert job.json()["data"]["staffingStatus"] == "pending_assignment"
        code = await issue(owner, org, **payload)
        preview = f"{API}/enterprises/join/preview"
        assert (await reviewer.post(preview, json={"code": code["code"]})).status_code == 200
        stop = await _deactivation_path(owner, org, "hr")
        emergency = {"confirmLastMember": True}
        assert (await hr.post(stop, params=emergency)).status_code == 404
        warning = await owner.post(stop)
        assert warning.status_code == 409 and warning.json()["code"] == 4097
        assert (await codes_of(owner, org))[code["id"]]["status"] == "active"
        assert (await owner.post(stop, params=emergency)).status_code == 200
        assert (await hr.get(f"{API}/users/me")).status_code == 401
        assert (await reviewer.post(preview, json={"code": code["code"]})).status_code == 409
        assert (await redeem(reviewer, code["code"])).status_code == 409
        paused = (await codes_of(owner, org))[code["id"]]
        assert paused["status"] == "paused" and paused["usedCount"] == 0
        replacement = await issue(owner, org)
        assert (await redeem(next_hr, replacement["code"])).status_code == 200
        assert (await codes_of(owner, org))[code["id"]]["status"] == "active"
        assert (await redeem(reviewer, code["code"])).status_code == 200


async def test_only_current_department_can_receive_and_existing_receipts_survive(
    jobs_db, tmp_path, monkeypatch,
):
    reviewer, student, hr, job, rid, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False,
    )
    org = {"id": job["enterpriseId"]}
    applications = f"{API}/applications"
    job_path = f"{API}/jobs/{job['id']}"
    workspace = f"{API}/workspace/jobs"
    owner = make_client(jobs_db)
    owner.test_admin_login = reviewer.test_admin_login
    try:
        await login_as_test_admin(owner)
        payload = await application_payload(student, rid)

        async def check_blocked(status):
            assert (await student.get(job_path)).json()["data"]["staffingStatus"] == status
            denied = await student.post(applications, json=payload)
            assert denied.status_code == 409 and denied.json()["code"] == 4097

        async def assign(department_id):
            row, = (await owner.get(workspace)).json()["data"]
            result = await owner.put(f"{workspace}/{job['id']}", json={
                "departmentId": department_id, "hrId": None, "version": row["version"],
            })
            assert result.status_code == 200
            return result.json()["data"]["staffingStatus"]

        await check_blocked("missing_hr")
        hr_code = await issue(owner, org)
        assert (await redeem(hr, hr_code["code"])).status_code == 200
        original, = (await owner.get(workspace)).json()["data"]
        assert original["staffingStatus"] == "ready"
        assert await assign(None) == "pending_assignment"
        await check_blocked("pending_assignment")
        other = await issue(owner, org, role="reviewer", departmentName="应用部")
        assert await assign(other["departmentId"]) == "missing_reviewer"
        await check_blocked("missing_reviewer")
        assert await assign(original["departmentId"]) == "ready"

        # Account suspension must count even when the department grant is still active.
        uid = UUID((await reviewer.get(f"{API}/users/me")).json()["data"]["id"])
        async with factory() as session:
            account = await session.get(User, uid)
            account.is_active = False
            await session.commit()
            await check_blocked("missing_reviewer")
            account.is_active = True
            await session.commit()
        assert (await student.get(applications + "/mine")).json()["data"]["total"] == 0
        created = await student.post(applications, json=payload)
        assert created.status_code == 201
        receipt = created.json()["data"]
        private, = (await hr.get(f"{API}/jobs/mine")).json()["data"]["items"]
        public, = (await student.get(f"{API}/jobs")).json()["data"]["items"]
        assert private["teamInProgressCount"] == private["teamApplicationCount"] == 0
        assert private["applicationCount"] == 0
        assert public["teamInProgressCount"] is None

        stop = await _deactivation_path(owner, org, "reviewer")
        warning = await owner.post(stop)
        assert warning.status_code == 409 and "最后一名核验人" in warning.json()["message"]
        assert (await owner.post(stop, params={"confirmLastMember": True})).status_code == 200
        assert (await reviewer.get(f"{API}/users/me")).status_code == 401
        replay = await student.post(applications, json=payload)
        assert replay.status_code == 201 and replay.json()["data"]["id"] == receipt["id"]
        saved, = (await student.get(applications + "/mine")).json()["data"]["items"]
        assert not saved["jobAcceptingApplications"] and saved["reportId"] == str(rid)
        assert (await hr.patch(job_path, json={"status": "closed"})).status_code == 200
        closed, = (await hr.get(f"{API}/jobs/mine")).json()["data"]["items"]
        assert closed["teamInProgressCount"] == closed["teamApplicationCount"] == 0
        assert (await student.post(f"{applications}/{receipt['id']}/withdraw")).status_code == 200
        empty, = (await hr.get(f"{API}/jobs/mine")).json()["data"]["items"]
        assert empty["teamInProgressCount"] == empty["teamApplicationCount"] == 0

        assert (await hr.patch(job_path, json={"status": "published"})).status_code == 200
        await check_blocked("missing_reviewer")
        async with make_client(jobs_db) as successor:
            await register(successor, "staff-new-tech@example.com")
            code = await issue(
                owner, org, role="reviewer", departmentName=original["departmentName"],
            )
            assert (await redeem(successor, code["code"])).status_code == 200
        fresh = await student.post(applications, json=payload)
        assert fresh.status_code == 201 and fresh.json()["data"]["id"] != receipt["id"]
    finally:
        await close(owner, student, reviewer, hr)
