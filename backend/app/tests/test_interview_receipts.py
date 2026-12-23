"""Student replies and single-round closure, using synthetic team-consent records."""

from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace

import pytest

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
        draft = await _act_ok(c.tech, c.rid, version, "score", scores=[60], submit=False)
        version = draft["version"]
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
            (c.student, ("cancel", "no_show")), (c.outsider, ("confirm", "reschedule", "decline")),
            (colleague, ("confirm", "decline", "cancel", "no_show", "reschedule")),
        ):
            for action in actions:
                assert (await _act(client, c.rid, c.version, action)).status_code in (403, 404)
        assert not await _requests(colleague)
        assert (await c.student.post(f"{API}/applications/{c.aid}/withdraw")).status_code == 200
        for client, action in (
            (c.student, "confirm"), (c.student, "decline"), (c.student, "reschedule"),
            (c.hr, "cancel"), (c.tech, "no_show"),
        ):
            assert (await _act(client, c.rid, c.version, action)).status_code == 404
    finally:
        await close(colleague)


async def test_late_receipt_and_no_show_cannot_erase_submitted_score_or_previous_round(meeting):
    c = meeting
    await _set_slot_start(c.factory, c.aid, datetime.now(UTC) - timedelta(hours=1))
    for action in ("confirm", "decline", "reschedule"):
        assert (await _act(c.student, c.rid, c.version, action)).status_code == 409
    assert (await public_receipt(c))["status"] == "invited"
    technical = await _act_ok(c.tech, c.rid, c.version, "score", scores=[83], submit=True)
    for actor in (c.hr, c.tech):
        for action in ("no_show", "cancel", "reschedule"):
            assert (await _act(actor, c.rid, technical["version"], action)).status_code == 409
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
    final = await c.hr.post(c.result, json={**data, "kind": "passed"})
    assert final.status_code == 200, final.text
