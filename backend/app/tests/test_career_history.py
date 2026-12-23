"""GET-only career history, using the real validators and a temporary SQLite database."""
from contextlib import asynccontextmanager
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.core.database import get_session
from app.models.analysis import AnalysisTask
from app.models.enums import TaskStatus
from app.tests.test_portfolio_api import register

BASE = datetime(2026, 12, 15, 6, tzinfo=UTC)
URL = "/api/v1/career-plans/"


def record(owner: UUID, minutes: int, valid: bool = False) -> AnalysisTask:
    task_id, job = uuid4(), str(uuid4())
    result = {
        "summary": "站内匹配", "planId": str(task_id),
        "aiStatus": "model_output_schema_invalid", "aiFallbackUsed": True,
        "materials": [{
            "kind": "resume", "id": str(uuid4()), "title": f"材料{minutes}",
            "versionNumber": 2, "contentHash": "test-hash",
        }],
        "recommendations": [{
            "jobId": job, "jobTitle": f"岗位{minutes}", "companyName": "合成机构",
            "category": "data_analysis", "city": "深圳", "employmentType": "internship",
            "priority": "explore", "assessedCount": 0, "requirementCount": 0,
            "supportedCount": 0, "claimedCount": 0,
        }],
    }
    if valid:
        result.update(aiStatus="validated", aiFallbackUsed=False, aiModel="fixture", aiPlan={
            "comparison": "请核对本轮岗位要求。", "focusJobId": job,
            "advice": [{
                "jobId": job, "reason": "岗位方向可供比较。", "keyGap": "查询脚本待补充。",
                "nextTask": "补充查询脚本。", "citationIds": [],
                "taskPlan": {"deliverable": "查询脚本", "steps": ["保存查询代码"],
                             "acceptanceChecks": ["脚本可定位"]},
            }],
        })
    return AnalysisTask(
        id=task_id, created_by=owner, task_type="career_plan", status=TaskStatus.COMPLETED,
        created_at=BASE + timedelta(minutes=minutes), input_snapshot={"result": result},
    )


def wrapper(source: AnalysisTask, minutes: int) -> AnalysisTask:
    row = record(source.created_by, minutes)
    row.input_snapshot = {
        "mode": "async", "resultId": str(row.id),
        "careerPlan": {"sourcePlanId": str(source.id)},
        "result": {**deepcopy(source.input_snapshot["result"]), "planId": str(row.id)},
    }
    return row


async def test_skips_invalid_duplicate_and_other_accounts(app_database, student):
    owner = UUID((await student.get("/api/v1/users/me")).json()["data"]["id"])
    sessions = asynccontextmanager(app_database.dependency_overrides[get_session])
    transport = ASGITransport(app=app_database)
    async with AsyncClient(transport=transport, base_url="http://test") as peer:
        colleague = UUID((await register(peer, "other@example.com"))["id"])
        chosen = record(owner, 4, True)
        invalid = record(owner, 6, True)
        invalid.input_snapshot["result"]["aiPlan"]["advice"][0]["citationIds"] = ["foreign"]
        broken = record(owner, 7, True)
        broken.input_snapshot["result"]["materials"] = [{"kind": "project"}]
        current = record(owner, 50)
        queued = wrapper(current, 2)
        rows = [
            record(owner, 1, True), chosen, wrapper(chosen, 5), invalid, broken,
            *[record(owner, i) for i in range(8, 48)], record(colleague, 49, True),
            current, queued,
        ]
        baseline = {task.id: deepcopy(task.input_snapshot) for task in rows}
        async with sessions() as session:
            session.add_all(rows)
            await session.commit()
        for handle in ["latest", str(current.id), str(queued.id)]:
            response = await student.get(URL + handle)
            assert response.status_code == 200, response.text
            data = response.json()["data"]
            assert data["aiPlan"] is None and data["aiFallbackUsed"]
            assert data["materials"][0]["title"] == "材料50"
            assert "previousLearningPlan" not in data
            query = "" if handle == "latest" else "?before=" + handle
            ref = await student.get(URL + "last-valid" + query)
            assert ref.json()["data"] == str(chosen.id)
        inaccessible = await peer.get(URL + "last-valid?before=" + str(current.id))
        assert inaccessible.json()["data"] is None
        assert (await peer.get(URL + str(current.id))).status_code == 404
        saved = (await student.get(URL + str(chosen.id))).json()["data"]
        assert saved.get("previousLearningPlan") is None
        async with sessions() as session:
            stored = await session.execute(select(AnalysisTask.id, AnalysisTask.input_snapshot))
            assert dict(stored.all()) == baseline


async def test_strict_cutoff_and_partial_success(app_database, student):
    owner = UUID((await student.get("/api/v1/users/me")).json()["data"]["id"])
    failed = record(owner, 1)
    pending = record(owner, 0, True)
    pending.status = TaskStatus.RUNNING
    partial = record(owner, 3, True)
    result = partial.input_snapshot["result"]
    result["partialAdvice"] = result.pop("aiPlan")["advice"]
    result["aiStatus"] = "partially_validated"
    newer = record(owner, 2, True)
    sessions = asynccontextmanager(app_database.dependency_overrides[get_session])
    async with sessions() as session:
        session.add_all([pending, failed, record(owner, 1, True), newer, partial])
        await session.commit()
    data = (await student.get(URL + str(failed.id))).json()["data"]
    assert not data.get("previousLearningPlan")
    latest = (await student.get(URL + "latest")).json()["data"]
    assert latest["partialAdvice"] and not latest.get("previousLearningPlan")
    assert (await student.get(URL + "last-valid")).json()["data"] == str(partial.id)
    assert (await student.get(URL + "last-valid?before=" + str(failed.id))).json()["data"] is None
    previous = await student.get(URL + "last-valid?before=" + str(partial.id))
    assert previous.json()["data"] == str(newer.id)


async def test_empty_history_never_offers_a_failed_attempt(app_database, student):
    assert (await student.get(URL + "last-valid")).json()["data"] is None
    owner = UUID((await student.get("/api/v1/users/me")).json()["data"]["id"])
    sessions = asynccontextmanager(app_database.dependency_overrides[get_session])
    async with sessions() as session:
        session.add(record(owner, 1))
        await session.commit()
    assert (await student.get(URL + "last-valid")).json()["data"] is None
