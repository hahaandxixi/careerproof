"""Workspace 角色边界：owner 只管理团队，加入码按身份授予访问，分工即时收窄。"""

from uuid import uuid4

from httpx import ASGITransport, AsyncClient

from app.tests.test_jobs_api import admin_organization, job_payload

PASSWORD = "workspace-test-password"


async def register(client, email, role="enterprise"):
    response = await client.post(
        "/api/v1/auth/register",
        json={
            "email": email,
            "password": PASSWORD,
            "displayName": "测试用户",
            "role": role,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]["user"]


async def issue_and_join(owner, member, enterprise_id, role, department_name="技术部"):
    payload = {"role": role}
    if role == "reviewer":
        payload["departmentName"] = department_name
    issued = await owner.post(
        "/api/v1/enterprises/join-codes",
        headers=scope(enterprise_id, "owner"),
        json=payload,
    )
    assert issued.status_code == 200, issued.text
    issued_data = issued.json()["data"]
    joined = await member.post(
        "/api/v1/enterprises/join",
        json={"code": issued_data["code"]},
    )
    assert joined.status_code == 200, joined.text
    workspace = joined.json()["data"]
    assert workspace["id"] == enterprise_id and workspace["role"] == role
    assert len(workspace["code"]) == 8
    if role == "reviewer":
        assert workspace["departmentId"] == issued_data["departmentId"]
        assert workspace["departmentName"] == department_name
    else:
        assert workspace["departmentId"] is None and workspace["departmentName"] is None
    return workspace


def scope(enterprise_id, role):
    return {"X-Enterprise-Id": enterprise_id, "X-Enterprise-Role": role}


async def test_owner_without_hr_role_cannot_publish_or_read_applicants(jobs_db):
    """企业码只查找已有成员关系，不能加入；owner 只保留团队管理。"""
    app, _factory = jobs_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as hr,
        AsyncClient(transport=transport, base_url="http://test") as outsider,
    ):
        await register(owner, "ws-owner@example.com")
        org = await admin_organization(owner, "角色边界企业")
        assert org["role"] == "owner"
        await register(outsider, "ws-outsider@example.com")

        guessed = await outsider.post("/api/v1/enterprises/resolve", json={"code": org["code"]})
        assert guessed.status_code == 404 and guessed.json()["code"] == 4049
        assert (await outsider.get("/api/v1/enterprises/me")).json()["data"] == []
        assert (await outsider.get("/api/v1/workspace/jobs")).status_code == 403
        assert (
            await owner.post("/api/v1/enterprises/resolve", json={"code": "GUESS001"})
        ).status_code == 404
        resolved = (
            await owner.post("/api/v1/enterprises/resolve", json={"code": org["code"].lower()})
        ).json()["data"]
        assert [(item["id"], item["role"]) for item in resolved] == [(org["id"], "owner")]

        await register(hr, "ws-hr@example.com")
        await issue_and_join(owner, hr, org["id"], "hr")
        listed = await owner.get(
            "/api/v1/enterprises/join-codes", headers=scope(org["id"], "owner")
        )
        assert listed.status_code == 200, listed.text
        assert listed.json()["data"] and all("code" not in row for row in listed.json()["data"])

        created = await hr.post(
            "/api/v1/jobs", headers=scope(org["id"], "hr"), json=job_payload(org)
        )
        assert created.status_code == 201, created.text
        job = created.json()["data"]

        denied = await owner.post(
            "/api/v1/jobs", headers=scope(org["id"], "owner"), json=job_payload(org)
        )
        assert denied.status_code == 403 and denied.json()["code"] == 4034
        assert (
            await owner.patch(
                f"/api/v1/jobs/{job['id']}",
                headers=scope(org["id"], "owner"),
                json={"status": "closed"},
            )
        ).status_code == 404
        assert (
            await owner.get("/api/v1/jobs/mine", headers=scope(org["id"], "owner"))
        ).json()["data"]["total"] == 0
        applicants = await owner.get(
            f"/api/v1/jobs/{job['id']}/applications", headers=scope(org["id"], "owner")
        )
        assert applicants.status_code == 404 and applicants.json()["code"] == 4040
        summaries = (
            await owner.get("/api/v1/workspace/jobs", headers=scope(org["id"], "owner"))
        ).json()["data"]
        assert summaries[0]["city"] == job["city"]
        assert summaries[0]["employmentType"] == job["employmentType"]
        assert [(item["jobId"], item["title"]) for item in summaries] == [
            (job["id"], job["title"]),
        ]


async def test_multi_role_optin_requires_explicit_scope_selection(jobs_db):
    """一个密钥只绑定一家企业的一个身份，不能通过切换请求头进入另一个身份。"""
    app, _factory = jobs_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as member,
        AsyncClient(transport=transport, base_url="http://test") as hr,
    ):
        await register(owner, "ws-multi-owner@example.com")
        org = await admin_organization(owner, "多身份企业")
        await register(member, "ws-multi@example.com")
        other = await admin_organization(member, "成员自有企业")
        hr_user = await register(hr, "ws-multi-hr@example.com")

        # 未加入目标企业前，显式指向该企业身份也无效。
        assert (
            await member.get("/api/v1/workspace/jobs", headers=scope(org["id"], "reviewer"))
        ).status_code == 403
        assert [
            (item["id"], item["role"])
            for item in (await member.get("/api/v1/enterprises/me")).json()["data"]
        ] == [(other["id"], "owner")]

        await issue_and_join(owner, hr, org["id"], "hr")
        additional = await issue_and_join(owner, member, org["id"], "reviewer")
        assert (await member.get(
            "/api/v1/workspace/jobs", headers=scope(org["id"], "reviewer")
        )).status_code == 403
        response = await member.post("/api/v1/auth/login", json={
            "email": "ws-multi@example.com", "password": PASSWORD,
            "identityKey": additional["identityKey"],
        })
        assert response.status_code == 200

        mine = (await member.get("/api/v1/enterprises/me")).json()["data"]
        assert sorted((item["id"], item["role"]) for item in mine) == sorted(
            [
                (org["id"], "reviewer"),
            ]
        )
        denied_code = await member.post(
            "/api/v1/enterprises/join-codes",
            headers=scope(org["id"], "reviewer"),
            json={"role": "hr"},
        )
        assert denied_code.status_code == 403
        # 无请求头仍由密钥锁定当前企业身份。
        assert (await member.get("/api/v1/workspace/jobs")).status_code == 200

        created = await hr.post(
            "/api/v1/jobs", headers=scope(org["id"], "hr"), json=job_payload(org)
        )
        assert created.status_code == 201, created.text
        job = created.json()["data"]
        departments = (
            await owner.get("/api/v1/enterprises/departments", headers=scope(org["id"], "owner"))
        ).json()["data"]
        department_id = next(row["id"] for row in departments if row["name"] == "技术部")
        owner_headers = scope(org["id"], "owner")
        version = (
            await owner.get("/api/v1/workspace/jobs", headers=owner_headers)
        ).json()["data"][0]["version"]
        reviewer_headers = scope(org["id"], "reviewer")
        assert (
            await member.get("/api/v1/workspace/jobs", headers=reviewer_headers)
        ).json()["data"] == []
        assigned = await owner.put(
            f"/api/v1/workspace/jobs/{job['id']}",
            headers=owner_headers,
            json={
                "departmentId": department_id,
                "hrId": hr_user["id"],
                "version": version,
            },
        )
        assert assigned.status_code == 200, assigned.text

        hr_rows = (
            await hr.get("/api/v1/workspace/jobs", headers=scope(org["id"], "hr"))
        ).json()["data"]
        assert [item["jobId"] for item in hr_rows] == [job["id"]]
        reviewer_rows = (
            await member.get("/api/v1/workspace/jobs", headers=reviewer_headers)
        ).json()["data"]
        assert [item["jobId"] for item in reviewer_rows] == [job["id"]]
        assert {"city", "employmentType"}.isdisjoint(reviewer_rows[0])
        assert (await member.get(
            "/api/v1/workspace/jobs", headers=scope(other["id"], "owner")
        )).status_code == 403
        assert (
            await member.get("/api/v1/workspace/jobs", headers=scope(org["id"], "owner"))
        ).status_code == 403
        assert (
            await member.get("/api/v1/workspace/jobs", headers=scope(other["id"], "hr"))
        ).status_code == 403
        denied = await member.post(
            "/api/v1/jobs", headers=scope(other["id"], "owner"), json=job_payload(other)
        )
        assert denied.status_code == 403 and denied.json()["code"] == 4033


async def test_assignment_scope_reassignment_and_last_owner_guard(jobs_db):
    """分工只认本企业部门与在职 HR；改派即时收窄可见范围；最后一名 owner 不可被停用。"""
    app, _factory = jobs_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as hr,
        AsyncClient(transport=transport, base_url="http://test") as reviewer,
        AsyncClient(transport=transport, base_url="http://test") as stranger,
    ):
        owner_user = await register(owner, "ws-assign-owner@example.com")
        org = await admin_organization(owner, "分工边界企业")
        hr_user = await register(hr, "ws-assign-hr@example.com")
        await issue_and_join(owner, hr, org["id"], "hr")
        reviewer_user = await register(reviewer, "ws-assign-reviewer@example.com")
        await issue_and_join(owner, reviewer, org["id"], "reviewer")
        stranger_user = await register(stranger, "ws-assign-stranger@example.com")
        await admin_organization(stranger, "外企业")

        created = await hr.post(
            "/api/v1/jobs", headers=scope(org["id"], "hr"), json=job_payload(org)
        )
        assert created.status_code == 201, created.text
        job = created.json()["data"]
        owner_headers = scope(org["id"], "owner")
        departments = (
            await owner.get("/api/v1/enterprises/departments", headers=owner_headers)
        ).json()["data"]
        department_id = next(row["id"] for row in departments if row["name"] == "技术部")
        version = (
            await owner.get("/api/v1/workspace/jobs", headers=owner_headers)
        ).json()["data"][0]["version"]

        for hr_id in (owner_user["id"], stranger_user["id"]):
            rejected = await owner.put(
                f"/api/v1/workspace/jobs/{job['id']}",
                headers=owner_headers,
                json={
                    "departmentId": department_id,
                    "hrId": hr_id,
                    "version": version,
                },
            )
            assert rejected.status_code == 409 and rejected.json()["code"] == 4098
        unknown_department = await owner.put(
            f"/api/v1/workspace/jobs/{job['id']}",
            headers=owner_headers,
            json={
                "departmentId": str(uuid4()),
                "hrId": hr_user["id"],
                "version": version,
            },
        )
        assert (
            unknown_department.status_code == 409
            and unknown_department.json()["code"] == 4098
        )

        reviewer_headers = scope(org["id"], "reviewer")
        assert (
            await reviewer.get("/api/v1/workspace/jobs", headers=reviewer_headers)
        ).json()["data"] == []
        assigned = await owner.put(
            f"/api/v1/workspace/jobs/{job['id']}",
            headers=owner_headers,
            json={
                "departmentId": department_id,
                "hrId": hr_user["id"],
                "version": version,
            },
        )
        assert assigned.status_code == 200, assigned.text
        assert assigned.json()["data"]["departmentId"] == department_id
        assert assigned.json()["data"]["departmentName"] == "技术部"
        assert assigned.json()["data"]["city"] == job["city"]
        assert assigned.json()["data"]["employmentType"] == job["employmentType"]
        assert assigned.json()["data"]["hrId"] == hr_user["id"]

        staff = (
            await owner.get(
                f"/api/v1/enterprises/{org['id']}/staff", headers=owner_headers
            )
        ).json()["data"]
        assert {
            (row["userId"], row["role"], row["departmentId"], row["departmentName"])
            for row in staff
        } == {
            (hr_user["id"], "hr", None, None),
            (reviewer_user["id"], "reviewer", department_id, "技术部"),
        }
        visible = (
            await reviewer.get("/api/v1/workspace/jobs", headers=reviewer_headers)
        ).json()["data"]
        assert [item["jobId"] for item in visible] == [job["id"]]

        reassigned = await owner.put(
            f"/api/v1/workspace/jobs/{job['id']}",
            headers=owner_headers,
            json={
                "departmentId": None,
                "hrId": hr_user["id"],
                "version": version + 1,
            },
        )
        assert reassigned.status_code == 200, reassigned.text
        assert reassigned.json()["data"]["departmentId"] is None
        assert (
            await reviewer.get("/api/v1/workspace/jobs", headers=reviewer_headers)
        ).json()["data"] == []
        stale = await owner.put(
            f"/api/v1/workspace/jobs/{job['id']}",
            headers=owner_headers,
            json={
                "departmentId": department_id,
                "hrId": hr_user["id"],
                "version": version,
            },
        )
        assert stale.status_code == 409

        team = (
            await owner.get("/api/v1/enterprises/hr-team", headers=owner_headers)
        ).json()["data"]
        owned = next(row for row in team["owned"] if row["enterpriseId"] == org["id"])
        memberships = {row["userId"]: row["membershipId"] for row in owned["members"]}
        deactivated = await owner.post(
            f"/api/v1/enterprises/{org['id']}/hr-members/"
            f"{memberships[reviewer_user['id']]}/deactivate",
            params={"confirmLastMember": True},
            headers=owner_headers,
        )
        assert deactivated.status_code == 200, deactivated.text
        assert (
            await reviewer.get("/api/v1/workspace/jobs", headers=reviewer_headers)
        ).status_code == 401
        assert (await reviewer.get("/api/v1/enterprises/me")).status_code == 401

        latest = (
            await owner.get("/api/v1/workspace/jobs", headers=owner_headers)
        ).json()["data"][0]["version"]
        for hr_id in (reviewer_user["id"], stranger_user["id"]):
            rejected = await owner.put(
                f"/api/v1/workspace/jobs/{job['id']}",
                headers=owner_headers,
                json={
                    "departmentId": department_id,
                    "hrId": hr_id,
                    "version": latest,
                },
            )
            assert rejected.status_code == 409 and rejected.json()["code"] == 4098

        last_owner = await owner.post(
            f"/api/v1/enterprises/{org['id']}/hr-members/"
            f"{memberships[owner_user['id']]}/deactivate",
            headers=owner_headers,
        )
        assert last_owner.status_code == 409 and last_owner.json()["code"] == 4098
        hijack = await hr.post(
            f"/api/v1/enterprises/{org['id']}/hr-members/"
            f"{memberships[owner_user['id']]}/deactivate",
            headers=scope(org["id"], "hr"),
        )
        assert hijack.status_code == 404
