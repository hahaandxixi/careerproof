"""一个密钥只允许操作对应企业和身份，更换请求头无效。"""

from uuid import UUID

from httpx import ASGITransport, AsyncClient

from app.models.analysis import AnalysisTask
from app.tests.test_jobs_api import admin_organization as organization
from app.tests.test_jobs_api import register, sign_in

API = "/api/v1"


def make_client(jobs_db):
    app, _ = jobs_db
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


def scope(org, role="owner"):
    return {"X-Enterprise-Id": org["id"], "X-Enterprise-Role": role}


async def call(client, method, path, *, expected=200, headers=None, **kwargs):
    response = await client.request(method, f"{API}{path}", headers=headers, **kwargs)
    assert response.status_code == expected, response.text
    return response.json()["data"] if expected == 200 else None


def membership(team, org, user_id):
    owned = next(row for row in team["owned"] if row["enterpriseId"] == org["id"])
    return next(row["membershipId"] for row in owned["members"] if row["userId"] == user_id)


async def test_dual_owner_needs_selection_and_manages_only_selected_enterprise(jobs_db):
    async with (
        make_client(jobs_db) as boss,
        make_client(jobs_db) as hr_a,
        make_client(jobs_db) as hr_b,
        make_client(jobs_db) as reviewer,
    ):
        boss_user = await register(boss, "scope-boss@example.com")
        org_a = await organization(boss, "甲企业")
        org_b = await organization(boss, "乙企业")
        hr_a_user = await register(hr_a, "scope-hr-a@example.com")
        hr_b_user = await register(hr_b, "scope-hr-b@example.com")
        reviewer_user = await register(reviewer, "scope-reviewer@example.com")
        code_hr_a = await call(
            boss, "POST", "/enterprises/join-codes", headers=scope(org_a), json={"role": "hr"}
        )
        await call(hr_a, "POST", "/enterprises/join", json={"code": code_hr_a["code"]})
        rev_code_a = await call(
            boss,
            "POST",
            "/enterprises/join-codes",
            headers=scope(org_a),
            json={"role": "reviewer", "departmentName": "技术部"},
        )
        await call(reviewer, "POST", "/enterprises/join", json={"code": rev_code_a["code"]})
        await sign_in(boss, org_b["identityKey"])
        code_hr_b = await call(
            boss, "POST", "/enterprises/join-codes", headers=scope(org_b), json={"role": "hr"}
        )
        await call(hr_b, "POST", "/enterprises/join", json={"code": code_hr_b["code"]})
        await sign_in(boss)
        team_a = await call(boss, "GET", "/enterprises/hr-team", headers=scope(org_a))
        hr_membership = membership(team_a, org_a, hr_a_user["id"])
        async with jobs_db[1]() as db:
            task = AnalysisTask(created_by=UUID(boss_user["id"]), task_type="job_match")
            db.add(task)
            await db.commit()
            task_id = str(task.id)

        me = await call(boss, "GET", "/enterprises/me")
        assert {(r["id"], r["role"]) for r in me} == {
            (org_a["id"], "owner"),
        }
        for method, path, kwargs in (
            ("GET", "/enterprises/hr-team", {}),
            ("GET", f"/enterprises/{org_a['id']}/staff", {}),
            ("GET", "/enterprises/join-codes", {}),
            ("POST", "/enterprises/join-codes", {"json": {"role": "hr"}}),
            ("GET", f"/analysis-tasks/{task_id}", {}),
            ("GET", "/workspace/jobs", {}),
            (
                "POST",
                f"/enterprises/{org_a['id']}/hr-members/{hr_membership}/deactivate",
                {"json": {}},
            ),
        ):
            await call(boss, method, path, headers=scope(org_b), expected=403, **kwargs)

        a_owner, b_owner = scope(org_a), scope(org_b)
        team_a = await call(boss, "GET", "/enterprises/hr-team", headers=a_owner)
        assert [row["enterpriseId"] for row in team_a["owned"]] == [org_a["id"]]
        staff_a = await call(boss, "GET", f"/enterprises/{org_a['id']}/staff", headers=a_owner)
        assert {(r["userId"], r["role"]) for r in staff_a} == {
            (hr_a_user["id"], "hr"),
            (reviewer_user["id"], "reviewer"),
        }
        await call(boss, "GET", f"/enterprises/{org_b['id']}/staff", expected=404, headers=a_owner)
        codes_a = await call(boss, "GET", "/enterprises/join-codes", headers=a_owner)
        assert {row["id"] for row in codes_a} == {code_hr_a["id"], rev_code_a["id"]}

        await sign_in(boss, org_b["identityKey"])
        staff_b = await call(boss, "GET", f"/enterprises/{org_b['id']}/staff", headers=b_owner)
        assert {(r["userId"], r["role"]) for r in staff_b} == {(hr_b_user["id"], "hr")}
        await call(boss, "GET", f"/enterprises/{org_a['id']}/staff", expected=404, headers=b_owner)
        await call(
            boss,
            "POST",
            f"/enterprises/join-codes/{rev_code_a['id']}/revoke",
            expected=404,
            headers=b_owner,
            json={},
        )
        await call(
            boss,
            "POST",
            f"/enterprises/{org_a['id']}/hr-members/{hr_membership}/deactivate",
            expected=404,
            headers=b_owner,
            json={},
        )
        await call(
            boss,
            "POST",
            "/enterprises/join-codes",
            headers=b_owner,
            json={"role": "reviewer", "departmentName": "市场部"},
        )
        await sign_in(boss)
        codes_a = await call(boss, "GET", "/enterprises/join-codes", headers=a_owner)
        assert {row["id"]: row["status"] for row in codes_a} == {
            code_hr_a["id"]: "full",
            rev_code_a["id"]: "active",
        }
        await call(
            boss,
            "POST",
            f"/enterprises/{org_a['id']}/hr-members/{hr_membership}/deactivate",
            params={"confirmLastMember": True},
            headers=a_owner,
            json={},
        )
        staff_a = await call(boss, "GET", f"/enterprises/{org_a['id']}/staff", headers=a_owner)
        assert all(row["userId"] != hr_a_user["id"] for row in staff_a)


async def test_reviewer_in_a_owner_in_b_stays_in_selected_scope(jobs_db):
    async with (
        make_client(jobs_db) as owner_a,
        make_client(jobs_db) as dual,
        make_client(jobs_db) as hr_a,
    ):
        await register(owner_a, "scope-owner-a@example.com")
        org_a = await organization(owner_a, "甲企业")
        hr_a_user = await register(hr_a, "scope-owner-a-hr@example.com")
        code_hr_a = await call(
            owner_a, "POST", "/enterprises/join-codes", headers=scope(org_a), json={"role": "hr"}
        )
        await call(hr_a, "POST", "/enterprises/join", json={"code": code_hr_a["code"]})
        tech_a = await call(
            owner_a,
            "POST",
            "/enterprises/join-codes",
            headers=scope(org_a),
            json={"role": "reviewer", "departmentName": "技术部"},
        )
        hr_membership = membership(
            await call(owner_a, "GET", "/enterprises/hr-team", headers=scope(org_a)),
            org_a,
            hr_a_user["id"],
        )
        dual_user = await register(dual, "scope-dual@example.com")
        org_b = await organization(dual, "乙企业")
        second = await call(dual, "POST", "/enterprises/join", json={"code": tech_a["code"]})
        code_b = await call(
            dual,
            "POST",
            "/enterprises/join-codes",
            headers=scope(org_b),
            json={"role": "hr"},
        )

        await sign_in(dual, second["identityKey"])
        me = await call(dual, "GET", "/enterprises/me")
        assert {(r["id"], r["role"], r["departmentName"]) for r in me} == {
            (org_a["id"], "reviewer", "技术部"),
        }
        for method, path, kwargs in (
            ("GET", "/enterprises/hr-team", {}),
            ("GET", f"/enterprises/{org_a['id']}/staff", {}),
            ("GET", "/enterprises/join-codes", {}),
            ("GET", "/workspace/jobs", {}),
            (
                "POST",
                f"/enterprises/{org_a['id']}/hr-members/{hr_membership}/deactivate",
                {"json": {}},
            ),
        ):
            await call(dual, method, path, headers=scope(org_b), expected=403, **kwargs)
        for org, role in ((org_a, "owner"), (org_b, "reviewer")):
            await call(dual, "GET", "/enterprises/hr-team", expected=403, headers=scope(org, role))

        a_reviewer, b_owner = scope(org_a, "reviewer"), scope(org_b)
        team_view = await call(dual, "GET", "/enterprises/hr-team", headers=a_reviewer)
        assert team_view["owned"] == [] and [
            (r["enterpriseId"], r["role"]) for r in team_view["joined"]
        ] == [(org_a["id"], "reviewer")]
        staff_a = await call(dual, "GET", f"/enterprises/{org_a['id']}/staff", headers=a_reviewer)
        assert {(r["userId"], r["role"], r["departmentName"]) for r in staff_a} == {
            (hr_a_user["id"], "hr", None),
            (dual_user["id"], "reviewer", "技术部"),
        }
        await call(
            dual, "GET", f"/enterprises/{org_b['id']}/staff", expected=404, headers=a_reviewer
        )
        await call(dual, "GET", "/enterprises/join-codes", expected=403, headers=a_reviewer)
        await call(
            dual,
            "POST",
            "/enterprises/join-codes",
            expected=403,
            headers=a_reviewer,
            json={"role": "hr"},
        )
        await call(dual, "GET", "/workspace/jobs", headers=a_reviewer)

        await sign_in(dual)
        team_b = await call(dual, "GET", "/enterprises/hr-team", headers=b_owner)
        assert [row["enterpriseId"] for row in team_b["owned"]] == [org_b["id"]]
        owner_b_membership = membership(team_b, org_b, dual_user["id"])
        await call(
            dual,
            "POST",
            f"/enterprises/{org_b['id']}/hr-members/{owner_b_membership}/deactivate",
            expected=403,
            headers=a_reviewer,
            json={},
        )
        await call(dual, "GET", f"/enterprises/{org_a['id']}/staff", expected=404, headers=b_owner)
        assert await call(dual, "GET", f"/enterprises/{org_b['id']}/staff", headers=b_owner) == []
        codes_b = await call(dual, "GET", "/enterprises/join-codes", headers=b_owner)
        assert {row["id"] for row in codes_b} == {code_b["id"]}
        await call(
            dual,
            "POST",
            f"/enterprises/join-codes/{tech_a['id']}/revoke",
            expected=404,
            headers=b_owner,
            json={},
        )
        await call(
            dual,
            "POST",
            f"/enterprises/{org_a['id']}/hr-members/{hr_membership}/deactivate",
            expected=404,
            headers=b_owner,
            json={},
        )
        codes_a = await call(owner_a, "GET", "/enterprises/join-codes", headers=scope(org_a))
        assert {row["id"]: row["status"] for row in codes_a} == {
            code_hr_a["id"]: "full",
            tech_a["id"]: "active",
        }
        team_a = await call(owner_a, "GET", "/enterprises/hr-team", headers=scope(org_a))
        assert membership(team_a, org_a, hr_a_user["id"]) == hr_membership
