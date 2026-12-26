"""Team join code APIs: issue, redeem, lifecycle and plaintext secrecy on temporary SQLite."""

import json
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from uuid import UUID

from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, update

from app.models.audit import AuditLog
from app.models.identity import EnterpriseMembership, TeamJoinCode
from app.tests.test_jobs_api import admin_organization, seed_hr

API = "/api/v1"
PASSWORD = "team-code-test-password"
JOIN_SHAPE = {
    "id",
    "role",
    "departmentId",
    "departmentName",
    "usedCount",
    "maxUses",
    "expiresAt",
    "revokedAt",
    "status",
}


def make_client(jobs_db):
    app, _ = jobs_db
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def register(client, email, role="enterprise", display_name="测试用户"):
    payload = {"email": email, "password": PASSWORD, "displayName": display_name, "role": role}
    response = await client.post(f"{API}/auth/register", json=payload)
    assert response.status_code == 201, response.text
    data = response.json()["data"]
    if role == "enterprise":
        client.test_login = {"email": email, "password": PASSWORD,
                             "identityKey": data["identityKey"]}
    return data["user"]


def scope(org, role="owner"):
    return {"X-Enterprise-Id": org["id"], "X-Enterprise-Role": role}


async def issue(client, org, **overrides):
    response = await client.post(
        f"{API}/enterprises/join-codes", json={"role": "hr"} | overrides, headers=scope(org)
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def redeem(client, code):
    return await client.post(f"{API}/enterprises/join", json={"code": code})


async def codes_of(client, org):
    response = await client.get(f"{API}/enterprises/join-codes", headers=scope(org))
    assert response.status_code == 200, response.text
    return {item["id"]: item for item in response.json()["data"]}


def assert_join_code(item, *, with_code=False):
    assert set(item) == JOIN_SHAPE | ({"code"} if with_code else set()), item
    if item["role"] == "reviewer":
        UUID(item["departmentId"])
        assert item["departmentName"]
    else:
        assert item["departmentId"] is None and item["departmentName"] is None
    assert item["status"] in {"active", "expired", "revoked", "full"}
    datetime.fromisoformat(item["expiresAt"].replace("Z", "+00:00"))
    return item


def assert_workspace(workspace, org, role, department=None):
    assert workspace["id"] == org["id"] and workspace["name"] == org["name"]
    assert workspace["code"] == org["code"] and len(workspace["code"]) == 8
    dept_id, dept_name = department if department else (None, None)
    assert (workspace["role"], workspace["departmentId"], workspace["departmentName"]) == (
        role,
        dept_id,
        dept_name,
    )


async def assert_secret_free(jobs_db, codes):
    needles = {c.lower() for c in codes} | {c.replace("-", "").lower() for c in codes}
    async with jobs_db[1]() as db:
        rows = (await db.scalars(select(TeamJoinCode))).all()
        events = (await db.scalars(select(AuditLog))).all()
        for row in rows:
            assert len(row.code_hash) == 64
            values = [str(getattr(row, c.key)).lower() for c in row.__table__.columns]
            assert not any(needle in value for value in values for needle in needles), row.id
        for event in events:
            leak = (
                event.action
                + str(event.resource_id or "")
                + json.dumps(event.details or {}, ensure_ascii=False)
            ).lower()
            assert not any(needle in leak for needle in needles), event.action
    assert any("code" in event.action or "join" in event.action for event in events)


async def test_owner_only_issue_hash_storage_and_single_active(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as other,
    ):
        await register(owner, "tc1-owner@example.com", display_name="甲所有者")
        org = await admin_organization(owner, "甲企业")
        await register(other, "tc1-other@example.com", display_name="乙所有者")
        other_org = await admin_organization(other, "乙企业")

        await seed_hr(jobs_db[0], org)
        hr = assert_join_code(await issue(owner, org, maxUses=1), with_code=True)
        assert hr["role"] == "hr" and hr["maxUses"] == 1 and hr["usedCount"] == 0
        delta = datetime.fromisoformat(hr["expiresAt"].replace("Z", "+00:00")) - datetime.now(UTC)
        assert timedelta(hours=23) < delta < timedelta(hours=25)
        assert hr["code"].startswith("HR-")
        compact = hr["code"].removeprefix("HR-").replace("-", "")
        assert len(compact) == 20 and compact.isalnum() and compact == compact.upper()

        tech = assert_join_code(
            await issue(owner, org, role="reviewer", departmentName="技术部"), with_code=True
        )
        finance = assert_join_code(
            await issue(owner, org, role="reviewer", departmentName="财务部"), with_code=True
        )
        assert len({hr["code"], tech["code"], finance["code"]}) == 3
        assert tech["code"].startswith("TECH-") and finance["code"].startswith("DEPT-")
        assert all(len(x["code"].split("-", 1)[1].replace("-", "")) == 20 for x in (tech, finance))
        listed = (await owner.get(f"{API}/enterprises/departments", headers=scope(org))).json()[
            "data"
        ]
        assert all(set(d) == {"id", "name"} for d in listed) and [d["name"] for d in listed] == [
            "技术部",
            "财务部",
        ]
        assert set(await codes_of(owner, org)) == {hr["id"], tech["id"], finance["id"]}

        # One active code per department or HR; malformed or over-range payloads never create codes.
        rejected = (
            {"role": "hr", "maxUses": 0},
            {"role": "hr", "maxUses": 2},
            {"role": "reviewer", "departmentName": "技术部", "maxUses": 2},
            {"role": "hr", "maxUses": 501},
            {"role": "hr", "validHours": 0},
            {"role": "hr", "validHours": 169},
            {"role": "admin"},
            {"role": "reviewer"},
            {"role": "hr", "departmentName": "技术部"},
            {"role": "reviewer", "departmentName": "部" * 61},
        )
        for payload in rejected:
            response = await owner.post(
                f"{API}/enterprises/join-codes", json=payload, headers=scope(org)
            )
            assert 400 <= response.status_code < 500, (payload, response.text)
        assert set(await codes_of(owner, org)) == {hr["id"], tech["id"], finance["id"]}

        # Another enterprise sees no codes here and cannot stop them.
        response = await other.post(
            f"{API}/enterprises/join-codes/{hr['id']}/revoke",
            json={},
            headers=scope(other_org),
        )
        assert response.status_code == 404, response.text
        assert await codes_of(other, other_org) == {}
        assert all(item["status"] == "active" for item in (await codes_of(owner, org)).values())
        next_hr = await issue(owner, org)
        next_tech = await issue(owner, org, role="reviewer", departmentName="技术部")
        after = await codes_of(owner, org)
        for old, new in ((hr, next_hr), (tech, next_tech)):
            assert after[old["id"]]["status"] == "revoked"
            assert after[new["id"]]["status"] == "active"
            assert (await redeem(other, old["code"])).status_code == 404
        assert after[finance["id"]]["status"] == "active"
        await assert_secret_free(
            jobs_db, [i["code"] for i in (hr, tech, finance, next_hr, next_tech)]
        )


async def test_preview_checks_membership_and_code_without_granting_or_reserving(jobs_db):
    async with make_client(jobs_db) as owner, make_client(jobs_db) as person:
        await register(owner, "preview-owner@example.com")
        org = await admin_organization(owner, "云杉科技")
        await seed_hr(jobs_db[0], org)
        await register(person, "preview-staff@example.com")
        tech = await issue(owner, org, role="reviewer", departmentName="技术部", maxUses=1)
        code = tech["code"]

        async def preview(value):
            return await person.post(f"{API}/enterprises/join/preview", json={"code": value})

        for _ in range(2):
            result = await preview(code.lower())
            assert result.status_code == 200
            assert "no-store" in result.headers["cache-control"]
            assert result.json()["data"] == {
                "name": org["name"], "role": "reviewer", "departmentName": "技术部",
            }
        for changed in (code[5:], "HR-" + code[5:]):
            assert (await preview(changed)).status_code == 404
            assert (await redeem(person, changed)).status_code == 404
        assert (await codes_of(owner, org))[tech["id"]]["usedCount"] == 0
        assert (await person.get(f"{API}/enterprises/me")).json()["data"] == []
        current = await issue(owner, org, role="reviewer", departmentName="技术部")
        assert (await redeem(person, code)).status_code == 404

        # Legacy codes still work. Even a label unlike the stored role has no authority.
        for compact in ("HR" + "A" * 20, "B" * 20):
            async with jobs_db[1]() as db:
                await db.execute(
                    update(TeamJoinCode).where(TeamJoinCode.id == UUID(current["id"])).values(
                        code_hash=sha256(compact.encode()).hexdigest()
                    )
                )
                await db.commit()
            assert (await preview(compact)).json()["data"]["role"] == "reviewer"
        assert (await redeem(person, "B" * 20)).json()["data"]["departmentName"] == "技术部"


async def test_redeem_roles_department_scope_and_no_extra_consumption(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as hr_client,
        make_client(jobs_db) as tech_client,
        make_client(jobs_db) as finance_client,
        make_client(jobs_db) as student_client,
        make_client(jobs_db) as other_owner,
    ):
        await register(owner, "tc2-owner@example.com", display_name="甲所有者")
        org = await admin_organization(owner, "甲企业")
        hr_user = await register(hr_client, "tc2-hr@example.com", display_name="人事")
        hr = await issue(owner, org)
        response = await redeem(hr_client, f" {hr['code'].lower()} ")
        assert response.status_code == 200, response.text
        assert_workspace(response.json()["data"], org, "hr")
        assert (await codes_of(owner, org))[hr["id"]]["usedCount"] == 1

        tech = await issue(owner, org, role="reviewer", departmentName="技术部")
        finance = await issue(owner, org, role="reviewer", departmentName="财务部")
        await register(other_owner, "tc2-other@example.com", display_name="乙所有者")
        other_org = await admin_organization(other_owner, "乙企业")
        tech_user = await register(tech_client, "tc2-tech@example.com", display_name="技术评审")
        fin_user = await register(finance_client, "tc2-fin@example.com", display_name="财务评审")
        await register(
            student_client, "tc2-student@example.com", role="student", display_name="学生"
        )

        messy = "-".join(
            tech["code"].replace("-", "")[cut : cut + 5].lower()
            for cut in range(0, len(tech["code"].replace("-", "")), 5)
        )
        # Duplicate redemption of the same active membership consumes nothing extra.
        assert (await redeem(hr_client, hr["code"])).status_code == 404
        assert (await codes_of(owner, org))[hr["id"]]["usedCount"] == 1

        response = await redeem(tech_client, messy)
        assert response.status_code == 200, response.text
        assert_workspace(response.json()["data"], org, "reviewer", (tech["departmentId"], "技术部"))
        mine = (await tech_client.get(f"{API}/enterprises/me")).json()["data"]
        assert next(v for v in mine if v["id"] == org["id"])["departmentName"] == "技术部"

        # A second active reviewer department inside one enterprise is refused without consuming.
        assert (await redeem(tech_client, finance["code"])).status_code in {403, 409}
        assert (await codes_of(owner, org))[finance["id"]]["usedCount"] == 0
        response = await redeem(finance_client, finance["code"])
        assert response.status_code == 200, response.text
        assert_workspace(
            response.json()["data"], org, "reviewer", (finance["departmentId"], "财务部")
        )

        expected = {hr_user["id"]: None, tech_user["id"]: "技术部", fin_user["id"]: "财务部"}
        staff = (
            await owner.get(f"{API}/enterprises/{org['id']}/staff", headers=scope(org))
        ).json()["data"]
        assert {s["userId"]: s["departmentName"] for s in staff} == expected
        scoped = (
            await tech_client.get(
                f"{API}/enterprises/{org['id']}/staff",
                headers=scope(org, "reviewer"),
            )
        ).json()["data"]
        assert {s["userId"] for s in scoped} == {hr_user["id"], tech_user["id"]}
        departments_view = await tech_client.get(
            f"{API}/enterprises/departments", headers=scope(org, "reviewer")
        )
        assert departments_view.status_code in {403, 404}

        team = (await owner.get(f"{API}/enterprises/hr-team", headers=scope(org))).json()["data"]
        roster = {m["userId"]: m for m in team["owned"][0]["members"]}
        assert roster[hr_user["id"]]["departmentName"] is None
        assert roster[tech_user["id"]]["departmentName"] == "技术部"
        assert (await hr_client.get(f"{API}/enterprises/hr-team")).json()["data"]["owned"][0][
            "role"
        ] == "hr"

        # Owners cannot join their own enterprise; students are unsuitable; neither consumes.
        unused = await issue(owner, org, role="reviewer", departmentName="运营部")
        self_join = await owner.post(
            f"{API}/enterprises/join", json={"code": unused["code"]}, headers=scope(org)
        )
        assert self_join.status_code in {403, 409}, self_join.text
        assert (await redeem(student_client, unused["code"])).status_code in {403, 409}
        assert (await codes_of(owner, org))[unused["id"]]["usedCount"] == 0
        assert (await codes_of(owner, org))[tech["id"]]["usedCount"] == 1

        # The 8-char enterprise code is never a join code.
        assert (await redeem(tech_client, org["code"])).status_code == 404

        # One person may join a second company; reviewer departments stay per enterprise.
        response = await redeem(hr_client, (await issue(other_owner, other_org))["code"])
        assert response.status_code == 200 and response.json()["data"]["id"] == other_org["id"]
        other_tech = await issue(other_owner, other_org, role="reviewer", departmentName="乙技术部")
        response = await redeem(tech_client, other_tech["code"])
        assert response.status_code == 200, response.text
        assert_workspace(
            response.json()["data"], other_org, "reviewer", (other_tech["departmentId"], "乙技术部")
        )
        assert response.json()["data"]["identityKey"]
        # The first signed-in workspace cannot list another enterprise's staff.
        mine = (await tech_client.get(f"{API}/enterprises/me")).json()["data"]
        assert {(v["id"], v["role"]) for v in mine} == {
            (org["id"], "reviewer"),
        }

        # First HR manages the selected team only. Department members cannot issue invitations.
        path = f"{API}/enterprises/join-codes"
        assert (await hr_client.get(path, headers=scope(org, "hr"))).status_code == 200
        assert (await hr_client.get(path, headers=scope(other_org, "hr"))).status_code == 403
        for client, role in ((tech_client, "reviewer"),):
            path = f"{API}/enterprises/join-codes"
            assert (await client.get(path, headers=scope(org, role))).status_code in {403, 404}
            body = (
                {"role": "hr"} if role == "hr" else {"role": "reviewer", "departmentName": "新部门"}
            )
            assert (await client.post(path, json=body, headers=scope(org, role))).status_code in {
                403,
                404,
            }
        revoke = await tech_client.post(
            f"{API}/enterprises/join-codes/{tech['id']}/revoke",
            json={},
            headers=scope(org, "reviewer"),
        )
        assert (
            revoke.status_code in {403, 404}
            and (await codes_of(owner, org))[tech["id"]]["status"] == "full"
        )

        await assert_secret_free(
            jobs_db, [hr["code"], tech["code"], finance["code"], other_tech["code"]]
        )


async def test_expiry_full_revocation_disable_and_rotation(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as first,
        make_client(jobs_db) as second,
        make_client(jobs_db) as third,
        make_client(jobs_db) as quitter,
    ):
        await register(owner, "tc3-owner@example.com", display_name="所有者")
        org = await admin_organization(owner, "甲企业")

        for index, client in enumerate((first, second, third)):
            await register(client, f"tc3-{index}@example.com")
        await seed_hr(jobs_db[0], org)
        user = await register(quitter, "tc3-quitter@example.com")
        limited = await issue(owner, org, role="reviewer", departmentName="财务部", maxUses=1)
        assert (await redeem(first, limited["code"])).status_code == 200
        assert (await redeem(second, limited["code"])).status_code == 404
        assert (await codes_of(owner, org))[limited["id"]]["status"] == "full"

        stopped = (
            await owner.post(
                f"{API}/enterprises/join-codes/{limited['id']}/revoke",
                json={},
                headers=scope(org),
            )
        ).json()["data"]
        assert stopped["status"] == "revoked" and stopped["revokedAt"]

        # Stopping the code never revokes the existing member.
        mine = (await first.get(f"{API}/enterprises/me")).json()["data"]
        assert [(v["role"], v["departmentName"]) for v in mine] == [("reviewer", "财务部")]
        fresh = await issue(owner, org)
        response = await redeem(second, fresh["code"])
        assert response.status_code == 200, response.text
        assert_workspace(response.json()["data"], org, "hr")
        revoke = await owner.post(
            f"{API}/enterprises/join-codes/{fresh['id']}/revoke", json={}, headers=scope(org)
        )
        assert revoke.status_code == 200, revoke.text
        assert (await redeem(third, fresh["code"])).status_code == 404

        # Revocation never evicts members who already redeemed.
        mine = (await second.get(f"{API}/enterprises/me")).json()["data"]
        assert [v["role"] for v in mine if v["id"] == org["id"]] == ["hr"]
        # Enterprises allow multiple HRs: issuing another HR code only retires the old code.
        duplicate = await owner.post(
            f"{API}/enterprises/join-codes", json={"role": "hr"}, headers=scope(org)
        )
        assert duplicate.status_code == 200, duplicate.text
        assert duplicate.json()["data"]["id"] != fresh["id"]
        statuses = await codes_of(owner, org)
        assert statuses[fresh["id"]]["status"] == "revoked"
        assert statuses[duplicate.json()["data"]["id"]]["status"] == "active"
        assert [v["role"] for v in mine if v["id"] == org["id"]] == ["hr"]

        expired = await issue(owner, org, role="reviewer", departmentName="运营部", validHours=1)
        async with jobs_db[1]() as db:
            await db.execute(
                update(TeamJoinCode)
                .where(TeamJoinCode.id == UUID(expired["id"]))
                .values(expires_at=datetime.now(UTC) - timedelta(days=1))
            )
            await db.commit()
        assert (await redeem(quitter, expired["code"])).status_code == 404

        # A member disabled after redeeming cannot reuse the still-active reviewer code.
        dept_code = await issue(owner, org, role="reviewer", departmentName="技术部")
        assert (await redeem(quitter, dept_code["code"])).status_code == 200
        async with jobs_db[1]() as db:
            await db.execute(
                update(EnterpriseMembership)
                .where(EnterpriseMembership.user_id == UUID(user["id"]))
                .values(is_active=False)
            )
            await db.commit()
        assert (await redeem(quitter, dept_code["code"])).status_code == 401
        assert (await codes_of(owner, org))[dept_code["id"]]["usedCount"] == 1

        statuses = await codes_of(owner, org)
        order = (limited["id"], fresh["id"], expired["id"], dept_code["id"])
        assert [statuses[i]["status"] for i in order] == ["revoked", "revoked", "expired", "full"]
        await assert_secret_free(
            jobs_db, [limited["code"], fresh["code"], expired["code"], dept_code["code"]]
        )


async def test_separate_links_admit_multiple_hrs_and_block_reuse(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as first,
        make_client(jobs_db) as second,
        make_client(jobs_db) as third,
        make_client(jobs_db) as fourth,
    ):
        await register(owner, "tc4-owner@example.com", display_name="所有者")
        org = await admin_organization(owner, "甲企业")
        for index, client in enumerate((first, second, third, fourth)):
            await register(client, f"tc4-hr-{index}@example.com")

        issued = []
        for client in (first, second, third, fourth):
            link = await issue(owner, org)
            assert link["role"] == "hr" and link["maxUses"] == 1
            issued.append(link["code"])
            if client is not first:
                assert (await redeem(first, link["code"])).status_code == 409
            response = await redeem(client, link["code"])
            assert response.status_code == 200, response.text
            assert_workspace(response.json()["data"], org, "hr")
            assert (await redeem(client, link["code"])).status_code == 404
            assert (await redeem(fourth, link["code"])).status_code == 404
            preview = await client.post(
                f"{API}/enterprises/join/preview", json={"code": link["code"]}
            )
            assert preview.status_code == 404
            seen = (await codes_of(owner, org))[link["id"]]
            assert seen["usedCount"] == 1 and seen["status"] == "full"

        staff = (
            await owner.get(f"{API}/enterprises/{org['id']}/staff", headers=scope(org))
        ).json()["data"]
        assert len(staff) == 4 and all(s["role"] == "hr" for s in staff)
        team = (await owner.get(f"{API}/enterprises/hr-team", headers=scope(org))).json()["data"]
        members = team["owned"][0]["members"]
        assert sum(m["role"] == "owner" for m in members) == 1
        assert {m["userId"] for m in members if m["role"] == "hr"} == {
            s["userId"] for s in staff
        }
        await assert_secret_free(jobs_db, issued)


async def test_old_shared_invitation_cannot_be_reused_and_never_changes_prior_members(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as active,
        make_client(jobs_db) as newcomer,
    ):
        await register(owner, "legacy-owner@example.com")
        org = await admin_organization(owner)
        await register(active, "legacy-staff@example.com")
        await register(newcomer, "legacy-new@example.com")
        link = await issue(owner, org)
        async with jobs_db[1]() as db:
            await db.execute(
                update(TeamJoinCode).where(TeamJoinCode.id == UUID(link["id"])).values(max_uses=8)
            )
            await db.commit()
        assert (await redeem(active, link["code"])).status_code == 200
        assert (await redeem(newcomer, link["code"])).status_code == 404
        summary = (await codes_of(owner, org))[link["id"]]
        assert (summary["maxUses"], summary["usedCount"], summary["status"]) == (8, 1, "full")
        assert (await newcomer.get(f"{API}/enterprises/me")).json()["data"] == []
        assert (await active.get(f"{API}/enterprises/me")).json()["data"][0]["id"] == org["id"]
        fresh = await issue(owner, org)
        for suffix in ("/preview", ""):
            path = f"{API}/enterprises/join{suffix}"
            altered = {"code": fresh["code"], "role": "reviewer", "enterpriseId": org["id"]}
            result = await newcomer.post(path, json=altered)
            assert result.status_code == 422 and fresh["code"] not in result.text
        assert (await codes_of(owner, org))[fresh["id"]]["usedCount"] == 0
        assert (await redeem(newcomer, fresh["code"])).status_code == 200
