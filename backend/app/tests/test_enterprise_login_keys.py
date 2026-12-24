"""Enterprise authentication, re-enrollment and session boundaries."""

from uuid import UUID

import pytest
from sqlalchemy import select

from app.core.security import decode_token, token_digest
from app.models.identity import EnterpriseLoginKey, EnterpriseMembership
from app.tests.test_jobs_api import admin_organization, seed_hr, sign_in
from app.tests.test_team_codes import API, issue, make_client, redeem, register, scope


async def test_each_login_needs_personal_password_and_the_correct_private_key(jobs_db):
    async with (make_client(jobs_db) as admin, make_client(jobs_db) as employee,
                make_client(jobs_db) as fresh, make_client(jobs_db) as candidate):
        await register(admin, "keys-admin@example.com")
        org = await admin_organization(admin)
        await seed_hr(jobs_db[0], org)
        tech = await issue(admin, org, role="reviewer", departmentName="技术部")
        user = await register(employee, "keys-tech@example.com")
        assert (await employee.get(f"{API}/workspace/jobs")).status_code == 403
        await sign_in(employee)
        assert (await redeem(employee, tech["code"])).status_code == 200
        login = employee.test_login
        key = login["identityKey"]
        assert len(key) >= 32
        assert login["identityKey"] != admin.test_login["identityKey"]
        for invalid in ("", tech["code"], org["code"], admin.test_login["identityKey"]):
            response = await fresh.post(f"{API}/auth/login", json={**login, "identityKey": invalid})
            assert response.status_code == 401 and not response.cookies
            assert key not in response.text
            assert (await fresh.get(f"{API}/users/me")).status_code == 401
        # Success resets the failed pair count. A user cannot get a session with the key alone.
        fresh.test_login = login
        await sign_in(fresh)
        for path in ("auth/session", "users/me", "enterprises/me", "workspace/jobs"):
            response = await fresh.get(f"{API}/{path}")
            assert response.status_code == 200 and key not in response.text
        assert (await fresh.post(f"{API}/auth/logout")).status_code == 200
        wrong = await fresh.post(f"{API}/auth/login", json={**login, "password": "incorrect"})
        assert wrong.status_code == 401 and not wrong.cookies
        missing = await fresh.post(f"{API}/auth/login", json={
            k: v for k, v in login.items() if k != "identityKey"
        })
        assert missing.status_code == 401 and not missing.cookies
        async with jobs_db[1]() as session:
            row = await session.scalar(select(EnterpriseLoginKey).where(
                EnterpriseLoginKey.user_id == UUID(user["id"])
            ))
            assert row.key_hash == token_digest(key) and row.membership_id
            member = await session.get(EnterpriseMembership, row.membership_id)
            assert member.user_id == row.user_id
        applicant = await register(candidate, "keys-seeker@example.com", "student")
        await candidate.post(f"{API}/auth/logout")
        response = await candidate.post(f"{API}/auth/login", json={
            "email": applicant["email"], "password": login["password"],
        })
        assert response.status_code == 200 and "identityKey" not in response.json()["data"]


async def test_refresh_honors_one_scope_and_deactivation_revokes_both_tokens(jobs_db):
    async with make_client(jobs_db) as admin, make_client(jobs_db) as worker:
        await register(admin, "refresh-owner@example.com")
        org = await admin_organization(admin)
        code = await issue(admin, org)
        await register(worker, "refresh-hr@example.com")
        assert (await redeem(worker, code["code"])).status_code == 200
        await sign_in(worker)
        for cookie, kind in (("careerproof_access", "access"), ("careerproof_refresh", "refresh")):
            payload = decode_token(worker.cookies[cookie], kind)
            assert payload["identity_id"] and "identity_key" not in payload
        for _ in range(2):
            assert (await worker.post(f"{API}/auth/refresh")).status_code == 200
            assert (await worker.get(f"{API}/recruitment")).status_code == 200
            wrong = await worker.get(f"{API}/workspace/jobs", headers=scope(org))
            assert wrong.status_code == 403
        group = (await admin.get(f"{API}/enterprises/hr-team")).json()["data"]["owned"][0]
        mid = next(m["membershipId"] for m in group["members"] if m["role"] == "hr")
        endpoint = f"{API}/enterprises/{org['id']}/hr-members/{mid}/deactivate"
        refused = await admin.post(endpoint)
        assert refused.status_code == 409 and "最后一名 HR" in refused.json()["message"]
        assert (await worker.get(f"{API}/users/me")).status_code == 200
        result = await admin.post(endpoint, params={"confirmLastMember": True})
        assert result.status_code == 200
        assert not (await worker.get(f"{API}/auth/session")).json()["data"]["authenticated"]
        assert (await worker.get(f"{API}/users/me")).status_code == 401
        assert (await worker.post(f"{API}/auth/refresh")).status_code == 401
        assert (await worker.post(f"{API}/auth/login", json=worker.test_login)).status_code == 401


@pytest.mark.parametrize("other_role", ["hr", "reviewer"])
async def test_one_active_role_and_one_department_across_rotations(jobs_db, other_role):
    async with (make_client(jobs_db) as admin, make_client(jobs_db) as first,
                make_client(jobs_db) as second, make_client(jobs_db) as third):
        await register(admin, "rotate-admin@example.com")
        org = await admin_organization(admin)
        await seed_hr(jobs_db[0], org)
        tech = await issue(admin, org, role="reviewer", departmentName="技术部")
        for i, employee in enumerate((first, second, third)):
            await register(employee, f"rotate-{i}@example.com")
        assert (await redeem(first, tech["code"])).status_code == 200
        assert (await redeem(second, tech["code"])).status_code == 404
        second_link = await issue(admin, org, role="reviewer", departmentName="技术部")
        assert (await redeem(second, second_link["code"])).status_code == 200
        assert first.test_login["identityKey"] != second.test_login["identityKey"]
        other = await issue(admin, org, role=other_role,
                            departmentName="财务部" if other_role == "reviewer" else None)
        assert (await redeem(first, other["code"])).status_code == 409
        new = await issue(admin, org, role="reviewer", departmentName=" 技术部 ")
        assert (await redeem(third, tech["code"])).status_code == 404
        assert (await redeem(third, new["code"])).status_code == 200
        assert (await redeem(first, new["code"])).status_code == 404
        await sign_in(first)
        memberships = (await first.get(f"{API}/enterprises/me")).json()["data"]
        assert memberships[0]["departmentName"] == "技术部"
        data = (await admin.get(f"{API}/enterprises/join-codes")).json()["data"]
        assert {row["id"]: row["usedCount"] for row in data} == {
            tech["id"]: 1, second_link["id"]: 1, other["id"]: 0, new["id"]: 1,
        }
        assert all("code" not in row and "identityKey" not in row for row in data)
