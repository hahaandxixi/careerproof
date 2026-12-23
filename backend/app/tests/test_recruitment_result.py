"""V07 result confirmation on the HTTP application, backed by temporary SQLite only."""

from datetime import UTC, datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import UUID

import pytest
from sqlalchemy import select, update

from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership
from app.models.notification import Notification
from app.models.recruitment import ApplicationEvent
from app.services.recruitment import RecruitmentService
from app.services.recruitment_result import (
    FINAL_RESULT_EVENT,
    confirmed_result_kind,
    result_options,
    submitted_rounds_started,
)
from app.tests.test_applications_api import close, setup
from app.tests.test_notifications import listing
from app.tests.test_recruitment_v3 import (
    _archive,
    _handoff,
    _has_scores,
    _hr_member,
    _put_round,
    _put_scores,
    _recruitment_entry,
    _slot,
    _student_view,
    _submit,
    _withdraw,
)
from app.tests.test_z57_pagination import seed_owned_applications, source_scope


@pytest.fixture
async def hiring(jobs_db, tmp_path, monkeypatch):
    owner, student, other, job, rid, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False,
    )
    hr = await _hr_member(jobs_db[0], factory, job, "result-hr@example.com")
    try:
        aid = await _submit(student, rid, legacy_factory=factory)
        path = f"/api/v1/applications/{aid}"
        view = (await owner.post(f"{path}/view")).json()["data"]
        yield SimpleNamespace(
            owner=owner,
            student=student,
            hr=hr,
            other=other,
            aid=aid,
            path=path,
            version=view["workflowVersion"],
            factory=factory,
            job=job,
        )
    finally:
        await close(hr, owner, student, other)


async def _transfer(c):
    return (await _handoff(c.owner, c.aid, c.version, True))["workflowVersion"]


def _decision(version, kind="closed_without_interview"):
    return {"version": version, "kind": kind, "confirmed": True}


async def _records(c):
    async with c.factory() as session:
        events = (
            await session.scalars(
                select(ApplicationEvent).where(
                    ApplicationEvent.application_id == UUID(c.aid),
                    ApplicationEvent.event_type == FINAL_RESULT_EVENT,
                )
            )
        ).all()
        recipients = (
            await session.scalars(
                select(Notification.recipient_id).where(
                    Notification.event_id.in_([event.id for event in events])
                )
            )
        ).all()
        audits = (
            await session.scalars(
                select(AuditLog).where(
                    AuditLog.resource_id == c.aid,
                    AuditLog.action == "recruitment.final_result",
                )
            )
        ).all()
    return events, recipients, audits


async def test_uninterviewed_result_is_explicit_once_and_no_empty_export(hiring):
    c = hiring
    path = f"{c.path}/result"
    assert (await c.hr.post(path, json=_decision(c.version))).status_code == 404
    version = await _transfer(c)
    body = _decision(version)
    for actor in [c.owner, c.student]:
        assert (await actor.post(path, json=body)).status_code == 404
    assert (await c.other.post(path, json=body)).status_code == 403
    for invalid in [
        {"version": version, "kind": body["kind"]},
        {**body, "confirmed": False},
        {**body, "confirmed": 1},
        {**body, "confirmed": "true"},
        {**body, "kind": "hired"},
        {**body, "scores": [0] * 4},
        {**body, "version": True},
    ]:
        assert (await c.hr.post(path, json=invalid)).status_code == 422
    for rejected in [
        _decision(c.version),
        _decision(version, "passed"),
        _decision(version, "declined"),
    ]:
        assert (await c.hr.post(path, json=rejected)).status_code == 409
    assert await _records(c) == ([], [], [])

    response = await c.hr.post(path, json=body)
    assert response.status_code == 200, response.text
    entry = response.json()["data"]
    assert entry["version"] == version + 1 and entry["replyKind"] is None and not entry["rounds"]
    result = entry["finalResult"]
    assert set(result) == {"kind", "at"} and result["kind"] == body["kind"]
    assert datetime.fromisoformat(result["at"]).utcoffset().total_seconds() == 0
    assert await _recruitment_entry(c.hr, c.aid) == entry
    view = await _student_view(c.student, c.aid)
    assert view["finalResult"] == result and not _has_scores(view["appointments"])
    for retry in [body, _decision(entry["version"]), _decision(entry["version"], "passed")]:
        assert (await c.hr.post(path, json=retry)).status_code == 409
    notices = (await listing(c.student))["items"]
    (notice,) = [row for row in notices if row["type"] == FINAL_RESULT_EVENT]
    assert notice["title"] == "企业已确认招聘结果"
    assert "closed_without_interview" not in str(notice)
    target = f"/api/v1/notifications/{notice['id']}/target"
    assert (await c.student.get(target)).json()["data"][
        "href"
    ] == f"/applications#application-{c.aid}"
    assert (await c.other.get(target)).status_code == 403
    assert all(event["type"] != FINAL_RESULT_EVENT for event in view["events"])
    attempt = {"version": entry["version"], "startsAt": _slot(24), "location": "会议室"}
    assert (await c.hr.put(f"{c.path}/rounds/1", json=attempt)).status_code == 409
    assert (
        await c.owner.post(
            f"{c.path}/reply",
            json={
                "kind": "continue",
                "text": "不能在结果确认后继续回复",
            },
        )
    ).status_code == 409
    events, recipients, audits = await _records(c)
    assert len(events) == len(audits) == 1 and events[0].detail == body["kind"]
    assert recipients == [UUID(entry["candidateId"])]
    assert audits[0].details == {"version": entry["version"], "kind": body["kind"]}
    archived = await _archive(c.hr, c.aid, entry["version"])
    assert archived["archived"] and archived["finalResult"] == result
    assert (
        await c.hr.post(f"{c.path}/archive/export", json={"version": archived["version"]})
    ).status_code == 409
    await _withdraw(c.student, c.aid)
    assert (await c.hr.post(path, json=body)).status_code == 404
    assert await _recruitment_entry(c.hr, c.aid) is None


async def test_read_progress_does_not_hide_unread_hiring_result(hiring):
    c = hiring
    await _transfer(c)
    response = await c.hr.post(
        f"{c.path}/reply", json={"kind": "continue", "text": "将继续核对材料"},
    )
    assert response.status_code == 200
    assert (await c.student.post("/api/v1/notifications/read-all")).is_success
    entry = await _recruitment_entry(c.hr, c.aid)
    assert (await c.hr.post(f"{c.path}/result", json=_decision(entry["version"]))).is_success
    route = "/api/v1/applications/mine?view=priority"
    assert (await c.student.get(route)).json()["data"]["total"] == 1
    assert (await c.student.post("/api/v1/notifications/read-all")).is_success
    assert (await c.student.get(route)).json()["data"]["total"] == 0


async def test_result_and_waiting_views_remain_application_scoped(jobs_db, tmp_path, monkeypatch):
    owner, student, other, job, rid, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False,
    )
    hr = await _hr_member(jobs_db[0], factory, job, "result-two-jobs@example.com")
    try:
        scope = await source_scope(factory, job["id"], str(rid))
        rows = await seed_owned_applications(factory, scope, count=2, statuses=["viewed", "viewed"])
        first, second = [row["application_id"] for row in rows]
        for aid in (first, second):
            current = await _student_view(student, aid)
            await _handoff(owner, aid, current["workflowVersion"], True)
        a = await _recruitment_entry(hr, first)
        b = await _recruitment_entry(hr, second)
        assert a["candidateId"] == b["candidateId"] and a["jobId"] != b["jobId"]
        decision = await hr.post(
            f"/api/v1/applications/{first}/result", json=_decision(a["version"])
        )
        assert decision.status_code == 200
        assert await _recruitment_entry(hr, second) == b
        for view, expected in [("action", first), ("waiting", second)]:
            page = await student.get("/api/v1/applications/mine", params={"view": view})
            (record,) = page.json()["data"]["items"]
            assert record["id"] == str(expected)
            assert bool(record["finalResult"]) == (view == "action")
        async def priority():
            page = await student.get("/api/v1/applications/mine?view=priority&page_size=1")
            return page.json()["data"]

        assert [row["id"] for row in (await priority())["items"]] == [str(first)]
        (notice,) = [item for item in (await listing(student))["items"]
                     if item["type"] == FINAL_RESULT_EVENT]
        assert (await student.post(f"/api/v1/notifications/{notice['id']}/read")).is_success
        assert (await priority())["total"] == 0
        # The workbench only changes visibility, never the result or application history.
        action = await student.get("/api/v1/applications/mine?view=action")
        assert action.json()["data"]["items"][0]["id"] == str(first)
        assert (await _student_view(student, first))["finalResult"]
        scheduled = await _put_round(hr, second, 1, b["version"])
        assert scheduled["finalResult"] is None
    finally:
        await close(hr, owner, student, other)


@pytest.mark.parametrize("kind", ["passed", "declined"])
async def test_complete_rounds_only_and_earlier_replies_are_independent(hiring, kind, monkeypatch):
    c = hiring
    await _transfer(c)
    path = f"{c.path}/result"
    reply = await c.owner.post(f"{c.path}/reply", json={"kind": "interview", "text": "请留意通知"})
    assert reply.status_code == 409  # An ordinary reply cannot issue an interview invite.
    reply = await c.owner.post(f"{c.path}/reply", json={"kind": "continue", "text": "请留意通知"})
    assert reply.status_code == 200
    entry = await _recruitment_entry(c.hr, c.aid)
    assert entry["finalResult"] is None
    pending = await _put_round(c.hr, c.aid, 1, entry["version"])
    draft = await _put_scores(c.hr, c.aid, 1, pending["version"], [None] * 4, False)
    for decision in [kind, "closed_without_interview"]:
        assert (
            await c.hr.post(path, json=_decision(draft["version"], decision))
        ).status_code == 409
    submitted = await _put_scores(c.hr, c.aid, 1, draft["version"], [0, 76, 99, 100], True)
    assert (await c.hr.post(path, json=_decision(submitted["version"]))).status_code == 409
    second = await _put_round(c.hr, c.aid, 2, submitted["version"], 48)
    assert (await c.hr.post(path, json=_decision(second["version"], kind))).status_code == 409
    revoked = await _handoff(c.owner, c.aid, second["version"], False)
    assert (
        await c.hr.post(path, json=_decision(revoked["workflowVersion"], kind))
    ).status_code == 404
    current = await _handoff(c.owner, c.aid, revoked["workflowVersion"], True)
    before_start = await c.hr.post(path, json=_decision(current["workflowVersion"], kind))
    assert before_start.status_code == 409 and "开始时间" in before_start.text
    assert await _records(c) == ([], [], [])
    assert (await _recruitment_entry(c.hr, c.aid))["awaitingInterviewStart"] is True
    start = datetime.fromisoformat(submitted["rounds"][0]["startsAt"])
    monkeypatch.setattr("app.services.recruitment._now", lambda: start + timedelta(seconds=1))
    response = await c.hr.post(path, json=_decision(current["workflowVersion"], kind))
    assert response.status_code == 200, response.text
    saved = response.json()["data"]
    assert saved["finalResult"]["kind"] == kind
    assert saved["replyKind"] == "continue" and saved["replyText"] == "请留意通知"
    assert saved["rounds"][1]["status"] == "cancelled"
    view = await _student_view(c.student, c.aid)
    assert view["finalResult"] == saved["finalResult"] and not _has_scores(view["appointments"])
    assert view["replyKind"] == "continue"
    again = {"version": saved["version"], "startsAt": _slot(72), "location": "会议室"}
    assert (await c.hr.put(f"{c.path}/rounds/2", json=again)).status_code == 409
    assert (
        await c.hr.put(
            f"{c.path}/rounds/2/scores",
            json={
                "version": saved["version"],
                "scores": [12] * 4,
                "submit": True,
            },
        )
    ).status_code == 409
    archived = await _archive(c.hr, c.aid, saved["version"])
    assert archived["finalResult"] == saved["finalResult"]
    export = await c.hr.post(f"{c.path}/archive/export", json={"version": archived["version"]})
    assert export.status_code == 200 and len(export.content.decode("utf-8-sig").splitlines()) == 2
    assert "请留意通知" not in export.text and kind not in export.text


async def test_cancelled_only_and_membership_revocation(hiring):
    c = hiring
    version = await _transfer(c)
    scheduled = await _put_round(c.hr, c.aid, 1, version)
    revoked = await _handoff(c.owner, c.aid, scheduled["version"], False)
    current = await _handoff(c.owner, c.aid, revoked["workflowVersion"], True)
    version = current["workflowVersion"]
    path = f"{c.path}/result"
    assert (await c.hr.post(path, json=_decision(version, "passed"))).status_code == 409
    assert (await c.hr.post(path, json=_decision(version))).status_code == 200
    entry = await _recruitment_entry(c.hr, c.aid)
    assert entry["rounds"][0]["status"] == "cancelled" and entry["rounds"][0]["scores"] is None
    async with c.factory() as session:
        await session.execute(
            update(EnterpriseMembership)
            .where(
                EnterpriseMembership.enterprise_id == UUID(c.job["enterpriseId"]),
                EnterpriseMembership.role == MembershipRole.HR,
            )
            .values(is_active=False)
        )
        await session.commit()
    assert (await c.hr.post(path, json=_decision(entry["version"]))).status_code == 401
    assert (
        await c.hr.post(f"{c.path}/archive", json={"version": entry["version"]})
    ).status_code == 401


async def test_result_event_notice_and_version_rollback_together(hiring, monkeypatch):
    c = hiring
    version = await _transfer(c)

    async def fail(*_args):
        raise AppError("事务中断", code=4098, status_code=409)

    with monkeypatch.context() as ctx:
        ctx.setattr(RecruitmentService, "_finish", fail)
        response = await c.hr.post(f"{c.path}/result", json=_decision(version))
        assert response.status_code == 409 and "事务中断" in response.text
    assert await _records(c) == ([], [], [])
    entry = await _recruitment_entry(c.hr, c.aid)
    assert entry["version"] == version and entry["finalResult"] is None
    assert (await c.hr.post(f"{c.path}/result", json=_decision(version))).status_code == 200


@pytest.mark.parametrize(
    "scores",
    [
        None,
        [1, 2, 3],
        [0, None, 2, 3],
        [True] * 4,
        [False] * 4,
        [101] * 4,
        [-1] * 4,
        [4.0] * 4,
        ["4"] * 4,
        [1] * 5,
        (1, 2, 3, 4),
    ],
)
def test_invalid_formal_scores_cannot_satisfy_any_result(scores):
    assert not result_options([SimpleNamespace(status="submitted", scores=scores)])


def test_result_start_guard_preserves_utc_boundary_and_ignores_cancelled_rounds():
    now = datetime(2026, 12, 15, 6, tzinfo=UTC)
    future = now + timedelta(microseconds=1)
    cancelled = SimpleNamespace(status="cancelled", starts_at=future)

    def row(start):
        return SimpleNamespace(status="submitted", starts_at=start)

    assert submitted_rounds_started([cancelled, row(now.replace(tzinfo=None))], now)
    assert submitted_rounds_started([row(now.astimezone(timezone(timedelta(hours=8))))], now)
    assert not submitted_rounds_started([row(now), row(future)], now)
    assert not submitted_rounds_started([row(future.replace(tzinfo=None))], now)
    assert not submitted_rounds_started([row(None)], now)


def test_result_matrix_rejects_missing_or_unresolved_rounds_and_non_boolean_consent():
    submitted = SimpleNamespace(status="submitted", scores=[0] * 4)
    cancelled = SimpleNamespace(status="cancelled", scores=None)
    for rounds in ([], [cancelled], [cancelled, cancelled]):
        assert result_options(rounds) == ("closed_without_interview",)
    for rounds in ([submitted], [submitted, cancelled]):
        for kind in ("passed", "declined"):
            assert confirmed_result_kind(rounds, kind, True) == kind
    for rounds in (None, "rounds", {}, [None], [SimpleNamespace(status="submitted")]):
        assert not result_options(rounds)
    for status in ["unknown", "draft", "pending", "cancelled", True]:
        assert not result_options([submitted, SimpleNamespace(status=status, scores=[101] * 4)])
    for consent in (False, None, 1, "yes", "true", []):
        with pytest.raises(ValueError):
            confirmed_result_kind([submitted], "passed", consent)
    for kind in ("hired", "", None, []):
        with pytest.raises(ValueError):
            confirmed_result_kind([submitted], kind, True)
