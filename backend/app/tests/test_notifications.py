"""Actual event transactions, recipient isolation and revocation; no model calls."""

import pytest
from sqlalchemy import event, func, select

from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership
from app.models.notification import Notification
from app.models.recruitment import Application, ApplicationEvent
from app.services.applications import ApplicationService
from app.tests.submission_helpers import application_payload
from app.tests.test_applications_api import close, setup
from app.tests.test_jobs_api import login_as_test_admin, organization


async def listing(client, suffix=""):
    response = await client.get("/api/v1/notifications" + suffix)
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def assert_team_notice_count(session, total):
    # The ready team includes one HR, who receives only the submission notification.
    assert await session.scalar(select(func.count()).select_from(Notification)) == total
    hr_events = await session.scalars(
        select(ApplicationEvent.event_type)
        .join(Notification, Notification.event_id == ApplicationEvent.id)
        .join(EnterpriseMembership, EnterpriseMembership.user_id == Notification.recipient_id)
        .where(EnterpriseMembership.role == MembershipRole.HR, EnterpriseMembership.is_active)
    )
    assert hr_events.all() == ["submitted"]


async def test_real_events_dedup_pagination_read_scope_and_revocation(
    jobs_db, tmp_path, monkeypatch
):
    hr, student, other, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        for _ in range(2):
            response = await student.post(
                "/api/v1/applications", json=await application_payload(student, rid)
            )
            assert response.status_code == 201
        aid = response.json()["data"]["id"]
        assert (await listing(student))["unreadCount"] == 1
        enterprise_notice = (await listing(hr))["items"][0]
        assert enterprise_notice["title"] == "新投递"
        assert tuple(enterprise_notice[key] for key in ("jobId", "jobTitle", "companyName")) == (
            job["id"],
            job["title"],
            job["companyName"],
        )
        assert set(enterprise_notice) == {
            "id",
            "type",
            "title",
            "createdAt",
            "readAt",
            "accessible",
            "jobId",
            "jobTitle",
            "companyName",
        }
        assert (await other.get("/api/v1/notifications")).status_code == 403
        await organization(other, "其他企业")
        assert (await listing(other))["total"] == 0
        nid = enterprise_notice["id"]
        for path, method in [(f"/{nid}/read", "post"), (f"/{nid}/target", "get")]:
            assert (await getattr(other, method)("/api/v1/notifications" + path)).status_code == 404
        for _ in range(2):
            assert (await hr.post(f"/api/v1/applications/{aid}/view")).status_code == 200
            assert (await hr.post(f"/api/v1/applications/{aid}/resume-download")).status_code == 200
        assert (
            await hr.post(
                f"/api/v1/applications/{aid}/reply",
                json={"kind": "continue", "text": "PRIVATE REPLY"},
            )
        ).status_code == 200
        result = await listing(student, "?page_size=2")
        assert result["total"] == 4 and len(result["items"]) == 2 and result["unreadCount"] == 4
        assert "PRIVATE REPLY" not in str(result)
        assert (await listing(student, "?page=2&page_size=2"))["items"][0]["id"] != result["items"][
            0
        ]["id"]
        assert all(
            (row["jobId"], row["jobTitle"], row["companyName"])
            == (job["id"], job["title"], job["companyName"])
            for row in result["items"]
        )
        student_nid = result["items"][0]["id"]
        target = (await student.get(f"/api/v1/notifications/{student_nid}/target")).json()["data"]
        assert target["href"] == f"/applications#application-{aid}"
        for _ in range(2):
            assert (await student.post(f"/api/v1/notifications/{student_nid}/read")).json()["data"][
                "unreadCount"
            ] == 3
        assert (await listing(student, "?unread_only=true"))["total"] == 3
        # Reading an in-progress reply is not a final hiring outcome.
        priority = await student.get("/api/v1/applications/mine?view=priority")
        assert priority.json()["data"]["items"][0]["id"] == str(aid)
        assert (await listing(hr))["total"] == 1  # Own view/download/reply do not notify HR.
        assert (await student.post("/api/v1/notifications/read-all")).json()["data"][
            "unreadCount"
        ] == 0
        for _ in range(2):
            assert (await student.post(f"/api/v1/applications/{aid}/withdraw")).status_code == 200
        student_notices = await listing(student)
        assert student_notices["unreadCount"] == 1
        assert all(row["accessible"] for row in student_notices["items"])
        withdrawn_notice = student_notices["items"][0]
        assert withdrawn_notice["title"] == "投递授权已撤回"
        target = await student.get(f"/api/v1/notifications/{withdrawn_notice['id']}/target")
        assert target.status_code == 200
        assert target.json()["data"]["href"] == f"/applications#application-{aid}"
        enterprise = await listing(hr)
        assert enterprise["total"] == 2
        assert all(not row["accessible"] for row in enterprise["items"])
        context_fields = {"jobId", "jobTitle", "companyName"}
        assert all(not context_fields & row.keys() for row in enterprise["items"])
        assert all("撤回或当前" in row["title"] for row in enterprise["items"])
        assert (await hr.get(f"/api/v1/notifications/{nid}/target")).status_code == 404
        assert (await hr.post(f"/api/v1/notifications/{nid}/read")).status_code == 200
        assert (await student.get("/api/v1/notifications?page=0")).status_code == 422
        assert (await student.get("/api/v1/notifications?page_size=51")).status_code == 422
        async with factory() as session:
            assert await session.scalar(select(func.count()).select_from(ApplicationEvent)) == 5
            await assert_team_notice_count(session, 8)
    finally:
        await close(hr, student, other)


@pytest.mark.parametrize(
    "snapshot, accessible", [({}, False), (None, False), ({"legacy": True}, True)]
)
async def test_list_and_target_agree_on_historical_snapshot(
    jobs_db, tmp_path, monkeypatch, snapshot, accessible
):
    hr, student, other, _job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        response = await student.post(
            "/api/v1/applications", json=await application_payload(student, rid)
        )
        assert response.status_code == 201
        async with factory() as session:
            application = await session.scalar(select(Application))
            application.report_id = None
            application.report_snapshot = snapshot
            await session.commit()

        for actor in (student, hr):
            (notice,) = (await listing(actor))["items"]
            assert notice["accessible"] is accessible
            assert ("jobId" in notice) is accessible
            target = await actor.get(f"/api/v1/notifications/{notice['id']}/target")
            assert target.status_code == (200 if accessible else 404)
    finally:
        await close(hr, student, other)


async def test_transaction_rollback_leaves_no_event_or_notification(jobs_db, tmp_path, monkeypatch):
    hr, student, other, _job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    from app.services import applications

    async def fail(*_args):
        raise RuntimeError("synthetic transactional notification failure")

    monkeypatch.setattr(applications, "notify_application_event", fail)
    from app.models.identity import User
    from app.schemas.applications import ApplicationCreate

    async with factory() as session:
        owner = await session.scalar(select(User).where(User.email == "student@example.com"))
        with pytest.raises(RuntimeError):
            await ApplicationService(session).create(
                ApplicationCreate.model_validate(await application_payload(student, rid)), owner
            )
        await session.rollback()
    async with factory() as session:
        for model in (Application, ApplicationEvent, Notification):
            assert await session.scalar(select(func.count()).select_from(model)) == 0
    await close(hr, student, other)


async def test_membership_loss_rechecks_old_notice_without_leaking_details(
    jobs_db, tmp_path, monkeypatch
):
    hr, student, other, _job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        await student.post(
            "/api/v1/applications", json=await application_payload(student, rid)
        )
        nid = (await listing(hr))["items"][0]["id"]
        assert (await hr.get(f"/api/v1/notifications/{nid}/target")).status_code == 200
        async with factory() as session:
            membership = await session.scalar(select(EnterpriseMembership).where(
                EnterpriseMembership.role == MembershipRole.REVIEWER
            ))
            membership.is_active = False
            await session.commit()
        assert (await hr.get("/api/v1/notifications")).status_code == 401
        hr.headers["X-Enterprise-Role"] = "owner"
        assert (await hr.get("/api/v1/notifications")).status_code == 401
        # Only a fresh login with the original administrator's key is accepted.
        await login_as_test_admin(hr)
        assert (await listing(hr))["items"] == []
        assert (await hr.get(f"/api/v1/notifications/{nid}/target")).status_code == 404
    finally:
        await close(hr, student, other)


async def test_postgres_concurrent_view_deduplicates_event_and_notice(
    matching_db, tmp_path, monkeypatch
):
    import asyncio

    if matching_db[1].kw["bind"].dialect.name != "postgresql":
        pytest.skip("PostgreSQL row lock integration only")
    hr, student, other, _job, rid, _resume, _raw, factory = await setup(
        matching_db, tmp_path, monkeypatch
    )
    try:
        response = await student.post(
            "/api/v1/applications", json=await application_payload(student, rid)
        )
        aid = response.json()["data"]["id"]
        responses = await asyncio.gather(
            *[hr.post(f"/api/v1/applications/{aid}/view") for _ in range(4)]
        )
        assert all(r.status_code == 200 for r in responses)
        assert (await listing(student))["unreadCount"] == 2
        async with factory() as session:
            assert await session.scalar(select(func.count()).select_from(ApplicationEvent)) == 2
            await assert_team_notice_count(session, 4)
    finally:
        await close(hr, student, other)


async def test_authorized_target_detail_is_read_only_and_last_page_recovers(
    jobs_db, tmp_path, monkeypatch
):
    hr, student, other, _job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        response = await student.post(
            "/api/v1/applications", json=await application_payload(student, rid)
        )
        aid = response.json()["data"]["id"]
        for actor in (student, hr):
            detail = await actor.get(f"/api/v1/applications/{aid}")
            assert detail.status_code == 200
            assert detail.json()["data"]["id"] == aid and "report" not in detail.json()["data"]
        await organization(other, "其他企业")
        assert (await other.get(f"/api/v1/applications/{aid}")).status_code == 404
        async with factory() as session:
            assert await session.scalar(select(func.count()).select_from(ApplicationEvent)) == 1
            await assert_team_notice_count(session, 3)
        await hr.post(f"/api/v1/applications/{aid}/view")
        notification_queries = []

        @event.listens_for(factory.kw["bind"].sync_engine, "before_cursor_execute")
        def record_notification_select(_connection, _cursor, statement, *_args):
            sql = " ".join(statement.lower().split())
            if sql.startswith("select ") and " from notifications " in sql:
                notification_queries.append("count" if sql.startswith("select count(") else "page")

        second = await listing(student, "?page=2&page_size=1&unread_only=true")
        assert second["page"] == 2 and second["total"] == second["unreadCount"] == 2
        assert notification_queries == ["count", "page"]
        await student.post(f"/api/v1/notifications/{second['items'][0]['id']}/read")
        recovered = await listing(student, "?page=2&page_size=1&unread_only=true")
        assert recovered["page"] == 1 and len(recovered["items"]) == 1
        await student.post("/api/v1/notifications/read-all")
        for actor, suffix in ((student, "&unread_only=true"), (other, "")):
            notification_queries.clear()
            empty = await listing(actor, f"?page=99&pageSize=2{suffix}")
            assert empty == {"items": [], "total": 0, "page": 1, "pageSize": 2, "unreadCount": 0}
            assert notification_queries == ["count"]

        notification_queries.clear()
        history = await listing(student)
        assert history["total"] == len(history["items"]) == 2 and history["unreadCount"] == 0
        assert notification_queries == ["count", "page", "count"]
        await student.post(f"/api/v1/applications/{aid}/withdraw")
        assert (await hr.get(f"/api/v1/applications/{aid}")).status_code == 404
        assert (await student.get(f"/api/v1/applications/{aid}")).status_code == 200
    finally:
        await close(hr, student, other)

async def test_student_product_scope_excludes_fixture_without_consuming_it(
    jobs_db, tmp_path, monkeypatch
):
    from uuid import UUID

    from app.models.recruitment import Job
    from app.tools.fixture_provenance import FIXTURE_JOB_OWNERS

    hr, student, other, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        response = await student.post(
            "/api/v1/applications", json=await application_payload(student, rid)
        )
        assert response.status_code == 201
        notice = (await listing(student))["items"][0]
        job_id = UUID(job["id"])
        async with factory() as session:
            saved_job = await session.get(Job, job_id)
            monkeypatch.setitem(FIXTURE_JOB_OWNERS, job_id, saved_job.created_by)
        assert (await listing(student)) == {
            "items": [], "total": 0, "page": 1, "pageSize": 20, "unreadCount": 0,
        }
        path = f"/api/v1/notifications/{notice['id']}"
        assert (await student.get(f"{path}/target")).status_code == 404
        assert (await student.post(f"{path}/read")).status_code == 404
        response = await student.post("/api/v1/notifications/read-all")
        assert response.json()["data"]["unreadCount"] == 0
        async with factory() as session:
            assert (await session.get(Notification, UUID(notice["id"]))).read_at is None
        assert (await listing(hr))["total"] == 1
    finally:
        await close(hr, student, other)
