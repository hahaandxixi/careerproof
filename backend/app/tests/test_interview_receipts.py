"""Student replies and single-round closure, using synthetic team-consent records."""

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from uuid import UUID

import pytest
from sqlalchemy import select

from app.models.recruitment import HiringRound
from app.tests.test_applications_api import close, setup
from app.tests.test_interview_requests import (
    API,
    ENTERPRISE_ONLY,
    INTERNAL,
    _act,
    _act_ok,
    _create_ok,
    _focus,
    _open,
    _requests,
    _set_slot_start,
    _slot,
    _user_id,
)
from app.tests.test_recruitment_feedback import reviewed
from app.tests.test_recruitment_v3 import _hr_member
from app.tests.test_team_consent import _claim, _team_submit, _use_scope


@asynccontextmanager
async def live_invitation(jobs_db, tmp_path, monkeypatch):
    reviewer, student, outsider, job, rid, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch, claimed=False, with_hr=False
    )
    clients = [reviewer, student, outsider]
    try:
        _use_scope(reviewer, job, "reviewer")
        hr = await _hr_member(jobs_db[0], factory, job, "receipts@example.com")
        clients.append(hr)
        _use_scope(hr, job, "hr")
        requirement, _ = await _focus(student, rid)
        aid = (await _team_submit(student, rid))["id"]
        await _claim(reviewer, aid)
        opened = await _open(reviewer, aid)
        created = await _create_ok(
            reviewer, aid, opened["workflowVersion"], focusEvidenceIds=[requirement]
        )
        invited = await _act_ok(
            hr, created["id"], created["version"], "invite",
            startsAt=_slot(3).isoformat(), location="测试会议室", candidateMessage="请提前上线",
        )
        yield SimpleNamespace(
            hr=hr, student=student, tech=reviewer, outsider=outsider, job=job, aid=aid,
            rid=invited["id"], version=invited["version"], factory=factory,
            result=f"{API}/applications/{aid}/result", requirement=requirement,
        )
    finally:
        await close(*clients)


@pytest.fixture
async def meeting(jobs_db, tmp_path, monkeypatch):
    async with live_invitation(jobs_db, tmp_path, monkeypatch) as case:
        yield case


async def notices(client):
    response = await client.get(f"{API}/notifications")
    assert response.status_code == 200, response.text
    return response.json()["data"]["items"]


async def public_receipt(case):
    row, = await _requests(case.student)
    assert ENTERPRISE_ONLY.isdisjoint(row) and "ratings" not in row and INTERNAL not in str(row)
    assert not any(n["type"].startswith("team_") for n in await notices(case.student))
    return row


async def test_unclaimed_cancellation_reaches_the_private_feedback_queue(
    jobs_db, tmp_path, monkeypatch
):
    async with reviewed(jobs_db, tmp_path, monkeypatch) as case:
        meeting = await _create_ok(case.tech, case.aid, case.version)
        assert meeting["status"] == "queued"
        ended = await _act_ok(case.tech, meeting["id"], meeting["version"], "cancel")
        assert ended["status"] == "cancelled"
        assert not await _requests(case.student)
        assert not any(n["type"].startswith("scheduled:") for n in await notices(case.student))
        for hr in (case.hr, case.other):
            queued, = [n for n in await notices(hr) if n["type"].startswith("team_feedback:")]
            assert queued["title"] == "本轮已取消，请认领反馈" and INTERNAL not in str(queued)
            response = await hr.get(f"{API}/notifications/{queued['id']}/target")
            assert response.json()["data"]["href"].endswith(f"applicationId={case.aid}#feedback")
            assert (await hr.get(case.path)).status_code == 404
        claimed = await case.hr.post(case.claim, json={"version": ended["version"]})
        assert claimed.status_code == 200, claimed.text
        assert (await case.other.get(case.path)).status_code == 404
        closed = await case.hr.post(case.result, json={
            "version": claimed.json()["data"]["version"],
            "kind": "closed_without_interview", "confirmed": True,
        })
        assert closed.status_code == 200, closed.text


async def test_confirm_then_reschedule_requires_future_time_and_new_invitation(meeting):
    c = meeting
    confirmed = await _act_ok(c.student, c.rid, c.version, "confirm")
    assert confirmed["status"] == "confirmed" and confirmed["confirmedAt"]
    assert (await _requests(c.hr))[0]["confirmedAt"] == confirmed["confirmedAt"]
    version = confirmed["version"]
    for stale in (c.version, version):
        assert (await _act(c.student, c.rid, stale, "confirm")).status_code == 409

    suggestion = _slot(5).isoformat()
    for slots in (
        [], ["无效"], [_slot(-2).isoformat()], [suggestion] * 2, ["2099-01-01T09:00"],
        [confirmed["startsAt"]],
    ):
        response = await _act(c.student, c.rid, version, "reschedule", preferredSlots=slots)
        assert response.status_code == 422, response.text
    assert (await public_receipt(c))["version"] == version
    paused = await _act_ok(
        c.student, c.rid, version, "reschedule", preferredSlots=[suggestion],
        candidateMessage="不应替换 HR 的留言",
    )
    assert paused["status"] == "reschedule" and paused["suggestedAt"] == suggestion
    cleared = ("confirmedAt", "location", "startsAt", "candidateMessage")
    assert not any(paused[key] for key in cleared)
    assert await public_receipt(c) == paused
    pending = (await _requests(c.hr))[0]
    assert pending["preferredSlots"] == [suggestion] and pending["suggestedAt"] == suggestion
    for client in (c.hr, c.tech):
        titles = [n["title"] for n in await notices(client)]
        assert "候选人已确认面试" in titles and "候选人申请改期，请查看建议时间" in titles

    for action in ("confirm", "decline", "reschedule"):
        assert (await _act(c.student, c.rid, paused["version"], action)).status_code == 409
    assert (await _act(c.hr, c.rid, paused["version"], "no_show")).status_code == 409
    assert (await _act(c.tech, c.rid, paused["version"], "score", scores=[75])).status_code == 409
    sent = await _act_ok(
        c.hr, c.rid, paused["version"], "invite", startsAt=suggestion,
        location="新会议室", candidateMessage="改期后请准时参加",
    )
    assert "suggestedAt" not in sent and sent["status"] == "invited"
    assert (await _act(c.student, c.rid, version, "decline")).status_code == 409
    assert (await public_receipt(c))["candidateMessage"] == "改期后请准时参加"
    # Staff-only availability must never be projected as a candidate suggestion.
    await _act_ok(c.tech, c.rid, sent["version"], "reschedule", preferredSlots=[INTERNAL])
    paused_by_staff = await public_receipt(c)
    assert "suggestedAt" not in paused_by_staff
    cancelled = await _act_ok(c.hr, c.rid, paused_by_staff["version"], "cancel")
    assert cancelled["cancellationReason"] == "cancel"


@pytest.mark.parametrize(("who", "action"), [
    ("student", "decline"), ("hr", "cancel"), ("tech", "cancel"),
    ("hr", "no_show"), ("tech", "no_show"),
])
async def test_closing_just_this_round_keeps_consent_and_hr_can_finish(meeting, who, action):
    c = meeting
    actor = getattr(c, who)
    confirmed = await _act_ok(c.student, c.rid, c.version, "confirm")
    version = confirmed["version"]
    if action == "no_show":
        assert (await _act(actor, c.rid, version, action)).status_code == 409
        await _set_slot_start(c.factory, c.aid, datetime.now(UTC) - timedelta(minutes=1))
        for late in ("confirm", "decline", "reschedule"):
            assert (await _act(c.student, c.rid, version, late)).status_code == 409
        blocked = await _act(c.tech, c.rid, version, "score", scores=[60], submit=False)
        assert blocked.status_code == 409
    done = await _act_ok(actor, c.rid, version, action)
    assert done["status"] == "cancelled" and done["cancellationReason"] == action
    assert (await _act(actor, c.rid, done["version"], action)).status_code == 409
    row = await public_receipt(c)
    assert row["cancellationReason"] == action and not row["location"] and not row["startsAt"]
    assert not row["candidateMessage"] and not row["confirmedAt"]
    assert (await _requests(c.hr))[0]["cancellationReason"] == action
    notice_kind = {"cancel": "team_cancelled", "no_show": "team_no_show", "decline": "team_decline"}
    for recipient, target in ((c.hr, "#feedback"), (c.tech, "#technical-handoff")):
        if recipient is actor:
            continue
        matching = [
            n for n in await notices(recipient) if n["type"].startswith(notice_kind[action] + ":")
        ]
        assert len(matching) == 1
        if action == "decline":
            assert matching[0]["title"] == "候选人已放弃本轮面试"
        link = await recipient.get(f"{API}/notifications/{matching[0]['id']}/target")
        assert link.json()["data"]["href"].endswith(f"applicationId={c.aid}{target}")
    assert (await c.hr.get(f"{API}/applications/{c.aid}")).status_code == 200
    closed = await c.hr.post(c.result, json={
        "version": done["version"], "kind": "closed_without_interview", "confirmed": True,
    })
    assert closed.status_code == 200, closed.text
    assert closed.json()["data"]["finalResult"]["kind"] == "closed_without_interview"
    [ticket] = (await c.tech.get(f"{API}/workspace/reviews")).json()["data"]
    assert ticket["completed"] and ticket["applicationId"] == c.aid


async def test_unauthorized_actions_and_withdrawal_remain_blocked(meeting, jobs_db):
    c = meeting
    colleague = await _hr_member(jobs_db[0], c.factory, c.job, "receipts-other@example.com")
    try:
        _use_scope(colleague, c.job, "hr")
        for client, actions in (
            (c.tech, ("confirm", "decline")), (c.hr, ("confirm", "decline")),
            (c.student, ("cancel", "no_show", "finish_interview")),
            (c.outsider, ("confirm", "reschedule", "decline", "finish_interview")),
            (colleague, (
                "confirm", "decline", "cancel", "no_show", "reschedule", "finish_interview",
            )),
        ):
            for action in actions:
                assert (await _act(client, c.rid, c.version, action)).status_code in (403, 404)
        assert not await _requests(colleague)
        assert (await c.student.post(f"{API}/applications/{c.aid}/withdraw")).status_code == 200
        for client, action in (
            (c.student, "confirm"), (c.student, "decline"), (c.student, "reschedule"),
            (c.hr, "cancel"), (c.tech, "no_show"), (c.hr, "finish_interview"),
            (c.tech, "finish_interview"),
        ):
            assert (await _act(client, c.rid, c.version, action)).status_code == 404
    finally:
        await close(colleague)


@pytest.mark.parametrize("first", ["technical", "hr"])
async def test_finish_is_shared_and_locks_the_slot_before_independent_ratings(meeting, first):
    c = meeting
    await _set_slot_start(c.factory, c.aid, datetime.now(UTC) - timedelta(minutes=2))
    staff = {"technical": c.tech, "hr": c.hr}
    values = {"technical": {"scores": [83]}, "hr": {"levels": ["正常"] * 4}}
    other = "technical" if first == "hr" else "hr"
    for role, client in staff.items():
        for submit in (False, True):
            denied = await _act(client, c.rid, c.version, "score", **values[role], submit=submit)
            assert denied.status_code == 409, denied.text
    for extra in (values[first], {"ratingNote": "提前评语"}, {"submit": False}, {"role": other}):
        malformed = await _act(staff[first], c.rid, c.version, "finish_interview", **extra)
        assert malformed.status_code == 422, malformed.text

    finished = await _act_ok(staff[first], c.rid, c.version, "finish_interview")
    version = finished["version"]
    assert version == c.version + 1 and finished["status"] == "invited"
    assert finished["ratings"][first]["interviewFinished"] is True
    assert finished["ratings"][other]["interviewFinished"] is True
    assert (await _act(staff[first], c.rid, version, "finish_interview")).status_code == 409
    assert (await _act(staff[other], c.rid, c.version, "finish_interview")).status_code == 409
    for client in staff.values():
        for action in ("reschedule", "cancel", "no_show"):
            assert (await _act(client, c.rid, version, action)).status_code == 409
    hidden = (await _requests(staff[other]))[0]
    assert hidden["version"] == version and hidden["status"] == "invited"
    card = hidden["ratings"][first]
    assert card["interviewFinished"] is True and card["status"] == "pending"
    assert card["scores"] is None and card["note"] == "" and "levels" not in card
    assert (await _act(staff[other], c.rid, version, "finish_interview")).status_code == 409
    drafted = await _act_ok(
        staff[other], c.rid, version, "score", **values[other],
        ratingNote="另一方草稿", submit=False,
    )
    assert drafted["ratings"][other]["status"] == "draft"
    saved = await _act_ok(
        staff[first], c.rid, drafted["version"], "score", **values[first],
        ratingNote="本方草稿", submit=False,
    )
    assert saved["ratings"][other]["status"] == "pending" and "另一方草稿" not in str(saved)
    assert saved["ratings"][first]["status"] == "draft"
    assert saved["ratings"][first]["interviewFinished"] is True
    assert (await _requests(staff[other]))[0]["ratings"][first] == card
    assert "interviewFinished" not in str(await public_receipt(c))


@pytest.mark.parametrize("role", ["technical", "hr"])
async def test_score_reminders_are_private_deduplicated_and_expire(
    meeting, jobs_db, monkeypatch, role
):
    c = meeting
    author, recipient = (c.hr, c.tech) if role == "hr" else (c.tech, c.hr)
    mine, peer = {"levels": ["良好"] * 4}, {"scores": [84]}
    if role == "technical":
        mine, peer = peer, mine

    async def reminders(client):
        return [n for n in await notices(client) if n["type"].startswith("team_rate:")]

    async def unread(client):
        return (await client.get(f"{API}/notifications/unread-count")).json()["data"]["unreadCount"]

    await _set_slot_start(c.factory, c.aid, datetime.now(UTC) - timedelta(minutes=5))
    finished = await _act_ok(recipient, c.rid, c.version, "finish_interview")
    denied = await _act(author, c.rid, finished["version"], "remind_score")
    assert denied.status_code == 409
    signed = await _act_ok(
        author, c.rid, finished["version"], "score", **mine, ratingNote="仅内部可见", submit=True,
    )
    version = signed["version"]
    colleague = await _hr_member(jobs_db[0], c.factory, c.job, "other-rating@example.com")
    try:
        _use_scope(colleague, c.job, "hr")
        for actor in (c.student, c.outsider, colleague):
            assert (await _act(actor, c.rid, version, "remind_score")).status_code in (403, 404)
        assert (await _act(recipient, c.rid, version, "remind_score")).status_code == 409
        assert (await _act(author, c.rid, version, "remind_score", **mine)).status_code == 422
        assert not await reminders(recipient)
        count = await unread(recipient)
        before = datetime.now(UTC)
        sent = await _act_ok(author, c.rid, version, "remind_score")
        assert sent["version"] == version
        available = sent["ratings"][role]["reminderAvailableAt"]
        assert sent["reminderAvailableAt"] == available
        assert datetime.fromisoformat(available) >= before + timedelta(hours=24)
        assert (await _requests(author))[0]["reminderAvailableAt"] == available
        masked = (await _requests(recipient))[0]
        assert "reminder" not in str(masked) and "仅内部可见" not in str(masked)
        assert masked["ratings"][role]["status"] == "pending"
        assert await unread(recipient) == count + 1
        notice, = await reminders(recipient)
        assert notice["title"] == "请完成本轮面试评分" and notice["accessible"]
        url = f"{API}/notifications/{notice['id']}/target"
        root = f"/jobs/{c.job['id']}/applications" if role == "hr" else "/recruitment"
        section = "technical-score" if role == "hr" else "score"
        href = (await recipient.get(url)).json()["data"]["href"]
        assert href == f"{root}?applicationId={c.aid}&round=1#{section}"
        assert (await c.outsider.get(url)).status_code == 403
        assert (await c.outsider.get(f"{API}/notifications")).status_code == 403
        for actor in (author, c.student, colleague):
            assert (await actor.get(url)).status_code == 404
            assert not await reminders(actor)
        assert "reminder" not in str(await public_receipt(c))
        assert (await _act(author, c.rid, version, "remind_score")).status_code == 409
        # Reminders neither invalidate the open form nor expose the draft.
        draft = await _act_ok(recipient, c.rid, version, "score", **peer, submit=False)
        version = draft["version"]
        assert (await recipient.get(url)).status_code == 200
        assert (await _act(author, c.rid, version, "remind_score")).status_code == 409
        with monkeypatch.context() as patch:
            patch.setattr("app.services.scheduling._now", lambda: datetime.fromisoformat(available))
            await _act_ok(author, c.rid, version, "remind_score")
        again, = await reminders(recipient)
        assert again["id"] != notice["id"]
        assert (await recipient.get(url)).status_code == 404
        assert await unread(recipient) == count + 1
        done = await _act_ok(recipient, c.rid, version, "score", **peer, submit=True)
        assert done["status"] == "completed" and "reminder" not in str(done)
        assert done["ratings"][role]["note"] == "仅内部可见"
        assert not await reminders(recipient)
        assert await unread(recipient) == count
        assert (await recipient.get(f"{API}/notifications/{again['id']}/target")).status_code == 404
        assert (await _act(author, c.rid, done["version"], "remind_score")).status_code == 409
    finally:
        await close(colleague)


async def test_pre_upgrade_draft_needs_owner_finish_and_keeps_the_same_scores(meeting):
    c = meeting
    await _set_slot_start(c.factory, c.aid, datetime.now(UTC) - timedelta(minutes=1))
    before = (await _requests(c.tech))[0]["ratings"]["technical"]
    old = {
        "actorId": str(await _user_id(c.tech)), "status": "draft", "axes": before["axes"],
        "scores": [72], "note": "升级前的草稿",
    }
    async with c.factory() as session:
        slot = await session.scalar(select(HiringRound).where(
            HiringRound.application_id == UUID(c.aid), HiringRound.round_number == 1,
        ))
        slot.status = "draft"
        slot.assessments = {"technical": old}
        await session.commit()
    restored = (await _requests(c.tech))[0]["ratings"]["technical"]
    assert restored["interviewFinished"] is False
    assert restored["scores"] == old["scores"] and restored["note"] == old["note"]
    for submit in (False, True):
        denied = await _act(c.tech, c.rid, c.version, "score", scores=[99], submit=submit)
        assert denied.status_code == 409
    completed = await _act_ok(c.tech, c.rid, c.version, "finish_interview")
    assert completed["ratings"]["technical"] == {**restored, "interviewFinished": True}
    assert (await _requests(c.tech))[0]["ratings"] == completed["ratings"]
    assert (await _requests(c.hr))[0]["ratings"]["technical"]["note"] == ""
    signed = await _act_ok(
        c.tech, c.rid, completed["version"], "score", scores=old["scores"],
        ratingNote=old["note"], submit=True,
    )
    assert signed["ratings"]["technical"]["status"] == "submitted"
    assert signed["ratings"]["technical"]["scores"] == old["scores"]


async def test_late_receipt_and_no_show_cannot_erase_submitted_score_or_previous_round(meeting):
    c = meeting
    await _set_slot_start(c.factory, c.aid, datetime.now(UTC) - timedelta(hours=1))
    for action in ("confirm", "decline", "reschedule"):
        assert (await _act(c.student, c.rid, c.version, action)).status_code == 409
    assert (await public_receipt(c))["status"] == "invited"
    finished = await _act_ok(c.tech, c.rid, c.version, "finish_interview")
    technical = await _act_ok(c.tech, c.rid, finished["version"], "score", scores=[83], submit=True)
    for actor in (c.hr, c.tech):
        for action in ("no_show", "cancel", "reschedule"):
            assert (await _act(actor, c.rid, technical["version"], action)).status_code == 409
    assert (await _act(c.hr, c.rid, technical["version"], "finish_interview")).status_code == 409
    done = await _act_ok(
        c.hr, c.rid, technical["version"], "score", levels=["良好"] * 4, submit=True
    )
    completion = next(
        n for n in await notices(c.tech) if n["type"].startswith("team_completed:")
    )
    destination = await c.tech.get(f"{API}/notifications/{completion['id']}/target")
    assert destination.json()["data"]["href"].endswith("#technical-handoff")
    second = await _create_ok(
        c.tech, c.aid, done["version"], roundNumber=2, focusEvidenceIds=[c.requirement]
    )
    invited = await _act_ok(
        c.hr, second["id"], second["version"], "invite",
        startsAt=_slot(4).isoformat(), location="二面场地",
    )
    ended = await _act_ok(c.student, second["id"], invited["version"], "decline")
    history = {r["roundNumber"]: r for r in await _requests(c.hr)}
    assert history[1]["ratings"] == done["ratings"] and history[1]["status"] == "completed"
    assert history[2]["cancellationReason"] == "decline"
    data = {"version": ended["version"], "confirmed": True}
    invalid = await c.hr.post(c.result, json={**data, "kind": "closed_without_interview"})
    assert invalid.status_code == 409
    queue = f"{API}/workspace/reviews"
    [ticket] = (await c.tech.get(queue)).json()["data"]
    assert ticket["applicationId"] == c.aid and not ticket.get("completed")
    decision = await c.tech.post(f"{API}/applications/{c.aid}/review-decision", json={
        **data, "kind": "passed",
    })
    assert decision.status_code == 200, decision.text
    [ticket] = (await c.tech.get(queue)).json()["data"]
    assert ticket["completed"] and ticket["applicationId"] == c.aid
    data["version"] = decision.json()["data"]["workflowVersion"]
    blocked = await c.hr.post(c.result, json={**data, "kind": "passed"})
    assert blocked.status_code == 409 and "报告" in blocked.json()["message"]
    # Only the completed first round requires a report. Round two was declined.
    report = await c.hr.post(f"{API}/applications/{c.aid}/rounds/1/report", json={
        **data, "action": "confirm", "comment": "已核对第一轮双方评分。",
    })
    assert report.status_code == 200, report.text
    data["version"] = report.json()["data"]["version"]
    final = await c.hr.post(c.result, json={**data, "kind": "passed"})
    assert final.status_code == 200, final.text
