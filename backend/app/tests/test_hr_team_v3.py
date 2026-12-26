"""HR team roster, suspension and join-code boundary tests on temporary SQLite."""

from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import select

from app.models.audit import AuditLog
from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership, HrInvitation
from app.tests.test_jobs_api import admin_organization, seed_hr, sign_in
from app.tests.test_team_codes import (
    API,
    assert_join_code,
    assert_secret_free,
    assert_workspace,
    codes_of,
    issue,
    make_client,
    redeem,
    register,
    scope,
)


def assert_uuid(value):
    assert isinstance(value, str), value
    UUID(value)


def parse_time(value):
    assert isinstance(value, str), value
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def assert_team_shape(team, account_id):
    assert set(team) == {"accountId", "owned", "joined", "invitations"}
    assert team["accountId"] == account_id
    assert_uuid(team["accountId"])
    assert isinstance(team["owned"], list)
    assert isinstance(team["joined"], list)
    assert team["invitations"] == []

    for owned in team["owned"]:
        assert set(owned) == {"enterpriseId", "name", "role", "members", "pending"}
        assert owned["role"] in {"owner", "hr"}
        assert_uuid(owned["enterpriseId"])
        assert isinstance(owned["name"], str)
        assert owned["pending"] == []
        for member in owned["members"]:
            assert set(member) == {
                "membershipId",
                "userId",
                "role",
                "displayName",
                "departmentName",
            }
            assert_uuid(member["membershipId"])
            assert_uuid(member["userId"])
            assert member["role"] in {"owner", "hr", "reviewer"}
            assert isinstance(member["displayName"], str)
            assert member["departmentName"] is None or isinstance(
                member["departmentName"], str
            )

    for joined in team["joined"]:
        assert set(joined) == {"enterpriseId", "name", "role"}
        assert_uuid(joined["enterpriseId"])
        assert isinstance(joined["name"], str)
        assert joined["role"] in {"hr", "reviewer"}


async def get_team(client, account_id, org, role="owner"):
    response = await client.get(
        f"{API}/enterprises/hr-team", headers=scope(org, role)
    )
    assert response.status_code == 200, response.text
    assert "no-store" in response.headers["cache-control"]
    data = response.json()["data"]
    assert_team_shape(data, account_id)
    return data


def owned_for(team, enterprise_id):
    matches = [o for o in team["owned"] if o["enterpriseId"] == enterprise_id]
    assert len(matches) == 1, team
    return matches[0]


def member_for(team, enterprise_id, user_id):
    members = [
        m
        for m in owned_for(team, enterprise_id)["members"]
        if m["userId"] == user_id
    ]
    assert len(members) == 1, team
    return members[0]


async def test_founder_hr_can_staff_new_enterprise(jobs_db):
    async with make_client(jobs_db) as first, make_client(jobs_db) as reviewer:
        await register(first, "first-hr@example.com")
        await register(reviewer, "department@example.com")
        created = await first.post(f"{API}/enterprises", json={"name": "新企业", "startAsHr": True})
        assert created.status_code == 201
        org = created.json()["data"]
        assert org["role"] == "hr" and org["canManageTeam"] is True
        assert (await first.get(f"{API}/enterprises/me")).json()["data"][0]["canManageTeam"]
        codes = f"{API}/enterprises/join-codes"
        invitation = await first.post(codes, json={"role": "reviewer", "departmentName": "市场部"})
        assert invitation.status_code == 200
        assert (await redeem(reviewer, invitation.json()["data"]["code"])).status_code == 200
        assert (await reviewer.get(codes)).status_code == 403
        team = (await first.get(f"{API}/enterprises/hr-team")).json()["data"]
        members = owned_for(team, org["id"])["members"]
        assert len(members) == 2
        member = next(m for m in members if m["departmentName"] == "市场部")
        path = f"{API}/enterprises/{org['id']}/hr-members/{member['membershipId']}/deactivate"
        assert (await first.post(path)).status_code == 409
        assert (await first.post(path + "?confirmLastMember=true")).status_code == 200
        assert (await reviewer.get(f"{API}/enterprises/hr-team")).status_code in (401, 403)


async def test_owner_roster_and_non_owner_views(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as hr,
        make_client(jobs_db) as reviewer,
        make_client(jobs_db) as student,
    ):
        owner_user = await register(
            owner, "roster-owner@example.com", display_name="企业所有者"
        )
        org = await admin_organization(owner, "甲企业")
        hr_user = await register(hr, "roster-hr@example.com", display_name="人事成员")
        reviewer_user = await register(
            reviewer, "roster-reviewer@example.com", display_name="技术评审"
        )
        student_user = await register(
            student, "roster-student@example.com", role="student", display_name="学生"
        )

        hr_code = await issue(owner, org)
        assert_join_code(hr_code, with_code=True)
        assert hr_code["role"] == "hr" and hr_code["maxUses"] == 1
        assert hr_code["departmentId"] is None and hr_code["departmentName"] is None
        assert parse_time(hr_code["expiresAt"]) > datetime.now(UTC)
        response = await redeem(hr, hr_code["code"])
        assert response.status_code == 200, response.text
        assert_workspace(response.json()["data"], org, "hr")

        tech_code = await issue(owner, org, role="reviewer", departmentName="技术部")
        assert_join_code(tech_code, with_code=True)
        response = await redeem(reviewer, tech_code["code"])
        assert response.status_code == 200, response.text
        assert_workspace(
            response.json()["data"],
            org,
            "reviewer",
            (tech_code["departmentId"], "技术部"),
        )

        team = await get_team(owner, owner_user["id"], org)
        owned = owned_for(team, org["id"])
        assert owned["name"] == org["name"]
        members = {member["userId"]: member for member in owned["members"]}
        assert set(members) == {owner_user["id"], hr_user["id"], reviewer_user["id"]}
        assert members[owner_user["id"]]["role"] == "owner"
        assert members[owner_user["id"]]["departmentName"] is None
        assert members[hr_user["id"]]["role"] == "hr"
        assert members[hr_user["id"]]["displayName"] == "人事成员"
        assert members[hr_user["id"]]["departmentName"] is None
        assert members[reviewer_user["id"]]["role"] == "reviewer"
        assert members[reviewer_user["id"]]["displayName"] == "技术评审"
        assert members[reviewer_user["id"]]["departmentName"] == "技术部"

        hr_team = await get_team(hr, hr_user["id"], org, "hr")
        assert owned_for(hr_team, org["id"])["role"] == "hr"
        assert hr_team["joined"] == []
        assert member_for(hr_team, org["id"], reviewer_user["id"])["role"] == "reviewer"
        reviewer_team = await get_team(reviewer, reviewer_user["id"], org, "reviewer")
        assert reviewer_team["owned"] == []
        assert reviewer_team["joined"] == [
            {"enterpriseId": org["id"], "name": org["name"], "role": "reviewer"}
        ]

        response = await student.get(f"{API}/enterprises/hr-team")
        assert response.status_code == 403, response.text
        assert student_user["role"] == "student"


async def test_two_active_hr_and_independent_replacement(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as first,
        make_client(jobs_db) as second,
    ):
        owner_user = await register(
            owner, "hrlimit-owner@example.com", display_name="所有者"
        )
        org = await admin_organization(owner, "甲企业")
        first_user = await register(
            first, "hrlimit-first@example.com", display_name="首任人事"
        )
        second_user = await register(
            second, "hrlimit-second@example.com", display_name="继任人事"
        )

        code1 = await issue(owner, org)
        assert_join_code(code1, with_code=True)
        assert code1["role"] == "hr" and code1["maxUses"] == 1
        assert code1["usedCount"] == 0
        assert code1["departmentId"] is None and code1["departmentName"] is None

        joined = await redeem(first, code1["code"])
        assert joined.status_code == 200, joined.text
        assert_workspace(joined.json()["data"], org, "hr")
        listed = await codes_of(owner, org)
        assert listed[code1["id"]]["usedCount"] == 1
        assert listed[code1["id"]]["status"] == "full"

        full = await redeem(second, code1["code"])
        assert full.status_code == 404, full.text
        assert (await second.get(f"{API}/enterprises/me")).json()["data"] == []

        # Owner cannot take an HR seat in their own enterprise.
        code2 = await issue(owner, org)
        self_join = await redeem(owner, code2["code"])
        assert self_join.status_code in {403, 409}, self_join.text
        assert_join_code(code2, with_code=True)
        assert code2["id"] != code1["id"] and code2["role"] == "hr"
        assert code2["maxUses"] == 1
        listed = await codes_of(owner, org)
        assert listed[code1["id"]]["status"] == "revoked"
        assert listed[code2["id"]]["status"] == "active"
        assert listed[code2["id"]]["usedCount"] == 0

        joined = await redeem(second, code2["code"])
        assert joined.status_code == 200, joined.text
        assert_workspace(joined.json()["data"], org, "hr")
        assert (await codes_of(owner, org))[code2["id"]]["usedCount"] == 1
        duplicate = await redeem(second, code2["code"])
        assert duplicate.status_code == 404, duplicate.text
        assert (await codes_of(owner, org))[code2["id"]]["usedCount"] == 1

        roster = await get_team(owner, owner_user["id"], org)
        assert {m["userId"] for m in owned_for(roster, org["id"])["members"]} == {
            owner_user["id"], first_user["id"], second_user["id"],
        }
        first_membership = member_for(roster, org["id"], first_user["id"])[
            "membershipId"
        ]
        rights = f"{API}/enterprises/join-codes"
        assert (await first.get(rights)).status_code == 200
        assert (await second.get(rights)).status_code == 403
        assert (await second.post(rights, json={"role": "hr"})).status_code == 403
        assert (await second.get(f"{API}/enterprises/hr-team")).json()["data"]["owned"] == []
        for protected in (
            first_membership,
            member_for(roster, org["id"], owner_user["id"])["membershipId"],
        ):
            assert (await first.post(
                f"{API}/enterprises/{org['id']}/hr-members/{protected}/deactivate"
            )).status_code == 404
        deactivated = await owner.post(
            f"{API}/enterprises/{org['id']}/hr-members/{first_membership}/deactivate",
            json={},
            headers=scope(org),
        )
        assert deactivated.status_code == 200, deactivated.text
        assert (await second.get(rights)).status_code == 403
        assert (await first.get(rights)).status_code in (401, 403)
        deactivated_team = deactivated.json()["data"]
        assert_team_shape(deactivated_team, owner_user["id"])
        assert all(
            member["userId"] != first_user["id"]
            for member in owned_for(deactivated_team, org["id"])["members"]
        )

        old = await redeem(first, code1["code"])
        assert old.status_code == 401, old.text
        assert (await first.get(f"{API}/enterprises/me")).status_code == 401

        roster = await get_team(owner, owner_user["id"], org)
        assert {m["userId"] for m in owned_for(roster, org["id"])["members"]} == {
            owner_user["id"],
            second_user["id"],
        }
        assert member_for(roster, org["id"], second_user["id"])["role"] == "hr"
        again = await owner.post(
            f"{API}/enterprises/join-codes", json={"role": "hr"}, headers=scope(org)
        )
        assert again.status_code == 200 and again.json()["data"]["id"] != code2["id"]


async def test_membership_suspension_and_rejoin_via_new_code(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as first,
        make_client(jobs_db) as second,
    ):
        owner_user = await register(
            owner, "rejoin-owner@example.com", display_name="所有者"
        )
        org = await admin_organization(owner, "甲企业")
        first_user = await register(
            first, "rejoin-first@example.com", display_name="技术评审甲"
        )
        second_user = await register(
            second, "rejoin-second@example.com", display_name="技术评审乙"
        )

        hr_id = await seed_hr(jobs_db[0], org)
        code1 = await issue(
            owner, org, role="reviewer", departmentName="技术部"
        )
        assert_join_code(code1, with_code=True)
        assert code1["departmentId"] and code1["departmentName"] == "技术部"

        joined = await redeem(first, code1["code"])
        assert joined.status_code == 200, joined.text
        assert_workspace(
            joined.json()["data"],
            org,
            "reviewer",
            (code1["departmentId"], "技术部"),
        )
        roster = await get_team(owner, owner_user["id"], org)
        membership_id = member_for(roster, org["id"], first_user["id"])[
            "membershipId"
        ]
        assert (
            member_for(roster, org["id"], first_user["id"])["departmentName"]
            == "技术部"
        )

        spare = await issue(owner, org, role="reviewer", departmentName="技术部")
        deactivated = await owner.post(
            f"{API}/enterprises/{org['id']}/hr-members/{membership_id}/deactivate",
            params={"confirmLastMember": True},
            json={},
            headers=scope(org),
        )
        assert deactivated.status_code == 200, deactivated.text
        assert all(
            member["userId"] != first_user["id"]
            for member in owned_for(deactivated.json()["data"], org["id"])["members"]
        )
        assert (await first.get(f"{API}/enterprises/me")).status_code == 401

        # A code issued before suspension cannot be reused by the disabled member.
        async def rejoin(code):
            return await first.post(f"{API}/auth/rejoin", json={
                "email": first.test_login["email"], "password": first.test_login["password"],
                "code": code,
            })

        assert (await rejoin(code1["code"])).status_code == 404
        reused = await rejoin(spare["code"])
        assert reused.status_code == 409, reused.text
        assert (await codes_of(owner, org))[code1["id"]]["usedCount"] == 1

        # The same code still works for another person in that department.
        peer = await redeem(second, spare["code"])
        assert peer.status_code == 200, peer.text
        assert_workspace(
            peer.json()["data"],
            org,
            "reviewer",
            (code1["departmentId"], "技术部"),
        )
        assert (await codes_of(owner, org))[spare["id"]]["usedCount"] == 1

        code2 = await issue(owner, org, role="reviewer", departmentName="技术部")
        assert code2["id"] != code1["id"]
        listed = await codes_of(owner, org)
        assert listed[code1["id"]]["status"] == "revoked"
        assert listed[code2["id"]]["status"] == "active"
        roster = await get_team(owner, owner_user["id"], org)
        assert member_for(roster, org["id"], second_user["id"])["role"] == "reviewer"

        payload = {
            "email": first.test_login["email"], "password": first.test_login["password"],
            "code": code2["code"],
        }
        confirm_path = f"{API}/auth/rejoin/preview"
        wrong = await first.post(confirm_path, json={**payload, "password": "invalid"})
        assert wrong.status_code == 401 and org["name"] not in wrong.text
        preview = await first.post(confirm_path, json=payload)
        assert preview.status_code == 200 and "no-store" in preview.headers["cache-control"]
        assert preview.json()["data"] == {
            "name": org["name"], "role": "reviewer", "departmentName": "技术部",
        }
        assert "set-cookie" not in preview.headers
        assert (await codes_of(owner, org))[code2["id"]]["usedCount"] == 0
        rejoined = await rejoin(code2["code"])
        assert rejoined.status_code == 200, rejoined.text
        assert_workspace(
            rejoined.json()["data"],
            org,
            "reviewer",
            (code2["departmentId"], "技术部"),
        )
        roster = await get_team(owner, owner_user["id"], org)
        assert not rejoined.cookies
        assert (await first.post(f"{API}/auth/login", json=first.test_login)).status_code == 401
        await sign_in(first, rejoined.json()["data"]["identityKey"])
        new_member = member_for(roster, org["id"], first_user["id"])
        assert new_member["membershipId"] != membership_id
        assert new_member["departmentName"] == "技术部"
        assert {m["userId"] for m in owned_for(roster, org["id"])["members"]} == {
            owner_user["id"],
            hr_id,
            first_user["id"],
            second_user["id"],
        }
        mine = (await first.get(f"{API}/enterprises/me")).json()["data"]
        assert [(v["id"], v["role"], v["departmentName"]) for v in mine] == [
            (org["id"], "reviewer", "技术部")
        ]

        stale = await owner.post(
            f"{API}/enterprises/{org['id']}/hr-members/{membership_id}/deactivate",
            json={},
            headers=scope(org),
        )
        assert stale.status_code == 404, stale.text


async def test_move_from_hr_to_department_uses_fresh_invitation_for_same_enterprise(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as elsewhere,
        make_client(jobs_db) as worker,
    ):
        admin = await register(owner, "change-owner@example.com")
        org = await admin_organization(owner)
        await seed_hr(jobs_db[0], org)
        await register(elsewhere, "change-elsewhere@example.com")
        other = await admin_organization(elsewhere, "乙企业")
        user = await register(worker, "change-worker@example.com")
        original = await issue(owner, org)
        assert (await redeem(worker, original["code"])).status_code == 200
        team = await get_team(owner, admin["id"], org)
        mid = member_for(team, org["id"], user["id"])["membershipId"]
        deactivate = f"{API}/enterprises/{org['id']}/hr-members/{mid}/deactivate"
        assert (await owner.post(deactivate, headers=scope(org))).status_code == 200

        link = await issue(owner, org, role="reviewer", departmentName="研发部")
        alien = await issue(elsewhere, other)
        payload = {key: worker.test_login[key] for key in ("email", "password")}
        payload["code"] = link["code"]
        for suffix in ("/preview", ""):
            path = f"{API}/auth/rejoin{suffix}"
            wrong = await worker.post(path, json={**payload, "code": alien["code"]})
            assert wrong.status_code == 404 and other["name"] not in wrong.text
            for extra in ({"role": "hr"}, {"enterpriseId": other["id"]}):
                invalid = await worker.post(path, json={**payload, **extra})
                assert invalid.status_code == 422 and link["code"] not in invalid.text
        assert (await codes_of(elsewhere, other))[alien["id"]]["usedCount"] == 0
        assert (await codes_of(owner, org))[link["id"]]["usedCount"] == 0
        preview = await worker.post(f"{API}/auth/rejoin/preview", json=payload)
        assert preview.json()["data"] == {
            "name": org["name"], "role": "reviewer", "departmentName": "研发部",
        }
        result = await worker.post(f"{API}/auth/rejoin", json=payload)
        assert result.status_code == 200 and not result.cookies
        new = result.json()["data"]
        assert_workspace(new, org, "reviewer", (link["departmentId"], "研发部"))
        assert new["identityKey"] != worker.test_login["identityKey"]
        assert (await worker.post(f"{API}/auth/rejoin", json=payload)).status_code == 404
        assert (await worker.post(f"{API}/auth/login", json=worker.test_login)).status_code == 401
        await sign_in(worker, new["identityKey"])
        mine = (await worker.get(f"{API}/enterprises/me")).json()["data"]
        assert [(row["id"], row["role"]) for row in mine] == [(org["id"], "reviewer")]


async def test_expired_old_invitation_api_is_unavailable(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as target,
    ):
        owner_user = await register(
            owner, "legacy-owner@example.com", display_name="所有者"
        )
        org = await admin_organization(owner, "甲企业")
        target_user = await register(
            target, "legacy-target@example.com", display_name="旧邀请对象"
        )
        old_invitation_id = uuid4()
        async with jobs_db[1]() as db:
            db.add(
                HrInvitation(
                    id=old_invitation_id,
                    enterprise_id=UUID(org["id"]),
                    inviter_id=UUID(owner_user["id"]),
                    user_id=UUID(target_user["id"]),
                    role=MembershipRole.HR,
                    status="pending",
                    expires_at=datetime.now(UTC) - timedelta(days=1),
                )
            )
            await db.commit()

        for client, path, body in (
            (
                owner,
                f"{API}/enterprises/{org['id']}/hr-invitations",
                {"userId": target_user["id"]},
            ),
            (
                owner,
                f"{API}/enterprises/hr-invitations/{old_invitation_id}/decision",
                {"decision": "accept"},
            ),
            (
                target,
                f"{API}/enterprises/hr-invitations/{old_invitation_id}/decision",
                {"decision": "accept"},
            ),
            (
                target,
                f"{API}/enterprises/{org['id']}/hr-invitations",
                {"userId": target_user["id"]},
            ),
        ):
            response = await client.post(path, json=body)
            assert response.status_code == 404, (path, response.text)

        team = await get_team(owner, owner_user["id"], org)
        owned = owned_for(team, org["id"])
        assert owned["pending"] == []
        assert team["invitations"] == []
        assert all(
            member["userId"] != target_user["id"] for member in owned["members"]
        )
        assert (await target.get(f"{API}/enterprises/me")).json()["data"] == []
        async with jobs_db[1]() as db:
            actions = (await db.scalars(select(AuditLog.action))).all()
        assert all("invit" not in action for action in actions)


async def test_owner_cannot_deactivate_self(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as other,
    ):
        owner_user = await register(
            owner, "self-owner@example.com", display_name="所有者"
        )
        org = await admin_organization(owner, "甲企业")
        other_user = await register(
            other, "self-owner-peer@example.com", display_name="另一所有者"
        )
        async with jobs_db[1]() as db:
            db.add(
                EnterpriseMembership(
                    enterprise_id=UUID(org["id"]),
                    user_id=UUID(other_user["id"]),
                    role=MembershipRole.OWNER,
                    is_active=True,
                )
            )
            await db.commit()

        team = await get_team(owner, owner_user["id"], org)
        membership_id = member_for(team, org["id"], owner_user["id"])[
            "membershipId"
        ]
        response = await owner.post(
            f"{API}/enterprises/{org['id']}/hr-members/{membership_id}/deactivate",
            json={},
            headers=scope(org),
        )
        assert response.status_code == 409, response.text
        assert response.json()["code"] == 4098
        team = await get_team(owner, owner_user["id"], org)
        assert member_for(team, org["id"], owner_user["id"])["role"] == "owner"
        mine = (await owner.get(f"{API}/enterprises/me")).json()["data"]
        assert [(v["id"], v["role"]) for v in mine] == [(org["id"], "owner")]


async def test_student_and_foreign_workspace_are_rejected(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as hr,
        make_client(jobs_db) as foreign,
        make_client(jobs_db) as student,
    ):
        owner_user = await register(
            owner, "foreign-owner@example.com", display_name="甲所有者"
        )
        org = await admin_organization(owner, "甲企业")
        hr_user = await register(
            hr, "foreign-hr@example.com", display_name="甲人事"
        )
        await register(
            foreign, "foreign-other@example.com", display_name="乙所有者"
        )
        foreign_org = await admin_organization(foreign, "乙企业")
        await register(
            student, "foreign-student@example.com", role="student", display_name="学生"
        )

        hr_code = await issue(owner, org)
        joined = await redeem(hr, hr_code["code"])
        assert joined.status_code == 200, joined.text
        reviewer_code = await issue(
            owner, org, role="reviewer", departmentName="技术部"
        )
        team = await get_team(owner, owner_user["id"], org)
        hr_membership = member_for(team, org["id"], hr_user["id"])["membershipId"]

        student_calls = [
            await redeem(student, reviewer_code["code"]),
            await student.get(f"{API}/enterprises/hr-team"),
            await student.post(
                f"{API}/enterprises/{org['id']}/hr-members/{hr_membership}/deactivate",
                json={},
            ),
            await student.get(f"{API}/enterprises/join-codes", headers=scope(org)),
            await student.post(
                f"{API}/enterprises/join-codes",
                json={"role": "hr"},
                headers=scope(org),
            ),
        ]
        assert all(response.status_code == 403 for response in student_calls), [
            response.text for response in student_calls
        ]

        foreign_calls = [
            await foreign.get(
                f"{API}/enterprises/join-codes", headers=scope(org)
            ),
            await foreign.post(
                f"{API}/enterprises/join-codes",
                json={"role": "hr"},
                headers=scope(org),
            ),
            await foreign.post(
                f"{API}/enterprises/join-codes/{hr_code['id']}/revoke",
                json={},
                headers=scope(org),
            ),
        ]
        assert all(response.status_code == 403 for response in foreign_calls), [
            response.text for response in foreign_calls
        ]
        response = await foreign.post(
            f"{API}/enterprises/{org['id']}/hr-members/{hr_membership}/deactivate",
            json={},
            headers=scope(foreign_org),
        )
        assert response.status_code == 404, response.text
        response = await foreign.get(
            f"{API}/enterprises/{org['id']}/staff", headers=scope(foreign_org)
        )
        assert response.status_code == 404, response.text
        response = await redeem(foreign, org["code"])
        assert response.status_code == 404, response.text

        listed = await codes_of(owner, org)
        assert listed[hr_code["id"]]["status"] == "full"
        assert listed[reviewer_code["id"]]["usedCount"] == 0
        assert listed[reviewer_code["id"]]["status"] == "active"
        team = await get_team(owner, owner_user["id"], org)
        assert member_for(team, org["id"], hr_user["id"])["role"] == "hr"
        mine = (await foreign.get(f"{API}/enterprises/me")).json()["data"]
        assert [(v["id"], v["role"]) for v in mine] == [
            (foreign_org["id"], "owner")
        ]


async def test_selected_workspace_isolates_roster_and_codes(jobs_db):
    async with (
        make_client(jobs_db) as owner_a,
        make_client(jobs_db) as hr_a,
        make_client(jobs_db) as dual,
    ):
        owner_a_user = await register(
            owner_a, "scope-a-owner@example.com", display_name="甲所有者"
        )
        org_a = await admin_organization(owner_a, "甲企业")
        hr_a_user = await register(
            hr_a, "scope-a-hr@example.com", display_name="甲人事"
        )
        dual_user = await register(
            dual, "scope-dual@example.com", display_name="双身份成员"
        )
        org_b = await admin_organization(dual, "乙企业")

        code_hr_a = await issue(owner_a, org_a)
        joined = await redeem(hr_a, code_hr_a["code"])
        assert joined.status_code == 200, joined.text
        code_rev_a = await issue(
            owner_a, org_a, role="reviewer", departmentName="技术部"
        )
        joined = await redeem(dual, code_rev_a["code"])
        assert joined.status_code == 200, joined.text
        assert_workspace(
            joined.json()["data"],
            org_a,
            "reviewer",
            (code_rev_a["departmentId"], "技术部"),
        )

        mine = (await dual.get(f"{API}/enterprises/me")).json()["data"]
        assert [(v["id"], v["role"]) for v in mine] == [(org_b["id"], "owner")]
        assert (await dual.get(
            f"{API}/enterprises/hr-team", headers=scope(org_a, "reviewer")
        )).status_code == 403
        await sign_in(dual, joined.json()["data"]["identityKey"])
        mine = (await dual.get(f"{API}/enterprises/me")).json()["data"]
        assert [(v["id"], v["role"]) for v in mine] == [(org_a["id"], "reviewer")]
        assert (await dual.get(f"{API}/enterprises/join-codes")).status_code == 403
        assert (
            await dual.get(
                f"{API}/enterprises/hr-team", headers=scope(org_a, "owner")
            )
        ).status_code == 403
        assert (
            await dual.get(
                f"{API}/enterprises/hr-team", headers=scope(org_b, "reviewer")
            )
        ).status_code == 403

        reviewer_team = await get_team(dual, dual_user["id"], org_a, "reviewer")
        assert reviewer_team["owned"] == []
        assert reviewer_team["joined"] == [
            {"enterpriseId": org_a["id"], "name": org_a["name"], "role": "reviewer"}
        ]
        denied = [
            await dual.get(
                f"{API}/enterprises/join-codes", headers=scope(org_a, "reviewer")
            ),
            await dual.post(
                f"{API}/enterprises/join-codes",
                json={"role": "hr"},
                headers=scope(org_a, "reviewer"),
            ),
            await dual.post(
                f"{API}/enterprises/join-codes/{code_rev_a['id']}/revoke",
                json={},
                headers=scope(org_a, "reviewer"),
            ),
        ]
        assert all(response.status_code == 403 for response in denied), [
            response.text for response in denied
        ]

        await sign_in(dual)
        owner_b_team = await get_team(dual, dual_user["id"], org_b, "owner")
        owned_b = owned_for(owner_b_team, org_b["id"])
        assert {m["userId"] for m in owned_b["members"]} == {dual_user["id"]}
        assert [o["enterpriseId"] for o in owner_b_team["owned"]] == [org_b["id"]]
        code_hr_b = await issue(dual, org_b)
        assert_join_code(code_hr_b, with_code=True)
        listed_b = await codes_of(dual, org_b)
        assert set(listed_b) == {code_hr_b["id"]}
        listed_a = await codes_of(owner_a, org_a)
        assert set(listed_a) == {code_hr_a["id"], code_rev_a["id"]}

        roster_a = await get_team(owner_a, owner_a_user["id"], org_a)
        hr_membership = member_for(roster_a, org_a["id"], hr_a_user["id"])[
            "membershipId"
        ]
        for headers, expected in ((scope(org_a, "reviewer"), 403), (scope(org_b, "owner"), 404)):
            response = await dual.post(
                f"{API}/enterprises/{org_a['id']}/hr-members/{hr_membership}/deactivate",
                json={},
                headers=headers,
            )
            assert response.status_code == expected, response.text

        listed_a = await codes_of(owner_a, org_a)
        assert {k: v["status"] for k, v in listed_a.items()} == {
            code_hr_a["id"]: "full",
            code_rev_a["id"]: "full",
        }
        roster_a = await get_team(owner_a, owner_a_user["id"], org_a)
        assert {m["userId"] for m in owned_for(roster_a, org_a["id"])["members"]} == {
            owner_a_user["id"],
            hr_a_user["id"],
            dual_user["id"],
        }


async def test_audit_records_actions_without_code_secrets(jobs_db):
    async with (
        make_client(jobs_db) as owner,
        make_client(jobs_db) as first,
        make_client(jobs_db) as second,
    ):
        owner_user = await register(
            owner, "audit-owner@example.com", display_name="所有者"
        )
        org = await admin_organization(owner, "甲企业")
        first_user = await register(
            first, "audit-first@example.com", display_name="首任人事"
        )
        await register(second, "audit-second@example.com", display_name="继任人事")

        first_code = await issue(owner, org)
        assert (await redeem(first, first_code["code"])).status_code == 200
        roster = await get_team(owner, owner_user["id"], org)
        membership_id = member_for(roster, org["id"], first_user["id"])[
            "membershipId"
        ]
        deactivated = await owner.post(
            f"{API}/enterprises/{org['id']}/hr-members/{membership_id}/deactivate",
            params={"confirmLastMember": True},
            json={},
            headers=scope(org),
        )
        assert deactivated.status_code == 200, deactivated.text
        second_code = await issue(owner, org)
        assert (await redeem(second, second_code["code"])).status_code == 200
        reviewer_code = await issue(
            owner, org, role="reviewer", departmentName="技术部"
        )
        revoked = await owner.post(
            f"{API}/enterprises/join-codes/{reviewer_code['id']}/revoke",
            json={},
            headers=scope(org),
        )
        assert revoked.status_code == 200, revoked.text
        assert revoked.json()["data"]["status"] == "revoked"
        assert parse_time(revoked.json()["data"]["revokedAt"])

        await assert_secret_free(
            jobs_db,
            [first_code["code"], second_code["code"], reviewer_code["code"]],
        )
        async with jobs_db[1]() as db:
            events = (
                await db.scalars(
                    select(AuditLog).order_by(AuditLog.created_at, AuditLog.id)
                )
            ).all()
        actions = [event.action for event in events]
        assert sorted(actions) == sorted(
            [
                "join_codes.issue",
                "join_codes.redeem",
                "hr_team.deactivate",
                "join_codes.issue",
                "join_codes.redeem",
                "join_codes.issue",
                "join_codes.revoke",
            ]
        )
        for event in events:
            if event.action.startswith("join_codes."):
                assert event.details == {"enterpriseId": org["id"]}
                assert event.resource_type == "team_join_codes"
                assert_uuid(event.resource_id)
            else:
                assert event.action == "hr_team.deactivate"
                assert event.details == {
                    "enterpriseId": org["id"],
                    "userId": first_user["id"],
                    "lastMemberConfirmed": True,
                }
                assert event.resource_type == "enterprise_memberships"
                assert_uuid(event.resource_id)
