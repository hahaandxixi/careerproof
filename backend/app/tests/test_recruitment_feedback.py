"""Private recommendations, contested claims and the single public result."""

import os
from contextlib import asynccontextmanager
from types import SimpleNamespace
from uuid import UUID

import pytest
from sqlalchemy import func, select

from app.models.identity import EnterpriseDepartment
from app.models.notification import Notification
from app.models.recruitment import Application, ApplicationEvent
from app.tests.test_applications_api import close, setup
from app.tests.test_interview_requests import API, _create, _open, _user_id
from app.tests.test_real_matching import matching_db  # noqa: F401
from app.tests.test_recruitment_postgres import _race
from app.tests.test_recruitment_v3 import _hr_member
from app.tests.test_team_consent import _claim, _recruitment_items, _team_submit, _use_scope


@asynccontextmanager
async def reviewed(db, tmp_path, monkeypatch, *, two=True):
    tech, student, outsider, job, report, _, _, factory = await setup(
        db,
        tmp_path,
        monkeypatch,
        claimed=False,
        with_hr=False,
    )
    users = [tech, student, outsider]
    try:
        _use_scope(tech, job, "reviewer")
        for n in range(2 if two else 1):
            user = await _hr_member(db[0], factory, job, f"feedback{n}@example.com")
            _use_scope(user, job, "hr")
            users.append(user)
        aid = (await _team_submit(student, report))["id"]
        await _claim(tech, aid)
        # This suite covers feedback claims for pre-screening team receipts.
        async with factory() as session:
            receipt = await session.get(Application, UUID(aid))
            receipt.report_snapshot = {
                k: v for k, v in receipt.report_snapshot.items() if k != "screening"
            }
            await session.commit()
        path = f"{API}/applications/{aid}"
        opened = await _open(tech, aid)
        yield SimpleNamespace(
            aid=aid,
            job=job,
            path=path,
            factory=factory,
            tech=tech,
            student=student,
            outsider=outsider,
            hr=users[3],
            other=users[-1],
            version=opened["workflowVersion"],
            recommend=path + "/review-decision",
            claim=path + "/claim-feedback",
            result=path + "/result",
        )
    finally:
        await close(*users)


def decision(version, kind="closed_without_interview"):
    return {"version": version, "kind": kind, "confirmed": True}


async def handoff(c):
    done = await c.tech.post(c.recommend, json=decision(c.version))
    assert done.status_code == 200, done.text
    item = done.json()["data"]
    assert item["reviewDecision"] == "closed_without_interview" and not item["canRecommend"]
    assert item["workflowVersion"] == c.version + 1 and not item["finalResult"]
    return item["workflowVersion"]


async def test_review_completion_preserves_own_history_until_hr_archives(
    jobs_db, tmp_path, monkeypatch
):
    async with reviewed(jobs_db, tmp_path, monkeypatch, two=False) as c:
        queue = f"{API}/workspace/reviews"
        rail = f"{queue}?jobId={c.job['id']}"
        [active] = (await c.tech.get(queue)).json()["data"]
        assert active["state"] == "mine" and not active.get("completed")
        version = await handoff(c)
        [finished] = (await c.tech.get(queue)).json()["data"]
        assert finished == {**active, "completed": True, "version": version}
        assert (await c.tech.get(rail)).json()["data"] == [finished]
        assert (await c.tech.get(c.path)).status_code == 200
        assert (await c.hr.get(queue)).status_code == 403
        result = await c.hr.post(c.result, json=decision(version))
        assert result.status_code == 200, result.text
        [sent] = (await c.tech.get(queue)).json()["data"]
        assert sent["completed"] and sent["version"] == result.json()["data"]["version"]
        archived = await c.hr.post(c.path + "/archive", json={"version": sent["version"]})
        assert archived.status_code == 200, archived.text
        assert (await c.tech.get(queue)).json()["data"] == []
        assert (await c.tech.get(rail)).json()["data"] == []


@pytest.mark.parametrize("state", ["pending", "unassigned", "sent"])
async def test_new_department_only_inherits_published_results(
    jobs_db, tmp_path, monkeypatch, state
):
    async with reviewed(jobs_db, tmp_path, monkeypatch, two=False) as c:
        version = await handoff(c)
        if state == "sent":
            assert (await c.hr.post(c.result, json=decision(version))).status_code == 200
        async with c.factory() as session:
            if state == "unassigned":
                item = await session.get(Application, UUID(c.aid))
                item.assigned_reviewer_id = None
                item.version += 1
            department = EnterpriseDepartment(
                enterprise_id=UUID(c.job["enterpriseId"]), name="数据平台部"
            )
            session.add(department)
            await session.flush()
            dep = str(department.id)
            await session.commit()
        jobs = (await c.hr.get(f"{API}/workspace/jobs")).json()["data"]
        job = next(j for j in jobs if j["jobId"] == c.job["id"])
        moved = await c.hr.put(
            f"{API}/workspace/jobs/{job['jobId']}",
            json={"departmentId": dep, "hrId": job["hrId"], "version": job["version"]},
        )
        assert moved.status_code == 200, moved.text
        async with c.factory() as session:
            item = await session.get(Application, UUID(c.aid))
            assert item.assigned_reviewer_id is None
            assert item.version > version
            assert item.review_decision == ("closed_without_interview" if state == "sent" else None)
            current = item.version
        assert (await c.hr.post(c.result, json=decision(current))).status_code == 409
        public = (await c.student.get(c.path)).json()["data"]
        assert bool(public["finalResult"]) == (state == "sent")


async def test_direct_recommendation_private_until_claim_then_one_message(
    jobs_db,
    tmp_path,
    monkeypatch,
):
    async with reviewed(jobs_db, tmp_path, monkeypatch) as c:
        assert (await c.hr.post(c.claim, json={"version": c.version})).status_code == 404
        for actor in [c.hr, c.student, c.outsider]:
            assert (await actor.post(c.recommend, json=decision(c.version))).status_code in (
                403,
                404,
            )
        assert (
            await c.tech.post(c.recommend, json=decision(c.version, "passed"))
        ).status_code == 409
        assert (
            await c.tech.post(
                c.path + "/reply",
                json={
                    "kind": "declined",
                    "text": "不能代发",
                },
            )
        ).status_code == 409
        version = await handoff(c)
        assert (await _create(c.tech, c.aid, version)).status_code == 409
        assert (await c.tech.post(c.recommend, json=decision(version))).status_code == 409
        for hr in [c.hr, c.other]:
            row = (await _recruitment_items(hr))[0]
            assert row["stage"] == "feedback" and row["awaitingHrClaim"]
            assert "reviewDecision" not in row and row["candidateId"] == ""
        pending = (await c.student.get(c.path)).json()["data"]
        assert "reviewDecision" not in pending and not pending["finalResult"]
        assert all("team_decision" not in e["type"] for e in pending["events"])
        won = await c.hr.post(c.claim, json={"version": version})
        assert won.status_code == 200, won.text
        item = won.json()["data"]
        assert item["reviewDecision"] == "closed_without_interview"
        assert item["version"] == version + 1 and item["stage"] == "feedback"
        assert (await c.other.post(c.claim, json={"version": version})).status_code == 409
        version = item["version"]
        assert (await c.other.post(c.result, json=decision(version))).status_code == 404
        assert (await c.other.get(c.path)).status_code == 404
        assert (
            await c.hr.post(
                c.result,
                json={
                    **decision(version),
                    "message": "a" * 501,
                },
            )
        ).status_code == 422
        assert (
            await c.hr.post(
                c.result,
                json={
                    **decision(version),
                    "message": "联系 private@example.com",
                },
            )
        ).status_code == 409
        text = "本次申请暂不推进。谢谢你认真准备项目材料。"
        payload = {**decision(version), "message": "  " + text + "  "}
        sent = await c.hr.post(c.result, json=payload)
        assert sent.status_code == 200, sent.text
        assert (await c.hr.post(c.result, json=payload)).status_code == 409
        archive = await c.hr.post(c.path + "/archive", json={"version": version + 1})
        assert archive.status_code == 200, archive.text
        public = (await c.student.get(c.path)).json()["data"]
        assert public["finalResult"]["kind"] == "closed_without_interview"
        assert public["finalResult"]["message"] == text and not public["replyText"]
        peer = (await _recruitment_items(c.other))[0]
        assert "finalResult" not in peer and "reviewDecision" not in peer
        student_id = await _user_id(c.student)
        async with c.factory() as session:
            count = await session.scalar(
                select(func.count(Notification.id))
                .join(ApplicationEvent)
                .where(
                    Notification.recipient_id == student_id,
                    ApplicationEvent.application_id == UUID(c.aid),
                    ApplicationEvent.event_type.in_(
                        ["final_result", f"team_decision:{c.version + 1}"]
                    ),
                )
            )
            assert count == 1


async def test_sole_hr_keeps_prior_message_and_cannot_send_after_withdrawal(
    jobs_db,
    tmp_path,
    monkeypatch,
):
    async with reviewed(jobs_db, tmp_path, monkeypatch, two=False) as c:
        await handoff(c)
        detail = (await _recruitment_items(c.hr))[0]
        assert detail["reviewDecision"] == "closed_without_interview"
        earlier = await c.hr.post(c.path + "/reply", json={"kind": "continue", "text": "已收到。"})
        assert earlier.status_code == 200, earlier.text
        version = earlier.json()["data"]["workflowVersion"]
        sent = await c.hr.post(c.result, json={**decision(version), "message": "感谢参与。"})
        assert sent.status_code == 200, sent.text
        public = (await c.student.get(c.path)).json()["data"]
        assert (
            public["replyText"] == "已收到。" and public["finalResult"]["message"] == "感谢参与。"
        )
        assert (await c.student.post(c.path + "/withdraw")).status_code == 200
        assert (await c.hr.get(c.path)).status_code == 404
        assert (await c.hr.post(c.result, json=decision(version + 2))).status_code == 404


@pytest.mark.skipif(
    not os.environ.get("CAREERPROOF_TEST_DATABASE_URL", "").startswith("postgresql+asyncpg://"),
    reason="Requires an explicitly selected synthetic PostgreSQL database",
)
async def test_parallel_feedback_claim_and_duplicate_publication(
    matching_db,  # noqa: F811
    tmp_path,
    monkeypatch,
):
    async with reviewed(matching_db, tmp_path, monkeypatch) as c:
        version = await handoff(c)
        with monkeypatch.context() as scoped:
            won, lost = await _race(
                scoped,
                c.factory,
                lambda: c.hr.post(c.claim, json={"version": version}),
                lambda: c.other.post(c.claim, json={"version": version}),
                table="enterprises",
            )
        assert won.status_code == 200, won.text
        assert lost.status_code == 409 and "认领" in lost.text
        assert (await c.other.get(c.path)).status_code == 404
        payload = {**decision(version + 1), "message": "仅发送一次。"}
        first, stale = await _race(
            monkeypatch,
            c.factory,
            lambda: c.hr.post(c.result, json=payload),
            lambda: c.hr.post(c.result, json={**payload, "message": "错误覆盖。"}),
            table="enterprises",
        )
        assert first.status_code == 200 and stale.status_code == 409
        async with c.factory() as session:
            item = await session.get(Application, UUID(c.aid))
            assert item.result_message == "仅发送一次。" and item.version == version + 2
