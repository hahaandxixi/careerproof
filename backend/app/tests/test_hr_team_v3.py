"""HR team invitation and membership flow tests on temporary SQLite."""

from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, update

from app.models.audit import AuditLog
from app.models.identity import EnterpriseMembership, HrInvitation
from app.tests.test_jobs_api import organization

API = "/api/v1"
PASSWORD = "jobs-test-password"


def make_client(jobs_db):
    app, _ = jobs_db
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


async def register(client, email, role="enterprise", display_name="测试用户"):
    response = await client.post(
        f"{API}/auth/register",
        json={
            "email": email,
            "password": PASSWORD,
            "displayName": display_name,
            "role": role,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]["user"]


def assert_uuid(value):
    assert isinstance(value, str), value
    UUID(value)


def parse_time(value):
    assert isinstance(value, str), value
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def assert_team_shape(team, account_id):
    assert isinstance(team, dict), team
    assert {"accountId", "owned", "invitations", "joined"} <= set(team), team
    assert team["accountId"] == account_id
    assert_uuid(team["accountId"])
    assert isinstance(team["owned"], list)
    assert isinstance(team["invitations"], list)
    assert isinstance(team["joined"], list)

    for owned in team["owned"]:
        assert isinstance(owned["enterpriseId"], str)
        assert_uuid(owned["enterpriseId"])
        assert isinstance(owned["name"], str)
        assert isinstance(owned["members"], list)
        assert isinstance(owned["pending"], list)
        for member in owned["members"]:
            assert_uuid(member["membershipId"])
            assert isinstance(member["displayName"], str)
            assert_uuid(member["userId"])
        for pending in owned["pending"]:
            assert_uuid(pending["invitationId"])
            assert isinstance(pending["displayName"], str)
            assert_uuid(pending["userId"])
            parse_time(pending["expiresAt"])

    for invitation in team["invitations"]:
        assert_uuid(invitation["invitationId"])
        assert_uuid(invitation["enterpriseId"])
        assert isinstance(invitation["name"], str)
        parse_time(invitation["expiresAt"])

    for joined in team["joined"]:
        assert_uuid(joined["enterpriseId"])
        assert isinstance(joined["name"], str)


def owned_for(team, enterprise_id):
    matches = [o for o in team["owned"] if o["enterpriseId"] == enterprise_id]
    assert len(matches) == 1, team
    return matches[0]


async def get_team(client, account_id):
    response = await client.get(f"{API}/enterprises/hr-team")
    assert response.status_code == 200, response.text
    assert "no-store" in response.headers["cache-control"]
    data = response.json()["data"]
    assert_team_shape(data, account_id)
    return data


async def invite(client, enterprise_id, user_id):
    response = await client.post(
        f"{API}/enterprises/{enterprise_id}/hr-invitations",
        json={"userId": user_id},
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def decide(client, invitation_id, decision):
    response = await client.post(
        f"{API}/enterprises/hr-invitations/{invitation_id}/decision",
        json={"decision": decision},
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def deactivate(client, enterprise_id, membership_id):
    response = await client.post(
        f"{API}/enterprises/{enterprise_id}/hr-members/{membership_id}/deactivate",
        json={},
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


def assert_client_error(response):
    assert 400 <= response.status_code < 500, response.text


def assert_gone_or_missing(response):
    assert response.status_code in {404, 409}, response.text


async def expire_invitation(jobs_db, invitation_id):
    _, factory = jobs_db
    async with factory() as session:
        await session.execute(
            update(HrInvitation)
            .where(HrInvitation.id == UUID(invitation_id))
            .values(expires_at=datetime.now(UTC) - timedelta(days=1))
        )
        await session.commit()


async def test_hr_team_requires_enterprise_and_starts_empty(jobs_db):
    async with (
        make_client(jobs_db) as owner_client,
        make_client(jobs_db) as hr_client,
        make_client(jobs_db) as student_client,
    ):
        owner = await register(owner_client, "owner@example.com", display_name="企业所有者")
        org = await organization(owner_client, "甲企业")
        hr = await register(hr_client, "hr@example.com", display_name="人事成员")
        student = await register(
            student_client, "student@example.com", role="student", display_name="学生"
        )

        team = await get_team(owner_client, owner["id"])
        owned = owned_for(team, org["id"])
        assert owned["name"] == "甲企业"
        assert all(m["userId"] != hr["id"] for m in owned["members"])
        assert owned["pending"] == []
        assert team["invitations"] == []
        assert team["joined"] == []

        hr_team = await get_team(hr_client, hr["id"])
        assert hr_team["owned"] == []
        assert hr_team["invitations"] == []
        assert hr_team["joined"] == []

        response = await student_client.get(f"{API}/enterprises/hr-team")
        assert response.status_code == 403, response.text

        response = await student_client.post(
            f"{API}/enterprises/{org['id']}/hr-invitations",
            json={"userId": hr["id"]},
        )
        assert response.status_code == 403, response.text
        assert (await get_team(hr_client, hr["id"]))["invitations"] == []

        response = await student_client.post(
            f"{API}/enterprises/hr-invitations/{uuid4()}/decision",
            json={"decision": "accept"},
        )
        assert response.status_code == 403, response.text
        assert student["id"] != owner["id"]


async def test_owner_invites_and_invitee_accepts_after_confirmation(jobs_db):
    async with (
        make_client(jobs_db) as owner_client,
        make_client(jobs_db) as hr_client,
    ):
        owner = await register(owner_client, "owner@example.com", display_name="企业所有者")
        org = await organization(owner_client, "甲企业")
        hr = await register(hr_client, "hr@example.com", display_name="人事成员")

        returned = await invite(owner_client, org["id"], hr["id"])
        assert_team_shape(returned, owner["id"])
        pending = owned_for(returned, org["id"])["pending"]
        assert len(pending) == 1
        invitation = pending[0]
        assert invitation["userId"] == hr["id"]
        assert invitation["displayName"] == "人事成员"
        assert_uuid(invitation["invitationId"])
        parse_time(invitation["expiresAt"])
        assert returned == await get_team(owner_client, owner["id"])

        hr_team = await get_team(hr_client, hr["id"])
        assert hr_team["owned"] == []
        assert hr_team["joined"] == []
        assert len(hr_team["invitations"]) == 1
        visible = hr_team["invitations"][0]
        assert visible["invitationId"] == invitation["invitationId"]
        assert visible["enterpriseId"] == org["id"]
        assert visible["name"] == "甲企业"
        parse_time(visible["expiresAt"])

        accepted = await decide(hr_client, invitation["invitationId"], "accept")
        assert_team_shape(accepted, hr["id"])
        assert accepted["invitations"] == []
        assert len(accepted["joined"]) == 1
        assert accepted["joined"][0] == {"enterpriseId": org["id"], "name": "甲企业"}
        assert accepted == await get_team(hr_client, hr["id"])

        owner_team = await get_team(owner_client, owner["id"])
        owned = owned_for(owner_team, org["id"])
        assert owned["pending"] == []
        members = [m for m in owned["members"] if m["userId"] == hr["id"]]
        assert len(members) == 1
        membership = members[0]
        assert_uuid(membership["membershipId"])
        assert membership["displayName"] == "人事成员"

        repeat = await hr_client.post(
            f"{API}/enterprises/hr-invitations/{invitation['invitationId']}/decision",
            json={"decision": "accept"},
        )
        assert_gone_or_missing(repeat)
        assert (
            len(
                [
                    m
                    for m in owned_for(await get_team(owner_client, owner["id"]), org["id"])[
                        "members"
                    ]
                    if m["userId"] == hr["id"]
                ]
            )
            == 1
        )


async def test_owner_only_controls_isolation_and_student_forbidden(jobs_db):
    async with (
        make_client(jobs_db) as owner_client,
        make_client(jobs_db) as member_client,
        make_client(jobs_db) as other_client,
        make_client(jobs_db) as other_owner_client,
        make_client(jobs_db) as student_client,
    ):
        owner = await register(owner_client, "owner@example.com", display_name="所有者")
        org = await organization(owner_client, "甲企业")
        member = await register(member_client, "member@example.com", display_name="人事成员")
        target = await register(other_client, "target@example.com", display_name="待邀请成员")
        other_owner = await register(
            other_owner_client, "other-owner@example.com", display_name="乙企业所有者"
        )
        other_org = await organization(other_owner_client, "乙企业")
        student = await register(
            student_client, "student@example.com", role="student", display_name="学生"
        )

        accepted_invite = await invite(owner_client, org["id"], member["id"])
        invitation_id = owned_for(accepted_invite, org["id"])["pending"][0]["invitationId"]
        await decide(member_client, invitation_id, "accept")
        owned = owned_for(await get_team(owner_client, owner["id"]), org["id"])
        membership_id = next(
            m["membershipId"] for m in owned["members"] if m["userId"] == member["id"]
        )

        pending_team = await invite(owner_client, org["id"], target["id"])
        pending_id = owned_for(pending_team, org["id"])["pending"][0]["invitationId"]

        # Non-owner member cannot invite, cancel or deactivate.
        response = await member_client.post(
            f"{API}/enterprises/{org['id']}/hr-invitations",
            json={"userId": student["id"]},
        )
        assert_client_error(response)
        response = await member_client.post(
            f"{API}/enterprises/hr-invitations/{pending_id}/decision",
            json={"decision": "cancel"},
        )
        assert_client_error(response)
        response = await member_client.post(
            f"{API}/enterprises/hr-invitations/{pending_id}/decision",
            json={"decision": "accept"},
        )
        assert_client_error(response)
        response = await member_client.post(
            f"{API}/enterprises/{org['id']}/hr-members/{membership_id}/deactivate",
            json={},
        )
        assert_client_error(response)

        # Other organization gets 404 for every organization-scoped action.
        response = await other_owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-invitations",
            json={"userId": target["id"]},
        )
        assert response.status_code == 404, response.text
        response = await other_owner_client.post(
            f"{API}/enterprises/hr-invitations/{pending_id}/decision",
            json={"decision": "cancel"},
        )
        assert response.status_code == 404, response.text
        response = await other_owner_client.post(
            f"{API}/enterprises/hr-invitations/{pending_id}/decision",
            json={"decision": "accept"},
        )
        assert response.status_code == 404, response.text
        response = await other_owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-members/{membership_id}/deactivate",
            json={},
        )
        assert response.status_code == 404, response.text

        # Owner cannot accept or decline an invitation addressed to someone else.
        response = await owner_client.post(
            f"{API}/enterprises/hr-invitations/{pending_id}/decision",
            json={"decision": "accept"},
        )
        assert_client_error(response)
        response = await owner_client.post(
            f"{API}/enterprises/hr-invitations/{pending_id}/decision",
            json={"decision": "decline"},
        )
        assert_client_error(response)

        # Student remains forbidden on write endpoints.
        response = await student_client.post(
            f"{API}/enterprises/{org['id']}/hr-invitations",
            json={"userId": target["id"]},
        )
        assert response.status_code == 403, response.text
        response = await student_client.post(
            f"{API}/enterprises/hr-invitations/{pending_id}/decision",
            json={"decision": "accept"},
        )
        assert response.status_code == 403, response.text
        response = await student_client.post(
            f"{API}/enterprises/{org['id']}/hr-members/{membership_id}/deactivate",
            json={},
        )
        assert response.status_code == 403, response.text

        # None of the rejected calls changed state.
        target_team = await get_team(other_client, target["id"])
        assert [i["invitationId"] for i in target_team["invitations"]] == [pending_id]
        assert target_team["joined"] == []
        member_team = await get_team(member_client, member["id"])
        assert member_team["joined"] == [{"enterpriseId": org["id"], "name": "甲企业"}]
        assert other_owner["id"] != owner["id"]
        assert other_org["id"] != org["id"]


async def test_decline_and_cancel_are_single_use(jobs_db):
    async with (
        make_client(jobs_db) as owner_client,
        make_client(jobs_db) as decliner_client,
        make_client(jobs_db) as cancel_client,
    ):
        owner = await register(owner_client, "owner@example.com", display_name="所有者")
        org = await organization(owner_client, "甲企业")
        decliner = await register(decliner_client, "decline@example.com", display_name="拒绝者")
        canceller = await register(cancel_client, "cancel@example.com", display_name="待取消者")

        decliner_team = await invite(owner_client, org["id"], decliner["id"])
        decline_id = next(
            p["invitationId"]
            for p in owned_for(decliner_team, org["id"])["pending"]
            if p["userId"] == decliner["id"]
        )
        declined = await decide(decliner_client, decline_id, "decline")
        assert_team_shape(declined, decliner["id"])
        assert declined["invitations"] == []
        assert declined["joined"] == []
        assert declined == await get_team(decliner_client, decliner["id"])
        assert all(
            p["invitationId"] != decline_id
            for p in owned_for(await get_team(owner_client, owner["id"]), org["id"])["pending"]
        )
        response = await decliner_client.post(
            f"{API}/enterprises/hr-invitations/{decline_id}/decision",
            json={"decision": "accept"},
        )
        assert_gone_or_missing(response)
        response = await decliner_client.post(
            f"{API}/enterprises/hr-invitations/{decline_id}/decision",
            json={"decision": "decline"},
        )
        assert_gone_or_missing(response)

        cancel_team = await invite(owner_client, org["id"], canceller["id"])
        cancel_id = next(
            p["invitationId"]
            for p in owned_for(cancel_team, org["id"])["pending"]
            if p["userId"] == canceller["id"]
        )
        # Invitee cannot cancel; only owner may cancel.
        response = await cancel_client.post(
            f"{API}/enterprises/hr-invitations/{cancel_id}/decision",
            json={"decision": "cancel"},
        )
        assert_client_error(response)
        cancelled = await decide(owner_client, cancel_id, "cancel")
        assert_team_shape(cancelled, owner["id"])
        assert all(
            p["invitationId"] != cancel_id for p in owned_for(cancelled, org["id"])["pending"]
        )
        canceller_team = await get_team(cancel_client, canceller["id"])
        assert canceller_team["invitations"] == []
        assert canceller_team["joined"] == []
        response = await owner_client.post(
            f"{API}/enterprises/hr-invitations/{cancel_id}/decision",
            json={"decision": "cancel"},
        )
        assert_gone_or_missing(response)
        response = await cancel_client.post(
            f"{API}/enterprises/hr-invitations/{cancel_id}/decision",
            json={"decision": "accept"},
        )
        assert_gone_or_missing(response)


async def test_duplicate_invite_and_deactivate_then_reinvite(jobs_db):
    async with (
        make_client(jobs_db) as owner_client,
        make_client(jobs_db) as hr_client,
    ):
        owner = await register(owner_client, "owner@example.com", display_name="所有者")
        org = await organization(owner_client, "甲企业")
        hr = await register(hr_client, "hr@example.com", display_name="人事成员")

        first = await invite(owner_client, org["id"], hr["id"])
        pending_id = owned_for(first, org["id"])["pending"][0]["invitationId"]
        duplicate = await owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-invitations",
            json={"userId": hr["id"]},
        )
        assert_gone_or_missing(duplicate)
        assert len(owned_for(await get_team(owner_client, owner["id"]), org["id"])["pending"]) == 1

        await decide(hr_client, pending_id, "accept")
        owned = owned_for(await get_team(owner_client, owner["id"]), org["id"])
        membership_id = next(m["membershipId"] for m in owned["members"] if m["userId"] == hr["id"])

        deactivated = await deactivate(owner_client, org["id"], membership_id)
        assert_team_shape(deactivated, owner["id"])
        owned = owned_for(deactivated, org["id"])
        assert all(m["userId"] != hr["id"] for m in owned["members"])
        assert deactivated == await get_team(owner_client, owner["id"])
        hr_team = await get_team(hr_client, hr["id"])
        assert hr_team["joined"] == []

        repeat = await owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-members/{membership_id}/deactivate",
            json={},
        )
        assert_gone_or_missing(repeat)

        # Deactivated member can be invited again and must accept again.
        reinvited = await invite(owner_client, org["id"], hr["id"])
        pending = owned_for(reinvited, org["id"])["pending"]
        assert len(pending) == 1
        assert pending[0]["userId"] == hr["id"]
        new_invitation_id = pending[0]["invitationId"]
        assert new_invitation_id != pending_id
        assert [
            i["invitationId"] for i in (await get_team(hr_client, hr["id"]))["invitations"]
        ] == [new_invitation_id]

        accepted_again = await decide(hr_client, new_invitation_id, "accept")
        assert_team_shape(accepted_again, hr["id"])
        assert {"enterpriseId": org["id"], "name": "甲企业"} in accepted_again["joined"]

        final_owned = owned_for(await get_team(owner_client, owner["id"]), org["id"])
        final_members = [m for m in final_owned["members"] if m["userId"] == hr["id"]]
        assert len(final_members) == 1
        assert_uuid(final_members[0]["membershipId"])
        assert final_owned["pending"] == []
        assert final_members[0]["membershipId"] != membership_id
        stale = await owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-members/{membership_id}/deactivate",
            json={},
        )
        assert stale.status_code == 404
        assert (await get_team(hr_client, hr["id"]))["joined"] == accepted_again["joined"]
        async with jobs_db[1]() as db:
            events = (
                await db.scalars(
                    select(AuditLog)
                    .where(AuditLog.action.like("hr_team.%"))
                    .order_by(AuditLog.created_at)
                )
            ).all()
        assert [event.action for event in events] == [
            "hr_team.invite",
            "hr_team.accept",
            "hr_team.deactivate",
            "hr_team.invite",
            "hr_team.accept",
        ]
        assert all(
            event.details == {"enterpriseId": org["id"], "userId": hr["id"]} for event in events
        )


async def test_expired_invitation_cannot_be_decided(jobs_db):
    async with (
        make_client(jobs_db) as owner_client,
        make_client(jobs_db) as hr_client,
        make_client(jobs_db) as hr2_client,
    ):
        owner = await register(owner_client, "owner@example.com", display_name="所有者")
        org = await organization(owner_client, "甲企业")
        hr = await register(hr_client, "hr@example.com", display_name="人事成员")
        hr2 = await register(hr2_client, "hr2@example.com", display_name="另一成员")

        first = await invite(owner_client, org["id"], hr["id"])
        first_id = next(
            p["invitationId"]
            for p in owned_for(first, org["id"])["pending"]
            if p["userId"] == hr["id"]
        )
        await expire_invitation(jobs_db, first_id)

        for decision in ("accept", "decline"):
            response = await hr_client.post(
                f"{API}/enterprises/hr-invitations/{first_id}/decision",
                json={"decision": decision},
            )
            assert_gone_or_missing(response)
        assert (await get_team(hr_client, hr["id"]))["joined"] == []

        second = await invite(owner_client, org["id"], hr2["id"])
        second_id = next(
            p["invitationId"]
            for p in owned_for(second, org["id"])["pending"]
            if p["userId"] == hr2["id"]
        )
        await expire_invitation(jobs_db, second_id)
        response = await owner_client.post(
            f"{API}/enterprises/hr-invitations/{second_id}/decision",
            json={"decision": "cancel"},
        )
        assert_gone_or_missing(response)
        assert all(
            m["userId"] not in {hr["id"], hr2["id"]}
            for m in owned_for(await get_team(owner_client, owner["id"]), org["id"])["members"]
        )
        assert (await get_team(hr2_client, hr2["id"]))["joined"] == []
        renewed = await invite(owner_client, org["id"], hr["id"])
        renewed_id = owned_for(renewed, org["id"])["pending"][0]["invitationId"]
        assert renewed_id != first_id
        async with jobs_db[1]() as db:
            await db.execute(
                update(EnterpriseMembership)
                .where(EnterpriseMembership.user_id == UUID(owner["id"]))
                .values(is_active=False)
            )
            await db.commit()
        stale = await hr_client.post(
            f"{API}/enterprises/hr-invitations/{renewed_id}/decision", json={"decision": "accept"}
        )
        assert stale.status_code == 404
        assert (await get_team(hr_client, hr["id"]))["joined"] == []


async def test_invalid_inputs_do_not_mutate_team(jobs_db):
    async with (
        make_client(jobs_db) as owner_client,
        make_client(jobs_db) as hr_client,
        make_client(jobs_db) as student_client,
    ):
        owner = await register(owner_client, "owner@example.com", display_name="所有者")
        org = await organization(owner_client, "甲企业")
        hr = await register(hr_client, "hr@example.com", display_name="人事成员")
        student = await register(
            student_client, "student@example.com", role="student", display_name="学生"
        )

        response = await owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-invitations",
            json={"userId": str(uuid4())},
        )
        assert_client_error(response)
        response = await owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-invitations",
            json={"userId": student["id"]},
        )
        assert_client_error(response)
        response = await owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-invitations",
            json={"userId": "not-a-uuid"},
        )
        assert_client_error(response)
        response = await owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-invitations",
            json={},
        )
        assert_client_error(response)

        team = await get_team(owner_client, owner["id"])
        assert owned_for(team, org["id"])["pending"] == []

        invited = await invite(owner_client, org["id"], hr["id"])
        invitation_id = owned_for(invited, org["id"])["pending"][0]["invitationId"]
        response = await hr_client.post(
            f"{API}/enterprises/hr-invitations/{invitation_id}/decision",
            json={"decision": "invalid"},
        )
        assert_client_error(response)
        response = await hr_client.post(
            f"{API}/enterprises/hr-invitations/{invitation_id}/decision",
            json={},
        )
        assert_client_error(response)
        response = await hr_client.post(
            f"{API}/enterprises/hr-invitations/{uuid4()}/decision",
            json={"decision": "accept"},
        )
        assert_gone_or_missing(response)

        # Invalid requests left the pending invitation intact.
        hr_team = await get_team(hr_client, hr["id"])
        assert [i["invitationId"] for i in hr_team["invitations"]] == [invitation_id]
        assert hr_team["joined"] == []

        response = await owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-members/{uuid4()}/deactivate",
            json={},
        )
        assert_client_error(response)
        response = await owner_client.post(
            f"{API}/enterprises/{org['id']}/hr-members/not-a-uuid/deactivate",
            json={},
        )
        assert_client_error(response)

        # Valid acceptance still works after rejected attempts.
        accepted = await decide(hr_client, invitation_id, "accept")
        assert {"enterpriseId": org["id"], "name": "甲企业"} in accepted["joined"]
