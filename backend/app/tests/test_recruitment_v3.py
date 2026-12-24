"""Real HTTP edge cases for the v3 recruitment workflow on synthetic SQLite fixtures."""

from __future__ import annotations

import csv
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from urllib.parse import unquote
from uuid import UUID

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select, update

from app.models.audit import AuditLog
from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership, StudentProfile
from app.models.notification import Notification
from app.models.recruitment import Application, ApplicationEvent, HiringRound
from app.services.application_scope import iso_utc
from app.services.recruitment import _csv_text
from app.services.recruitment_result import FINAL_RESULT_EVENT
from app.tests.submission_helpers import submit_receipt
from app.tests.test_applications_api import close, setup
from app.tests.test_jobs_api import add_role, admin_organization, register, seed_member
from app.tests.test_z57_pagination import seed_owned_applications, source_scope


def _norm(key):
    return key.replace("_", "").lower()


def _get(mapping, *names):
    normalized = {_norm(key): value for key, value in mapping.items()}
    for name in names:
        if _norm(name) in normalized:
            return normalized[_norm(name)]
    raise AssertionError(f"missing {names[0]} in {sorted(mapping)}")


def _version_of(data):
    version = _get(data, "workflowVersion", "version")
    assert isinstance(version, int)
    return version


def _rejected(response):
    assert response.status_code in (409, 422), response.text


def _has_scores(payload):
    if isinstance(payload, dict):
        return any(_norm(key) == "scores" or _has_scores(value) for key, value in payload.items())
    if isinstance(payload, list):
        return any(_has_scores(value) for value in payload)
    return False


def _slot(offset_hours):
    return (datetime.now(UTC) + timedelta(hours=offset_hours)).isoformat()


def _duration_seconds(appointment):
    start = datetime.fromisoformat(
        str(_get(appointment, "startsAt", "startAt")).replace("Z", "+00:00")
    )
    end = datetime.fromisoformat(str(_get(appointment, "endsAt", "endAt")).replace("Z", "+00:00"))
    return (end - start).total_seconds()


async def _hr_member(app, factory, job, email):
    client = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    user = await register(client, email)
    async with factory() as session:
        await seed_member(session,
            EnterpriseMembership(
                enterprise_id=UUID(job["enterpriseId"]),
                user_id=UUID(user["id"]),
                role=MembershipRole.HR,
                is_active=True,
            )
        )
        await session.commit()
    return client


async def _submit(student, report_id, *, legacy_factory=None):
    receipt = await submit_receipt(student, report_id, legacy_factory=legacy_factory)
    return receipt["id"]


async def _recruitment_entry(hr, application_id):
    response = await hr.get("/api/v1/recruitment")
    assert response.status_code == 200, response.text
    for item in response.json()["data"]["items"]:
        if str(_get(item, "applicationId")) == str(application_id):
            return item
    return None


async def _handoff(owner, application_id, version, transferred):
    response = await owner.put(
        f"/api/v1/applications/{application_id}/handoff",
        json={"version": version, "transferred": transferred},
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _put_round(hr, application_id, number, version, offset_hours=24):
    response = await hr.put(
        f"/api/v1/applications/{application_id}/rounds/{number}",
        json={"version": version, "startsAt": _slot(offset_hours), "location": "线上会议室"},
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _put_scores(hr, application_id, number, version, scores, submit):
    response = await hr.put(
        f"/api/v1/applications/{application_id}/rounds/{number}/scores",
        json={"version": version, "scores": scores, "submit": submit},
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _archive(hr, application_id, version):
    response = await hr.post(
        f"/api/v1/applications/{application_id}/archive", json={"version": version}
    )
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _student_view(student, application_id):
    response = await student.get(f"/api/v1/applications/{application_id}")
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _withdraw(student, application_id):
    response = await student.post(f"/api/v1/applications/{application_id}/withdraw")
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def test_hr_only_grades_survive_a_legacy_round_and_export(jobs_db, tmp_path, monkeypatch):
    owner, student, other, job, report_id, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    hr = await _hr_member(jobs_db[0], factory, job, "hr-grades@example.com")
    try:
        aid = await _submit(student, report_id, legacy_factory=factory)
        url = f"/api/v1/applications/{aid}"
        view = (await owner.post(f"{url}/view")).json()["data"]
        await _handoff(owner, aid, view["workflowVersion"], True)
        entry = await _recruitment_entry(hr, aid)
        one = await _put_round(hr, aid, 1, entry["version"])
        old_scores = [0, 70, 65, 100]
        one = await _put_scores(hr, aid, 1, one["version"], old_scores, True)
        two = await _put_round(hr, aid, 2, one["version"], 48)
        old, current = two["rounds"]
        assert old["scores"] == old_scores and current["scores"] is None
        payload = {"version": two["version"], "levels": ["优秀", None, "正常", "较差"],
                   "ratingNote": "交流时偏内向。", "submit": False}
        endpoint = f"{url}/rounds/2/scores"
        assert (await hr.put(endpoint, json={**payload, "submit": True})).status_code == 422
        assert (await hr.put(endpoint, json={**payload, "scores": old_scores})).status_code == 422
        assert (await hr.put(endpoint, json=payload)).status_code == 200
        draft = await _recruitment_entry(hr, aid)
        assert draft["rounds"][1]["hrReview"] == {
            "levels": payload["levels"], "note": payload["ratingNote"]
        }
        assert draft["rounds"][1]["scores"] is None
        payload.update(
            version=draft["version"], submit=True, levels=["优秀", "良好", "正常", "较差"]
        )
        assert (await hr.put(endpoint, json=payload)).status_code == 200
        done = await _recruitment_entry(hr, aid)
        assert done["rounds"][0] == old
        assert done["rounds"][1]["hrReview"]["levels"] == payload["levels"]
        public = await _student_view(student, aid)
        assert "hrReview" not in str(public) and "交流时偏内向" not in str(public)
        async with factory() as session:
            for i in (1, 2):
                await session.execute(update(HiringRound).where(
                    HiringRound.application_id == UUID(aid), HiringRound.round_number == i
                ).values(starts_at=datetime.now(UTC) - timedelta(days=3-i)))
            await session.commit()
        result = await hr.post(
            f"{url}/result", json={"version": done["version"], "kind": "passed", "confirmed": True}
        )
        assert result.status_code == 200
        archived = await _archive(hr, aid, result.json()["data"]["version"])
        exported = await hr.post(f"{url}/archive/export", json={"version": archived["version"]})
        assert exported.status_code == 200
        assert "智能捷聘-面试评分-" in unquote(exported.headers["content-disposition"])
        rows = list(csv.reader(exported.content.decode("utf-8-sig").splitlines()))
        assert [r[6] for r in rows[1:5]] == list(map(str, old_scores))
        assert [r[7] for r in rows[5:]] == payload["levels"]
        assert all(len(r) == len(rows[0]) for r in rows)
        assert all(r[5:7] == ["", ""] for r in rows[5:])
    finally:
        await close(owner, hr, student, other)


async def test_handoff_rounds_scores_archive_happy_path(jobs_db, tmp_path, monkeypatch):
    owner, student, _outsider, job, report_id, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    hr = await _hr_member(jobs_db[0], factory, job, "hr-rounds@example.com")
    try:
        application_id = await _submit(student, report_id, legacy_factory=factory)
        view = (await owner.post(f"/api/v1/applications/{application_id}/view")).json()["data"]
        assert isinstance(view["workflowVersion"], int)
        assert view["canTransfer"] is True and view["transferredToHr"] is False

        listed = await hr.get(f"/api/v1/jobs/{job['id']}/applications")
        assert listed.status_code == 200, listed.text
        assert all(
            str(item.get("id") or item.get("applicationId")) != str(application_id)
            for item in listed.json()["data"]["items"]
        )
        assert await _recruitment_entry(hr, application_id) is None
        assert (await hr.get(f"/api/v1/applications/{application_id}")).status_code == 404

        await _handoff(owner, application_id, view["workflowVersion"], True)
        entry = await _recruitment_entry(hr, application_id)
        assert entry is not None
        assert _get(entry, "rounds") == [] and _get(entry, "archived") is False
        assert (await hr.get(f"/api/v1/applications/{application_id}")).status_code == 200

        first = await _put_round(hr, application_id, 1, _version_of(entry))
        assert len(_get(first, "rounds")) == 1
        export = f"/api/v1/applications/{application_id}/archive/export"
        assert (await hr.post(export, json={"version": first["version"]})).status_code == 409

        # the next round needs the current round's submitted feedback first
        _rejected(
            await hr.put(
                f"/api/v1/applications/{application_id}/rounds/2",
                json={
                    "version": _version_of(first),
                    "startsAt": _slot(48),
                    "location": "线上会议室",
                },
            )
        )
        assert len(_get(await _recruitment_entry(hr, application_id), "rounds")) == 1

        # a draft may keep nulls, submission needs four real scores
        draft = await _put_scores(hr, application_id, 1, _version_of(first), [None] * 4, False)
        _rejected(
            await hr.put(
                f"/api/v1/applications/{application_id}/rounds/1/scores",
                json={"version": _version_of(draft), "scores": [None] * 4, "submit": True},
            )
        )
        submitted = await _put_scores(
            hr, application_id, 1, _version_of(draft), [88, 76, 64, 52], True
        )

        # The round itself is locked before any result or archive exists.
        locked = await _recruitment_entry(hr, application_id)
        assert locked["version"] == submitted["version"]
        assert locked["rounds"][0]["status"] == "submitted"
        assert not locked["archived"] and locked["finalResult"] is None
        rescore = await hr.put(
            f"/api/v1/applications/{application_id}/rounds/1/scores",
            json={"version": locked["version"], "scores": [10, 20, 30, 40], "submit": True},
        )
        assert rescore.status_code == 409 and "已结束" in rescore.json()["message"]
        unchanged = await _recruitment_entry(hr, application_id)
        assert unchanged["version"] == locked["version"]
        assert unchanged["rounds"] == locked["rounds"]
        assert unchanged["rounds"][0]["scores"] == [88, 76, 64, 52]

        second = await _put_round(hr, application_id, 2, _version_of(submitted), 48)
        assert len(_get(second, "rounds")) == 2

        # archiving waits for the last round's feedback
        _rejected(
            await hr.post(
                f"/api/v1/applications/{application_id}/archive",
                json={"version": _version_of(second)},
            )
        )
        final = await _put_scores(
            hr, application_id, 2, _version_of(second), [95, 90, 85, 80], True
        )

        stale = await hr.post(
            f"/api/v1/applications/{application_id}/archive",
            json={"version": _version_of(final) + 1},
        )
        assert stale.status_code == 409, stale.text
        assert (
            await hr.post(
                f"/api/v1/applications/{application_id}/archive",
                json={"version": final["version"]},
            )
        ).status_code == 409
        replied = await hr.post(
            f"/api/v1/applications/{application_id}/reply",
            json={"kind": "continue", "text": "合成测试，已完成两轮面试。"},
        )
        assert replied.status_code == 200, replied.text
        archived = await _archive(hr, application_id, replied.json()["data"]["workflowVersion"])
        assert _get(archived, "archived") is True
        assert _get(await _recruitment_entry(hr, application_id), "archived") is True

        # After both interviews, a result is blocked by the legacy archive alone.
        last_start = max(datetime.fromisoformat(r["startsAt"]) for r in archived["rounds"])
        with monkeypatch.context() as clock:
            after_rounds = last_start + timedelta(hours=1, seconds=1)
            clock.setattr("app.services.recruitment._now", lambda: after_rounds)
            current = await _recruitment_entry(hr, application_id)
            assert current["archived"] and current["version"] == archived["version"]
            assert current["replyKind"] == "continue" and current["finalResult"] is None
            assert current["awaitingInterviewStart"] is False
            late_result = await hr.post(
                f"/api/v1/applications/{application_id}/result",
                json={"version": current["version"], "kind": "passed", "confirmed": True},
            )
            assert late_result.status_code == 409 and "已归档" in late_result.json()["message"]
            unchanged = await _recruitment_entry(hr, application_id)
            assert unchanged["version"] == current["version"]
            assert unchanged["archived"] and unchanged["finalResult"] is None
            async with factory() as session:
                event = await session.scalar(
                    select(ApplicationEvent.id).where(
                        ApplicationEvent.application_id == UUID(application_id),
                        ApplicationEvent.event_type == FINAL_RESULT_EVENT,
                    )
                )
                assert event is None

        version = {"version": archived["version"]}
        assert (await owner.post(export, json=version)).status_code == 404
        assert (await student.post(export, json=version)).status_code == 404
        file = await hr.post(export, json=version)
        assert file.status_code == 200 and "no-store" in file.headers["cache-control"]
        rows = list(csv.reader(file.content.decode("utf-8-sig").splitlines()))
        assert len(rows) == 3 and len(rows[0]) == 8
        assert rows[1][2:7] == ["1", "88", "76", "64", "52"]
        assert rows[2][2:7] == ["2", "95", "90", "85", "80"]
        assert "合成测试" not in file.text and "线上会议室" not in file.text

        detail = await _student_view(student, application_id)
        appointments = _get(detail, "appointments")
        assert len(appointments) == 2
        for appointment in appointments:
            assert _duration_seconds(appointment) == 3600
            assert not _has_scores(appointment)

        _rejected(
            await hr.put(
                f"/api/v1/applications/{application_id}/rounds/3",
                json={
                    "version": _version_of(archived),
                    "startsAt": _slot(72),
                    "location": "线上会议室",
                },
            )
        )
        withheld = await _handoff(owner, application_id, archived["version"], False)
        assert (await hr.post(export, json=version)).status_code == 404
        assert await _recruitment_entry(hr, application_id) is None
        restored = await _handoff(owner, application_id, withheld["workflowVersion"], True)
        assert (await hr.post(export, json=version)).status_code == 409
        fresh = await hr.post(export, json={"version": restored["workflowVersion"]})
        assert fresh.content == file.content
        await _withdraw(student, application_id)
        assert (
            await hr.post(export, json={"version": restored["workflowVersion"]})
        ).status_code == 404
        assert await _recruitment_entry(hr, application_id) is None
        assert (await hr.get(f"/api/v1/applications/{application_id}")).status_code == 404
    finally:
        await close(hr, owner, student, _outsider)


async def test_handoff_false_and_student_withdraw_revoke_hr_access(jobs_db, tmp_path, monkeypatch):
    owner, student, _outsider, job, report_id, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    hr = await _hr_member(jobs_db[0], factory, job, "hr-revoke@example.com")
    try:
        application_id = await _submit(student, report_id, legacy_factory=factory)
        view = (await owner.post(f"/api/v1/applications/{application_id}/view")).json()["data"]
        assert (await hr.get("/api/v1/notifications")).json()["data"]["items"] == []
        granted = await _handoff(owner, application_id, _version_of(view), True)
        notice = (await hr.get("/api/v1/notifications")).json()["data"]["items"][0]
        assert notice["accessible"] is True and notice["title"] == "投递已转交 HR"
        target = f"/api/v1/notifications/{notice['id']}/target"
        assert (await hr.get(target)).status_code == 200
        access = "/api/v1/recruitment?scope=access"
        assert (await hr.get(access)).json()["data"] == {
            "versions": {application_id: granted["workflowVersion"]}
        }
        assert await _recruitment_entry(hr, application_id) is not None
        assert (await hr.get(f"/api/v1/applications/{application_id}")).status_code == 200

        base = f"/api/v1/applications/{application_id}"
        first = await _put_round(hr, application_id, 1, _version_of(granted))
        draft = await _put_scores(
            hr, application_id, 1, first["version"], [87, None, 70, 40], False
        )
        public = (await _student_view(student, application_id))["appointments"][0]
        assert public["status"] == "pending" and not _has_scores(public)
        revoked = await _handoff(owner, application_id, draft["version"], False)
        assert (await hr.get(target)).status_code == 404
        assert (await hr.get(access)).json()["data"] == {"versions": {}}
        old_notice = (await hr.get("/api/v1/notifications")).json()["data"]["items"][0]
        assert old_notice["accessible"] is False and "jobTitle" not in old_notice
        assert await _recruitment_entry(hr, application_id) is None
        assert (await hr.post(f"{base}/resume-download")).status_code == 404
        assert (await hr.post(f"{base}/view")).status_code == 404
        assert (await hr.get(f"{base}/verification")).status_code == 404
        assert (await hr.get(f"/api/v1/jobs/{job['id']}/applications")).json()["data"]["total"] == 0
        assert (await hr.get(f"/api/v1/applications/{application_id}")).status_code == 404
        assert (
            await owner.put(
                f"/api/v1/applications/{application_id}/handoff",
                json={"version": _version_of(granted), "transferred": False},
            )
        ).status_code == 409

        detail = await _student_view(student, application_id)
        appointments = _get(detail, "appointments")
        assert appointments == [
            {"roundNumber": 1, "status": "cancelled", "startsAt": "", "endsAt": "", "location": ""}
        ]
        assert not _has_scores(appointments)

        await _handoff(owner, application_id, _version_of(revoked), True)
        restored = await _recruitment_entry(hr, application_id)
        assert restored["rounds"][0]["status"] == "cancelled"
        assert restored["rounds"][0]["scores"] is None
        renewed = await _put_round(hr, application_id, 1, restored["version"])
        assert renewed["rounds"][0]["scores"] is None

        await _withdraw(student, application_id)
        assert (await _student_view(student, application_id))["appointments"] == appointments
        assert (await hr.post(f"{base}/resume-download")).status_code == 404
        assert (await owner.post(f"{base}/view")).status_code == 404
        assert await _recruitment_entry(hr, application_id) is None
        assert (await hr.get(f"/api/v1/applications/{application_id}")).status_code == 404
    finally:
        await close(hr, owner, student, _outsider)


async def test_cross_enterprise_and_stale_version_denials(jobs_db, tmp_path, monkeypatch):
    owner, student, outsider, job, report_id, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    hr = await _hr_member(jobs_db[0], factory, job, "hr-denied@example.com")
    try:
        await admin_organization(outsider)
        application_id = await _submit(student, report_id, legacy_factory=factory)
        view = (await owner.post(f"/api/v1/applications/{application_id}/view")).json()["data"]
        version = _version_of(view)

        assert (await student.get("/api/v1/recruitment")).status_code == 403
        assert (await outsider.get("/api/v1/recruitment")).status_code == 403
        assert (await outsider.get(f"/api/v1/applications/{application_id}")).status_code == 404
        assert (
            await outsider.put(
                f"/api/v1/applications/{application_id}/handoff",
                json={"version": version, "transferred": True},
            )
        ).status_code == 404
        assert (
            await hr.put(
                f"/api/v1/applications/{application_id}/handoff",
                json={"version": version, "transferred": True},
            )
        ).status_code in (403, 404)
        assert (await hr.post(f"/api/v1/applications/{application_id}/view")).status_code in (
            403,
            404,
        )

        assert (
            await owner.put(
                f"/api/v1/applications/{application_id}/handoff",
                json={"version": version + 7, "transferred": True},
            )
        ).status_code == 409
        await _handoff(owner, application_id, version, True)

        entry = await _recruitment_entry(hr, application_id)
        assert entry is not None and _get(entry, "rounds") == []
        scheduled = await _put_round(hr, application_id, 1, _version_of(entry))
        assert (
            await hr.put(
                f"/api/v1/applications/{application_id}/rounds/1/scores",
                json={
                    "version": _version_of(scheduled) + 9,
                    "scores": [70, 70, 70, 70],
                    "submit": True,
                },
            )
        ).status_code == 409
        _rejected(
            await hr.put(
                f"/api/v1/applications/{application_id}/rounds/2",
                json={
                    "version": _version_of(scheduled),
                    "startsAt": _slot(50),
                    "location": "线上会议室",
                },
            )
        )
    finally:
        await close(hr, owner, student, outsider)


def test_spreadsheet_text_remains_literal():
    assert _csv_text("  =1+1") == "'=1+1"
    assert _csv_text("  @value") == "'@value"
    assert _csv_text("设计师") == "设计师"


async def test_one_candidate_two_jobs(jobs_db, tmp_path, monkeypatch):
    owner, student, outsider, job, rid, _, _, factory = await setup(jobs_db, tmp_path, monkeypatch)
    hr = await _hr_member(jobs_db[0], factory, job, "hr-conflict@example.com")
    try:
        scope = await source_scope(factory, job["id"], str(rid))
        rows = await seed_owned_applications(factory, scope, count=2, statuses=["viewed", "viewed"])
        first, second = [row["application_id"] for row in rows]
        for aid in (first, second):
            item = await _student_view(student, aid)
            await _handoff(owner, aid, item["workflowVersion"], True)
        a = await _recruitment_entry(hr, first)
        b = await _recruitment_entry(hr, second)
        assert a["jobId"] != b["jobId"] and a["candidateId"] == b["candidateId"]
        scheduled = await _put_round(hr, first, 1, a["version"])
        t = datetime.fromisoformat(scheduled["rounds"][0]["startsAt"])
        path = f"/api/v1/applications/{second}/rounds/1"
        for minutes, room in [(20, "另一间会议室"), (59, "线上会议室"), (-30, "第三会议室")]:
            response = await hr.put(
                path,
                json={
                    "version": b["version"],
                    "location": room,
                    "startsAt": (t + timedelta(minutes=minutes)).isoformat(),
                },
            )
            assert response.status_code == 409
        response = await hr.put(
            path,
            json={
                "version": b["version"],
                "location": "线上会议室",
                "startsAt": (t + timedelta(minutes=60)).isoformat(),
            },
        )
        assert response.status_code == 200, response.text
        await _withdraw(student, first)
        assert await _recruitment_entry(hr, first) is None
        assert (await _recruitment_entry(hr, second))["rounds"][0]["status"] == "pending"
    finally:
        await close(hr, owner, student, outsider)


@pytest.fixture
async def room_candidates(jobs_db, tmp_path, monkeypatch):
    owner, student, outsider, job, rid, _, _, factory = await setup(jobs_db, tmp_path, monkeypatch)
    hr = await _hr_member(jobs_db[0], factory, job, "hr-room@example.com")
    other_hr = await _hr_member(jobs_db[0], factory, job, "hr-room-two@example.com")
    client = AsyncClient(transport=ASGITransport(app=jobs_db[0]), base_url="http://test")
    try:
        other = await register(client, "second-student@example.com", "student")
        async with factory() as session:
            profile = await session.scalar(
                select(StudentProfile.id).where(StudentProfile.user_id == UUID(other["id"]))
            )
        scope = await source_scope(factory, job["id"], str(rid))
        a = await _submit(student, rid, legacy_factory=factory)
        first = (await owner.post(f"/api/v1/applications/{a}/view")).json()["data"]
        await _handoff(owner, a, first["workflowVersion"], True)
        second = await seed_owned_applications(
            factory, dict(scope, student_id=profile), count=1, statuses=["viewed"]
        )
        b = second[0]["application_id"]
        await _handoff(owner, b, (await _student_view(client, b))["workflowVersion"], True)
        entry = await _recruitment_entry(hr, a)
        other_entry = await _recruitment_entry(other_hr, b)
        assert entry["candidateId"] != other_entry["candidateId"]
        assert entry["jobId"] != other_entry["jobId"]
        assert entry["rounds"] == other_entry["rounds"] == []
        yield SimpleNamespace(
            factory=factory, enterprise_id=UUID(job["enterpriseId"]),
            hr=hr, other_hr=other_hr, first=entry, second=other_entry,
        )
    finally:
        await close(hr, other_hr, owner, student, outsider, client)


async def _assert_scheduled(factory, entry, start, location=None):
    aid = UUID(entry["applicationId"])
    async with factory() as session:
        item = await session.get(Application, aid)
        rounds = (await session.scalars(
            select(HiringRound).where(HiringRound.application_id == aid)
        )).all()
        # An outer join catches both missing notifications and extra recipients.
        notices = (await session.execute(
            select(ApplicationEvent.event_type, Notification.recipient_id)
            .outerjoin(Notification, Notification.event_id == ApplicationEvent.id)
            .where(
                ApplicationEvent.application_id == aid,
                ApplicationEvent.event_type.like("scheduled:%"),
            )
        )).all()
        audits = (await session.scalars(
            select(AuditLog.details).where(
                AuditLog.resource_id == str(aid),
                AuditLog.action == "recruitment.scheduled",
            )
        )).all()
        if location is None:
            assert item.version == entry["version"]
            assert not rounds and not notices and not audits
            return
        version = entry["version"] + 1
        assert item.version == version
        (slot,) = rounds
        assert slot.round_number == 1 and slot.status == "pending"
        assert iso_utc(slot.starts_at) == start and slot.location == location
        assert notices == [(f"scheduled:{version}", UUID(entry["candidateId"]))]
        assert audits == [{"version": version, "round": 1, "previousStart": None}]


async def _check_room_bookings(c, run_pair):
    start = _slot(24)
    first = f"/api/v1/applications/{c.first['applicationId']}/rounds/1"
    second = f"/api/v1/applications/{c.second['applicationId']}/rounds/1"
    a = {"version": c.first["version"], "startsAt": start, "location": "  Room   A  "}
    b = {"version": c.second["version"], "startsAt": start, "location": "room a"}
    winner, conflict = await run_pair(
        lambda: c.hr.put(first, json=a), lambda: c.other_hr.put(second, json=b)
    )
    assert winner.status_code == 200, winner.text
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["message"] == "该场地在此时段已有面试"
    await _assert_scheduled(c.factory, c.first, start, "Room A")
    await _assert_scheduled(c.factory, c.second, start)

    retry = await c.other_hr.put(second, json=b)
    assert retry.status_code == 409, retry.text
    assert retry.json()["message"] == conflict.json()["message"]
    await _assert_scheduled(c.factory, c.second, start)
    changed = await c.other_hr.put(second, json={**b, "location": "Room B"})
    assert changed.status_code == 200, changed.text
    await _assert_scheduled(c.factory, c.second, start, "Room B")
    await _assert_scheduled(c.factory, c.first, start, "Room A")


async def test_room_conflicts_and_deactivated_membership(room_candidates):
    async def in_order(first, second):
        return await first(), await second()

    c = room_candidates
    await _check_room_bookings(c, in_order)
    async with c.factory() as session:
        await session.execute(
            update(EnterpriseMembership)
            .where(
                EnterpriseMembership.enterprise_id == c.enterprise_id,
                EnterpriseMembership.role == MembershipRole.HR,
            )
            .values(is_active=False)
        )
        await session.commit()
    a, b = c.first["applicationId"], c.second["applicationId"]
    slot = {"version": c.second["version"], "location": "Room B", "startsAt": _slot(24)}
    assert (await c.hr.get("/api/v1/recruitment")).status_code == 401
    assert (await c.hr.get(f"/api/v1/applications/{b}")).status_code == 401
    assert (await c.hr.put(f"/api/v1/applications/{b}/rounds/1", json=slot)).status_code == 401
    assert (await c.hr.post(f"/api/v1/applications/{a}/resume-download")).status_code == 401


async def _other_enterprise_scope(factory, scope, org, reviewer):
    """Reuse the applicant, but resolve the second company's own department."""
    eid, uid = UUID(org["id"]), UUID(reviewer)
    async with factory() as session:
        department_id = await session.scalar(select(EnterpriseMembership.department_id).where(
            EnterpriseMembership.enterprise_id == eid,
            EnterpriseMembership.user_id == uid,
            EnterpriseMembership.role == MembershipRole.REVIEWER,
            EnterpriseMembership.is_active,
        ))
    assert department_id and department_id != scope["department_id"]
    return dict(scope, enterprise_id=eid, company_name="另一组织", created_by=uid,
                reviewer_id=uid, department_id=department_id)


async def test_cross_company_slots_share_no_interview_details(jobs_db, tmp_path, monkeypatch):
    owner, student, outsider, job, rid, _, _, factory = await setup(jobs_db, tmp_path, monkeypatch)
    hr = await _hr_member(jobs_db[0], factory, job, "hr-original@example.com")
    org = await admin_organization(outsider, "另一组织")
    reviewer = await add_role(outsider, org, "reviewer")
    second_hr = await _hr_member(
        jobs_db[0], factory, {"enterpriseId": org["id"]}, "hr-second@example.com"
    )
    try:
        scope = await source_scope(factory, job["id"], str(rid))
        a = await _submit(student, rid, legacy_factory=factory)
        original = (await owner.post(f"/api/v1/applications/{a}/view")).json()["data"]
        await _handoff(owner, a, original["workflowVersion"], True)
        first = await _recruitment_entry(hr, a)
        booked = await _put_round(hr, a, 1, first["version"])
        other_scope = await _other_enterprise_scope(factory, scope, org, reviewer)
        row = await seed_owned_applications(factory, other_scope, count=1, statuses=["viewed"])
        b = row[0]["application_id"]
        await _handoff(outsider, b, (await _student_view(student, b))["workflowVersion"], True)
        assert await _recruitment_entry(second_hr, a) is None
        second = await _recruitment_entry(second_hr, b)
        path = f"/api/v1/applications/{b}/rounds/1"
        slot = {
            "version": second["version"],
            "startsAt": booked["rounds"][0]["startsAt"],
            "location": "B 会议室",
        }
        conflict = await second_hr.put(path, json=slot)
        assert conflict.status_code == 409
        assert "线上会议室" not in conflict.text and a not in conflict.text
        await _handoff(owner, a, booked["version"], False)
        assert (await second_hr.put(path, json=slot)).status_code == 200
    finally:
        await close(hr, owner, student, outsider, second_hr)
