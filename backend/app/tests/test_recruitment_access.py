"""Synthetic SQLite regressions for live visibility, projection and round ownership."""

from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import select, update

from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership
from app.models.recruitment import HiringRound
from app.services.applications import ApplicationService
from app.tests.test_applications_api import close, setup
from app.tests.test_jobs_api import organization
from app.tests.test_recruitment_v3 import (
    _handoff,
    _hr_member,
    _recruitment_entry,
    _slot,
    _submit,
    _withdraw,
)
from app.tests.test_z57_pagination import seed_owned_applications, source_scope


async def test_board_access_is_job_bound_and_membership_sensitive(jobs_db, tmp_path, monkeypatch):
    owner, student, other, job, rid, _, _, factory = await setup(jobs_db, tmp_path, monkeypatch)
    hr = await _hr_member(jobs_db[0], factory, job, "board-hr@example.com")
    try:
        aid = await _submit(student, rid, legacy_factory=factory)
        base = f"/api/v1/applications/{aid}"
        path = f"/api/v1/jobs/{job['id']}/applications/access"
        opened = (await owner.post(f"{base}/view")).json()["data"]
        scope = await source_scope(factory, job["id"], str(rid))
        second, = await seed_owned_applications(factory, scope, count=1, statuses=["viewed"])
        other_id = second["application_id"]
        viewed = (await owner.post(f"/api/v1/applications/{other_id}/view")).json()["data"]
        await _handoff(owner, other_id, viewed["workflowVersion"], True)
        assert (await student.get(path)).status_code == 404
        assert (await other.get(path)).status_code == 403
        assert (await owner.get(path)).json()["data"] == {
            "versions": {aid: opened["workflowVersion"]}, "canTransfer": True,
        }
        empty = {"versions": {}, "canTransfer": False}
        assert (await hr.get(path)).json()["data"] == empty
        grant = await _handoff(owner, aid, opened["workflowVersion"], True)
        response = await hr.get(path)
        assert "no-store" in response.headers["cache-control"]
        assert response.json()["data"] == {
            "versions": {aid: grant["workflowVersion"]}, "canTransfer": False,
        }
        revoked = await _handoff(owner, aid, grant["workflowVersion"], False)
        assert (await hr.get(path)).json()["data"] == empty
        await _handoff(owner, aid, revoked["workflowVersion"], True)
        await _withdraw(student, aid)
        assert (await hr.get(path)).json()["data"] == empty
        assert (await owner.get(path)).json()["data"]["versions"] == {}
        async with factory() as session:
            await session.execute(
                update(EnterpriseMembership)
                .where(
                    EnterpriseMembership.role == MembershipRole.HR,
                    EnterpriseMembership.enterprise_id == UUID(job["enterpriseId"]),
                )
                .values(is_active=False)
            )
            await session.commit()
        assert (await hr.get(path)).status_code == 401
    finally:
        await close(hr, owner, student, other)


async def test_report_and_reply_are_projected_in_original_transaction(
    jobs_db, tmp_path, monkeypatch,
):
    owner, student, other, _, rid, _, _, factory = await setup(jobs_db, tmp_path, monkeypatch)
    try:
        aid = await _submit(student, rid, legacy_factory=factory)
        base = f"/api/v1/applications/{aid}"
        original_access = ApplicationService._access
        original_view = ApplicationService.view
        projected = []

        async def remember_access(service, *args, **kwargs):
            result = await original_access(service, *args, **kwargs)
            assert kwargs.get("lock")
            service.transaction = service.session.sync_session.get_transaction()
            return result

        async def check_projection(service, *args, **kwargs):
            assert service.transaction.is_active
            assert service.session.sync_session.get_transaction() is service.transaction
            projected.append(kwargs.get("include_report", False))
            return await original_view(service, *args, **kwargs)

        monkeypatch.setattr(ApplicationService, "_access", remember_access)
        monkeypatch.setattr(ApplicationService, "view", check_projection)
        detail = await owner.get(base)
        assert detail.status_code == 200
        assert "report" not in detail.json()["data"]
        opened = await owner.post(f"{base}/view")
        assert opened.status_code == 200
        assert opened.json()["data"]["report"]["id"] == str(rid)
        sent = await owner.post(f"{base}/reply", json={"kind": "continue", "text": "请查收"})
        assert sent.status_code == 200
        assert sent.json()["data"]["replyText"] == "请查收"
        assert projected == [False, True, False]
    finally:
        await close(owner, student, other)


async def test_foreign_round_cannot_be_modified_or_count_towards_archive(
    jobs_db, tmp_path, monkeypatch,
):
    owner, student, other, job, rid, _, _, factory = await setup(jobs_db, tmp_path, monkeypatch)
    hr = await _hr_member(jobs_db[0], factory, job, "rounds-hr@example.com")
    try:
        foreign = await organization(other, "异地组织")
        aid = await _submit(student, rid, legacy_factory=factory)
        base = f"/api/v1/applications/{aid}"
        await owner.post(f"{base}/view")
        reply = await owner.post(f"{base}/reply", json={"kind": "continue", "text": "请查收"})
        grant = await _handoff(owner, aid, reply.json()["data"]["workflowVersion"], True)
        version = {"version": grant["workflowVersion"]}
        async with factory() as session:
            session.add(HiringRound(
                enterprise_id=UUID(foreign["id"]),
                application_id=UUID(aid),
                round_number=1,
                starts_at=datetime.now(UTC) + timedelta(hours=12),
                location="另一组织场地",
                status="pending",
            ))
            await session.commit()
        assert (await _recruitment_entry(hr, aid))["rounds"] == []
        assert (await hr.get(base)).json()["data"]["appointments"] == []
        change = await hr.put(
            f"{base}/rounds/1",
            json={**version, "startsAt": _slot(24), "location": "新场地"},
        )
        assert change.status_code == 409
        assert "另一组织场地" not in change.text
        async with factory() as session:
            actual = await session.scalar(
                select(HiringRound).where(HiringRound.application_id == UUID(aid))
            )
            assert actual.location == "另一组织场地"
            actual.status = "submitted"
            actual.scores = [100, 98, 96, 88]
            await session.commit()
        assert (await hr.post(f"{base}/archive", json=version)).status_code == 409
        unchanged = await _recruitment_entry(hr, aid)
        assert unchanged["version"] == version["version"]
        assert not unchanged["archived"] and not unchanged["rounds"]
    finally:
        await close(hr, owner, student, other)
