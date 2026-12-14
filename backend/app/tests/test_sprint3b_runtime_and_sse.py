"""Sprint 3B: SSE contract, submission ownership, async plans, budget sentinel.

Covers the runtime contracts added on top of Sprint 2A/3A:

* ``retry``/``id``/``eventSeq`` framing, ``Last-Event-ID`` replay and the
  ``: ping`` keepalive that keeps a 60s-idle proxy from cutting a stream;
* one submission facade for every task producer, which must not pre-empt a
  standalone ``python -m app.worker`` when ``ENABLE_DISPATCHER=false``;
* ``POST /career-plans/async`` idempotency, worker execution and ``resultId``;
* the ``NO_ADMISSION`` budget sentinel and its bypass counters;
* ``verdictCounts`` on the report list, aggregated in one query.
"""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, datetime, timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID, uuid4

import pytest
from fastapi import BackgroundTasks
from httpx import ASGITransport, AsyncClient, MockTransport, Response
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import worker
from app.agents.provider import DeepSeekProvider
from app.api.v1 import analysis as analysis_api
from app.api.v1 import health as health_api
from app.core.config import settings
from app.core.database import Base, get_session
from app.main import create_app
from app.models.analysis import AiUsageLog, AnalysisTask, MatchItem, MatchReport
from app.models.enums import TaskStatus
from app.schemas.analysis import JobRecommendationResult, MatchCreate, TaskAccepted
from app.services import career_planning, task_events
from app.services.ai_request_attempts import (
    NO_ADMISSION,
    AttemptContext,
    AttemptService,
    BudgetAdmissionRequired,
    get_budget_bypass_count,
    reset_budget_bypass_count,
)
from app.services.task_runner import TaskSubmissionService
from app.services.worker_heartbeat import worker_is_alive, write_worker_heartbeat


@pytest.fixture(autouse=True)
def isolated_event_state():
    """Sequences and replay buffers are process state; never leak across tests."""
    task_events.reset_task_event_replay_state()
    reset_budget_bypass_count()
    yield
    task_events.reset_task_event_replay_state()


# --------------------------------------------------------------------------- #
# SSE contract: retry, id, eventSeq, replay, keepalive
# --------------------------------------------------------------------------- #


def _task(status: TaskStatus = TaskStatus.RUNNING, progress: int = 10):
    return SimpleNamespace(
        id=uuid4(),
        task_type="job_match",
        status=status,
        progress=progress,
        current_step="解析中",
        error_message=None,
    )


class _PollingSession:
    def __init__(self, state) -> None:
        self.state = state

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return False

    async def commit(self) -> None:
        return None


@pytest.fixture
def sse_environment(monkeypatch):
    state = SimpleNamespace(task=_task())
    monkeypatch.setattr(analysis_api, "async_session_factory", lambda: _PollingSession(state))
    monkeypatch.setattr(analysis_api, "_active_streams", type(analysis_api._active_streams)())
    monkeypatch.setattr(analysis_api.settings, "sse_poll_fallback_seconds", 5.0)
    monkeypatch.setattr(analysis_api.settings, "sse_max_duration_seconds", 300.0)
    monkeypatch.setattr(analysis_api.settings, "sse_max_concurrent_streams", 100)
    monkeypatch.setattr(analysis_api.settings, "sse_keepalive_seconds", 15.0)
    monkeypatch.setattr(analysis_api.settings, "sse_retry_ms", 3000)

    class _Service:
        def __init__(self, _session) -> None:
            pass

        async def get_task(self, task_id, _current_user):
            return state.task

    class _Repository:
        def __init__(self, _session) -> None:
            pass

        async def get_task(self, _task_id):
            return state.task

    monkeypatch.setattr(analysis_api, "AnalysisService", _Service)
    monkeypatch.setattr(analysis_api, "AnalysisRepository", _Repository)

    class _Session:
        async def commit(self) -> None:
            return None

    return SimpleNamespace(state=state, session=_Session())


async def _open_stream(environment, *, last_event_id: str | None = None):
    response = await analysis_api.task_events(
        environment.state.task.id,
        SimpleNamespace(),
        environment.session,
        last_event_id,
    )
    return response.body_iterator


def _parse_frame(chunk: str) -> tuple[str, dict]:
    fields = dict(
        line.split(": ", 1) for line in chunk.split("\n") if line and ": " in line
    )
    return fields["event"], json.loads(fields["data"])


async def test_first_frame_carries_retry_id_and_monotonic_event_seq(sse_environment):
    stream = await _open_stream(sse_environment)
    try:
        first = await asyncio.wait_for(stream.__anext__(), 1)
        lines = first.splitlines()
        assert "retry: 3000" in lines
        assert "id: 1" in lines
        event, payload = _parse_frame(first)
        assert event == "task.progress"
        assert payload["eventSeq"] == 1

        sse_environment.state.task = _task(progress=40)
        sse_environment.state.task.id = UUID(payload["taskId"])
        task_events.publish_task_event(sse_environment.state.task.id)
        second = await asyncio.wait_for(stream.__anext__(), 2)
        _, payload = _parse_frame(second)
        assert payload["eventSeq"] == 2
        assert payload["progress"] == 40
        # retry is a one-shot hint, not repeated on every frame.
        assert "retry: 3000" not in second.splitlines()
        assert "id: 2" in second.splitlines()
    finally:
        await stream.aclose()


async def test_last_event_id_replays_only_the_missing_frames(sse_environment):
    first_stream = await _open_stream(sse_environment)
    first = await asyncio.wait_for(first_stream.__anext__(), 1)
    _, payload = _parse_frame(first)
    sse_environment.state.task = _task(progress=40)
    sse_environment.state.task.id = UUID(payload["taskId"])
    task_events.publish_task_event(sse_environment.state.task.id)
    second = await asyncio.wait_for(first_stream.__anext__(), 2)
    assert _parse_frame(second)[1]["eventSeq"] == 2
    await first_stream.aclose()

    resumed = await _open_stream(sse_environment, last_event_id="1")
    try:
        chunk = await asyncio.wait_for(resumed.__anext__(), 1)
        event, replayed = _parse_frame(chunk)
        assert event == "task.progress"
        # Only seq 2 is re-sent: the client already acknowledged seq 1.
        assert replayed["eventSeq"] == 2
        assert replayed["progress"] == 40
        assert "id: 2" in chunk.splitlines()
    finally:
        await resumed.aclose()


async def test_junk_or_absent_last_event_id_starts_from_current_state(sse_environment):
    for header in (None, "not-a-number", "-4"):
        stream = await _open_stream(sse_environment, last_event_id=header)
        try:
            _, payload = _parse_frame(await asyncio.wait_for(stream.__anext__(), 1))
            assert payload["progress"] == 10
        finally:
            await stream.aclose()


async def test_silent_wait_sends_ping_comment_frames(sse_environment, monkeypatch):
    monkeypatch.setattr(analysis_api.settings, "sse_keepalive_seconds", 0.05)
    monkeypatch.setattr(analysis_api.settings, "sse_poll_fallback_seconds", 0.02)
    stream = await _open_stream(sse_environment)
    try:
        await asyncio.wait_for(stream.__anext__(), 1)
        chunk = await asyncio.wait_for(stream.__anext__(), 2)
        assert chunk == ": ping\n\n"
    finally:
        await stream.aclose()


async def test_terminal_state_still_ends_the_stream(sse_environment):
    sse_environment.state.task = _task(status=TaskStatus.COMPLETED, progress=100)
    stream = await _open_stream(sse_environment)
    event, payload = _parse_frame(await asyncio.wait_for(stream.__anext__(), 1))
    assert event == "task.completed"
    assert payload["eventSeq"] == 1
    with pytest.raises(StopAsyncIteration):
        await stream.__anext__()
    await stream.aclose()


# --------------------------------------------------------------------------- #
# Submission ownership: no pre-emption when the dispatcher is off
# --------------------------------------------------------------------------- #


class _RecordingRunner:
    def __init__(self) -> None:
        self.calls: list[tuple] = []

    def submit(self, background_tasks, function, *args) -> None:
        self.calls.append((function, args))
        background_tasks.add_task(function, *args)


def test_facade_defers_to_the_standalone_worker(monkeypatch):
    monkeypatch.setattr(settings, "enable_dispatcher", False)
    monkeypatch.setattr(settings, "enable_inline_task_submission", False)
    runner = _RecordingRunner()
    background = BackgroundTasks()

    async def executor(_task_id):
        return None

    assert TaskSubmissionService(runner).submit(background, executor, uuid4()) is False
    assert runner.calls == []
    assert background.tasks == []


def test_facade_enqueues_when_inline_execution_is_opted_in(monkeypatch):
    monkeypatch.setattr(settings, "enable_dispatcher", False)
    monkeypatch.setattr(settings, "enable_inline_task_submission", True)
    runner = _RecordingRunner()
    background = BackgroundTasks()

    async def executor(_task_id):
        return None

    task_id = uuid4()
    assert TaskSubmissionService(runner).submit(background, executor, task_id) is True
    assert runner.calls == [(executor, (task_id,))]


def test_every_producer_uses_the_single_submission_facade():
    modules = ["analysis", "portfolio", "evidence_growth", "applications"]
    root = Path(analysis_api.__file__).parent
    call_sites = 0
    for name in modules:
        source = (root / f"{name}.py").read_text(encoding="utf-8")
        # No producer may reach into BackgroundTasks behind the facade's back.
        assert "FastAPIBackgroundTaskRunner().submit(" not in source, name
        call_sites += source.count("TaskSubmissionService(FastAPIBackgroundTaskRunner()).submit(")
    # Six pre-existing submission points plus POST /career-plans/async.
    assert call_sites == 7


async def test_match_submission_stays_pending_when_dispatcher_is_off(monkeypatch):
    monkeypatch.setattr(settings, "enable_dispatcher", False)
    monkeypatch.setattr(settings, "enable_inline_task_submission", False)
    accepted = TaskAccepted(task_id=uuid4(), status=TaskStatus.PENDING)

    class _Service:
        def __init__(self, _session) -> None:
            pass

        async def create_match_task(self, _payload, _user):
            return accepted

    monkeypatch.setattr(analysis_api, "AnalysisService", _Service)
    background = BackgroundTasks()
    response = await analysis_api.create_match(
        MatchCreate(jobId=str(uuid4()), resumeVersionId=str(uuid4())),
        background,
        SimpleNamespace(),
        SimpleNamespace(),
    )
    assert response.data.task_id == accepted.task_id
    assert response.data.status is TaskStatus.PENDING
    assert background.tasks == []


async def test_match_submission_runs_in_process_with_the_dispatcher_on(monkeypatch):
    monkeypatch.setattr(settings, "enable_dispatcher", True)
    accepted = TaskAccepted(task_id=uuid4(), status=TaskStatus.PENDING)

    class _Service:
        def __init__(self, _session) -> None:
            pass

        async def create_match_task(self, _payload, _user):
            return accepted

    monkeypatch.setattr(analysis_api, "AnalysisService", _Service)
    background = BackgroundTasks()
    await analysis_api.create_match(
        MatchCreate(jobId=str(uuid4()), resumeVersionId=str(uuid4())),
        background,
        SimpleNamespace(),
        SimpleNamespace(),
    )
    assert len(background.tasks) == 1


# --------------------------------------------------------------------------- #
# Shared SQLite app for endpoint + query-shape tests
# --------------------------------------------------------------------------- #


@pytest.fixture
async def app_db(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'sprint3b.db'}")

    @event.listens_for(engine.sync_engine, "connect")
    def _register_sqlite_udfs(dbapi_conn, _record):
        dbapi_conn.create_function(
            "num_nonnulls", -1, lambda *vals: sum(v is not None for v in vals)
        )

    async with engine.begin() as connection:
        await connection.run_sync(
            lambda sync: Base.metadata.create_all(
                sync,
                tables=[t for t in Base.metadata.sorted_tables if t.name != "knowledge_chunks"],
            )
        )
    factory = async_sessionmaker(engine, expire_on_commit=False)

    async def session_override():
        async with factory() as session:
            yield session

    # The executors and /ready open their own sessions from module globals.
    monkeypatch.setattr(career_planning, "async_session_factory", factory)
    monkeypatch.setattr(health_api, "async_session_factory", factory)
    application = create_app()
    application.dependency_overrides[get_session] = session_override
    try:
        yield SimpleNamespace(app=application, factory=factory, engine=engine)
    finally:
        application.dependency_overrides.clear()
        await engine.dispose()


async def _register(client: AsyncClient, email: str) -> dict:
    response = await client.post(
        "/api/v1/auth/register",
        json={
            "email": email,
            "password": "sprint3b-test-password",
            "displayName": "测试学生",
            "role": "student",
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]["user"]


def _client(application):
    return AsyncClient(transport=ASGITransport(app=application), base_url="http://test")


# --------------------------------------------------------------------------- #
# POST /career-plans/async
# --------------------------------------------------------------------------- #


@pytest.fixture
def career_plan_ranking(monkeypatch):
    monkeypatch.setattr(settings, "enable_dispatcher", False)
    monkeypatch.setattr(settings, "enable_inline_task_submission", False)
    ranking = AsyncMock(return_value=JobRecommendationResult.model_validate({
        "summary": "本次规则候选",
        "recommendations": [{
            "jobId": str(uuid4()), "jobTitle": "合成数据岗", "companyName": "合成机构",
            "category": "data_analysis", "city": "深圳", "employmentType": "internship",
            "priority": "explore", "assessedCount": 0, "requirementCount": 0,
            "supportedCount": 0, "claimedCount": 0,
        }],
    }))
    monkeypatch.setattr(career_planning, "recommend_jobs", ranking)
    return ranking


async def test_async_career_plan_is_idempotent_and_exposes_result_id(
    app_db, monkeypatch, career_plan_ranking,
):
    job_id = str(career_plan_ranking.return_value.recommendations[0].job_id)
    calls = []

    async def model_response(request):
        calls.append(request.url)
        answer = {
            "comparison": "请核对本轮岗位要求。",
            "focusJobId": job_id,
            "advice": [{
                "jobId": job_id, "reason": "岗位方向可供比较。", "keyGap": "查询脚本待补充。",
                "nextTask": "补充查询脚本。", "deliverable": "查询脚本",
                "steps": ["保存查询代码"], "acceptanceChecks": ["脚本可定位"], "citationIds": [],
            }],
        }
        return Response(200, json={
            "choices": [{"message": {"content": json.dumps(answer)}}],
            "usage": {"prompt_tokens": 90, "completion_tokens": 50},
        })

    monkeypatch.setattr(career_planning, "get_ai_provider", lambda: DeepSeekProvider(
        api_key="synthetic-key", base_url="https://api.deepseek.com", model="deepseek-flash",
        timeout_seconds=5, transport=MockTransport(model_response),
    ))
    body = {
        "resumeVersionId": str(uuid4()),
        "externalAiConsent": True,
        "limit": 3,
    }
    async with _client(app_db.app) as client:
        user = await _register(client, "async-plan@example.com")
        headers = {"X-Idempotency-Key": "plan-key-1"}
        first = await client.post("/api/v1/career-plans/async", json=body, headers=headers)
        assert first.status_code == 202, first.text
        task_id = UUID(first.json()["data"]["taskId"])

        replay = await client.post("/api/v1/career-plans/async", json=body, headers=headers)
        assert replay.status_code == 202
        assert UUID(replay.json()["data"]["taskId"]) == task_id

        async with app_db.factory() as session:
            queued = list(
                await session.scalars(
                    select(AnalysisTask).where(AnalysisTask.created_by == UUID(user["id"]))
                )
            )
        assert [row.id for row in queued] == [task_id]
        assert queued[0].status is TaskStatus.PENDING
        assert queued[0].input_snapshot["idempotencyKey"] == "plan-key-1"

        pending_view = await client.get(f"/api/v1/analysis-tasks/{task_id}")
        assert pending_view.json()["data"]["status"] == "pending"
        assert pending_view.json()["data"]["resultId"] is None

        # The standalone worker claims it; nothing ran inside the API process.
        await career_planning.execute_career_plan_task(task_id)

        completed = await client.get(f"/api/v1/analysis-tasks/{task_id}")
        data = completed.json()["data"]
        assert data["status"] == "completed"
        assert UUID(data["resultId"]) == task_id
        assert data["currentStep"] == "职业规划已生成"

        plan = await client.get(f"/api/v1/career-plans/{data['resultId']}")
        assert plan.status_code == 200, plan.text
        plan_data = plan.json()["data"]
        assert plan_data["planId"] == str(task_id)
        assert plan_data["aiStatus"] == "validated"
        assert plan_data["aiPlan"]["focusJobId"] == job_id
        async with app_db.factory() as session:
            wrapper = await session.get(AnalysisTask, task_id)
            source_id = wrapper.input_snapshot["careerPlan"]["sourcePlanId"]
            assert source_id != str(task_id)
            saved = await session.get(AnalysisTask, UUID(source_id))
            assert saved.status is TaskStatus.COMPLETED
            assert saved.input_snapshot["result"]["planId"] == source_id
            usage = (await session.scalars(select(AiUsageLog))).one()
            assert usage.analysis_task_id == saved.id
        latest = await client.get("/api/v1/career-plans/latest")
        assert latest.json()["data"] == {**plan_data, "planId": source_id}
        replay = await client.post("/api/v1/career-plans/async", json=body, headers=headers)
        assert replay.json()["data"]["taskId"] == str(task_id)
        await career_planning.execute_career_plan_task(task_id)
        assert len(calls) == career_plan_ranking.await_count == 1

        # A body key works as well as the header.
        body_key = {**body, "idempotencyKey": "plan-key-body"}
        third = await client.post("/api/v1/career-plans/async", json=body_key)
        fourth = await client.post("/api/v1/career-plans/async", json=body_key)
        assert third.json()["data"]["taskId"] == fourth.json()["data"]["taskId"]


@pytest.mark.parametrize("has_saved_plan", [True, False])
async def test_async_unsaved_career_plan_keeps_result_out_of_history(
    app_db, career_plan_ranking, has_saved_plan,
):
    body = {"resumeVersionId": str(uuid4()), "externalAiConsent": True}
    headers = {"X-Idempotency-Key": "unsaved-plan"}
    async with _client(app_db.app) as client, _client(app_db.app) as other:
        owner = await _register(client, "unsaved-owner@example.com")
        await _register(other, "unsaved-other@example.com")
        ranked = career_plan_ranking.return_value
        saved = None
        if has_saved_plan:
            career_plan_ranking.return_value = JobRecommendationResult(summary="原同步保存规划")
            old = await client.post("/api/v1/career-plans", json=body)
            assert old.status_code == 200, old.text
            saved = old.json()["data"]
            assert saved["aiStatus"] == "no_jobs" and saved["planId"] is not None
            career_plan_ranking.return_value = ranked

        submitted = await client.post("/api/v1/career-plans/async", json=body, headers=headers)
        assert submitted.status_code == 202, submitted.text
        task_id = submitted.json()["data"]["taskId"]
        task_url = f"/api/v1/analysis-tasks/{task_id}"
        plan_url = f"/api/v1/career-plans/{task_id}"
        assert (await client.get(plan_url)).status_code == 404
        await career_planning.execute_career_plan_task(UUID(task_id))

        task = (await client.get(task_url)).json()["data"]
        assert task["status"] == "completed" and task["resultId"] == task_id
        result = await client.get(f"/api/v1/career-plans/{task['resultId']}")
        assert result.status_code == 200, result.text
        data = result.json()["data"]
        assert data["summary"] == ranked.summary
        assert data["recommendations"][0]["jobId"] == str(ranked.recommendations[0].job_id)
        assert data["aiStatus"] == "external_ai_disabled" and data["aiFallbackUsed"] is True
        assert data["planId"] is None
        previous_id = saved["planId"] if saved else None
        assert data["previousPlanId"] == previous_id
        assert (await client.get("/api/v1/career-plans/latest")).json()["data"] == saved
        if saved:
            old = await client.get(f"/api/v1/career-plans/{previous_id}")
            assert old.json()["data"] == saved

        next_plan = (await client.post("/api/v1/career-plans", json=body)).json()["data"]
        assert next_plan["previousPlanId"] == previous_id
        assert next_plan["changes"] == data["changes"]
        if saved:
            assert next_plan["changes"][0]["previousSupportedCount"] is None
        else:
            assert next_plan["changes"] == []
        replay = await client.post("/api/v1/career-plans/async", json=body, headers=headers)
        assert replay.json()["data"]["taskId"] == task_id
        await career_planning.execute_career_plan_task(UUID(task_id))
        assert career_plan_ranking.await_count == (3 if has_saved_plan else 2)
        assert (await client.get(plan_url)).json()["data"] == data
        assert (await client.get("/api/v1/career-plans/latest")).json()["data"] == saved

        assert (await other.get(plan_url)).status_code == 404
        assert (await other.get(task_url)).status_code == 404
        assert (await other.get("/api/v1/career-plans/latest")).json()["data"] is None
        other_task = await other.post("/api/v1/career-plans/async", json=body, headers=headers)
        assert other_task.json()["data"]["taskId"] != task_id

        async with app_db.factory() as session:
            rows = (await session.scalars(select(AnalysisTask).where(
                AnalysisTask.created_by == UUID(owner["id"]),
            ))).all()
            assert len(rows) == (2 if has_saved_plan else 1)
            worker_row = next(row for row in rows if row.id == UUID(task_id))
            assert worker_row.attempt == 1
            assert worker_row.input_snapshot["careerPlan"]["sourcePlanId"] is None
            assert worker_row.input_snapshot["result"]["planId"] is None
            assert await session.scalar(select(AiUsageLog.id)) is None


@pytest.mark.parametrize("legacy_metadata", [
    pytest.param(
        {"mode": "async", "resultId": str(UUID(int=2)), "careerPlan": {}},
        id="missing-source-id",
    ),
    pytest.param(
        {"mode": "async", "careerPlan": {"sourcePlanId": None}},
        id="missing-result-id",
    ),
    pytest.param(
        {"mode": "async", "resultId": str(UUID(int=1)), "careerPlan": {"sourcePlanId": None}},
        id="mismatched-result-id",
    ),
    pytest.param(
        {"mode": "sync", "resultId": str(UUID(int=2)), "careerPlan": {"sourcePlanId": None}},
        id="non-async-mode",
    ),
])
async def test_latest_career_plan_skips_old_unsaved_wrappers_at_equal_times(
    app_db, legacy_metadata,
):
    tied_at = datetime(2026, 11, 1, tzinfo=UTC)
    legacy_id = UUID(int=2)
    newest_temp_id = UUID(int=80)
    async with _client(app_db.app) as client, _client(app_db.app) as other:
        owner = await _register(client, "legacy-owner@example.com")
        other_user = await _register(other, "legacy-other@example.com")
        async with app_db.factory() as session:
            def seed(plan_id, summary, *, created_at=tied_at, owner_id=owner["id"], **wrapper):
                session.add(AnalysisTask(
                    id=plan_id, created_by=UUID(owner_id), created_at=created_at,
                    task_type="career_plan", status=TaskStatus.COMPLETED,
                    input_snapshot={"result": {
                        "planId": str(plan_id), "summary": summary,
                        "aiStatus": "external_ai_disabled", "aiFallbackUsed": True,
                    }, **wrapper},
                ))

            seed(UUID(int=1), "同时间较早 ID 的同步规划")
            seed(legacy_id, "旧保存规划含有\x00字符", **legacy_metadata)
            seed(UUID(int=100), "上一时刻保存规划", created_at=tied_at - timedelta(seconds=1))
            for number in range(3, 81):
                temp_id = UUID(int=number)
                seed(temp_id, "旧异步临时候选", mode="async", resultId=str(temp_id),
                     careerPlan={"sourcePlanId": None})
            seed(UUID(int=101), "另一账号保存规划", owner_id=other_user["id"],
                 created_at=tied_at + timedelta(seconds=1))
            await session.commit()

        latest = (await client.get("/api/v1/career-plans/latest")).json()["data"]
        assert latest["planId"] == str(legacy_id)
        assert latest["summary"] == "旧保存规划含有\x00字符"
        legacy = await client.get(f"/api/v1/career-plans/{legacy_id}")
        assert legacy.json()["data"] == latest
        other_latest = (await other.get("/api/v1/career-plans/latest")).json()["data"]
        assert other_latest["planId"] == str(UUID(int=101))
        temp_url = f"/api/v1/career-plans/{newest_temp_id}"
        assert (await other.get(temp_url)).status_code == 404
        temp = await client.get(temp_url)
        assert temp.status_code == 200, temp.text
        assert temp.json()["data"]["planId"] == str(newest_temp_id)
        assert temp.json()["data"]["summary"] == "旧异步临时候选"
        task_url = f"/api/v1/analysis-tasks/{newest_temp_id}"
        task = (await client.get(task_url)).json()["data"]
        assert task["status"] == "completed" and task["resultId"] == str(newest_temp_id)
        from_task = await client.get(f"/api/v1/career-plans/{task['resultId']}")
        assert from_task.json()["data"] == temp.json()["data"]
        assert (await other.get(task_url)).status_code == 404
        async with app_db.factory() as session:
            old_wrapper = await session.get(AnalysisTask, newest_temp_id)
            assert old_wrapper.input_snapshot["result"]["planId"] == str(newest_temp_id)


async def test_latest_career_plan_stops_at_legacy_row_without_result(app_db, career_plan_ranking):
    body = {"resumeVersionId": str(uuid4()), "externalAiConsent": True}
    career_plan_ranking.return_value = JobRecommendationResult(summary="更早的保存规划")
    async with _client(app_db.app) as client:
        owner = await _register(client, "legacy-empty@example.com")
        old = await client.post("/api/v1/career-plans", json=body)
        assert old.status_code == 200, old.text
        assert old.json()["data"]["planId"] is not None

        empty_id = uuid4()
        async with app_db.factory() as session:
            session.add(AnalysisTask(
                id=empty_id, created_by=UUID(owner["id"]),
                created_at=datetime.now(UTC) + timedelta(seconds=1),
                task_type="career_plan", status=TaskStatus.COMPLETED,
                input_snapshot={"mode": "async", "careerPlan": {"sourcePlanId": None}},
            ))
            await session.commit()

        latest = await client.get("/api/v1/career-plans/latest")
        assert latest.status_code == 200, latest.text
        assert latest.json()["data"] is None
        assert (await client.get(f"/api/v1/career-plans/{empty_id}")).status_code == 404


async def test_async_career_plan_requires_consent(app_db):
    async with _client(app_db.app) as client:
        await _register(client, "async-plan-consent@example.com")
        response = await client.post(
            "/api/v1/career-plans/async",
            json={"resumeVersionId": str(uuid4()), "externalAiConsent": False},
        )
    assert response.status_code == 422
    assert response.json()["code"] == 4224


async def test_career_plan_tasks_are_claimable_by_the_dispatcher(app_db):
    from app.services import task_dispatcher

    assert "career_plan" in task_dispatcher.TASK_HANDLERS
    task = SimpleNamespace(id=uuid4(), task_type="career_plan")
    callback, args = task_dispatcher.TASK_HANDLERS["career_plan"](task, ({}, {}), None)
    assert callback is task_dispatcher.execute_career_plan_task
    assert args == (task.id,)


# --------------------------------------------------------------------------- #
# Budget admission sentinel
# --------------------------------------------------------------------------- #


def _context() -> AttemptContext:
    return AttemptContext(uuid4(), uuid4(), uuid4(), "analysis", "mock", "mock-model")


def test_omitted_budget_is_counted_and_logged(caplog):
    service = AttemptService(None, _context())
    assert service.budget is None
    assert get_budget_bypass_count("budget_missing") == 1
    assert get_budget_bypass_count() == 1
    assert "attempt.budget_admission_bypass" in caplog.text
    record = next(r for r in caplog.records if "budget_admission_bypass" in r.getMessage())
    assert record.budget_bypass_kind == "budget_missing"


def test_explicit_none_is_flagged_separately_from_a_declared_opt_out():
    AttemptService(None, _context(), budget=None)
    AttemptService(None, _context(), budget=NO_ADMISSION)
    assert get_budget_bypass_count("budget_none") == 1
    assert get_budget_bypass_count("declared_no_admission") == 1
    assert get_budget_bypass_count("budget_missing") == 0
    assert get_budget_bypass_count() == 2


def test_real_budget_service_is_never_counted_as_a_bypass():
    budget = object()
    service = AttemptService(None, _context(), budget=budget)
    assert service.budget is budget
    assert get_budget_bypass_count() == 0


@pytest.mark.parametrize("budget", ["omitted", "none", "sentinel"])
def test_required_admission_fails_closed(monkeypatch, budget):
    monkeypatch.setattr(settings, "ai_budget_require_admission", True)
    kwargs = {} if budget == "omitted" else {"budget": None if budget == "none" else NO_ADMISSION}
    with pytest.raises(BudgetAdmissionRequired) as refusal:
        AttemptService(None, _context(), **kwargs)
    # Fail closed means a ValueError contract callers can catch deliberately.
    assert isinstance(refusal.value, ValueError)


def test_matching_ledger_declares_the_sentinel_instead_of_none():
    source = Path(__import__("app.services.matching.ledger", fromlist=["x"]).__file__).read_text(
        encoding="utf-8"
    )
    assert "budget=NO_ADMISSION" in source
    assert "budget=None" not in source


# --------------------------------------------------------------------------- #
# /ready worker heartbeat and worker loop stamping
# --------------------------------------------------------------------------- #


async def test_ready_requires_a_fresh_worker_heartbeat(app_db, monkeypatch, tmp_path):
    heartbeat_file = tmp_path / "worker-heartbeat.json"
    monkeypatch.setattr(settings, "enable_dispatcher", False)
    monkeypatch.setattr(settings, "worker_heartbeat_path", heartbeat_file)
    async with _client(app_db.app) as client:
        stale = await client.get("/api/v1/ready")
        assert stale.status_code == 503
        assert stale.json()["data"]["dispatcher"] is False

        write_worker_heartbeat()
        assert worker_is_alive() is True
        fresh = await client.get("/api/v1/ready")
        assert fresh.status_code == 200
        assert fresh.json()["data"] == {
            "status": "ready", "database": True, "dispatcher": True,
        }

        # An ancient stamp is a dead worker, not a ready one.
        write_worker_heartbeat(now=datetime.now(UTC).timestamp() - 600)
        expired = await client.get("/api/v1/ready")
        assert expired.status_code == 503
        assert expired.json()["data"]["dispatcher"] is False


async def test_worker_loop_stamps_liveness_each_round(monkeypatch, tmp_path):
    heartbeat_file = tmp_path / "loop-heartbeat.json"
    monkeypatch.setattr(settings, "worker_heartbeat_path", heartbeat_file)
    monkeypatch.setattr(settings, "enable_dispatcher", False)
    monkeypatch.setattr(settings, "task_dispatch_interval_seconds", 0.01)
    rounds: list[str] = []

    async def recovered(_factory):
        rounds.append("recover")

    async def dispatched(_factory):
        rounds.append("dispatch")

    async def stopped():
        rounds.append("stopped")

    monkeypatch.setattr(worker, "recover_interrupted_tasks", recovered)
    monkeypatch.setattr(worker, "dispatch_pending_tasks", dispatched)
    monkeypatch.setattr(worker, "stop_dispatched_tasks", stopped)
    stop = asyncio.Event()

    async def stop_after_one_round():
        while rounds.count("dispatch") < 1:
            await asyncio.sleep(0)
        stop.set()

    stopper = asyncio.create_task(stop_after_one_round())
    await asyncio.wait_for(worker.run_worker(stop), 5)
    await stopper
    assert heartbeat_file.exists()
    payload = json.loads(heartbeat_file.read_text(encoding="utf-8"))
    assert payload["rounds"] >= 1
    assert worker_is_alive() is True


# --------------------------------------------------------------------------- #
# verdictCounts: one aggregate query for the whole page
# --------------------------------------------------------------------------- #


async def _seed_report(factory, owner: UUID, verdicts: dict[str, int]) -> UUID:
    async with factory() as session:
        task = AnalysisTask(created_by=owner, task_type="job_match")
        session.add(task)
        await session.flush()
        report = MatchReport(
            analysis_task_id=task.id,
            job_id=uuid4(),
            candidate_ref=str(owner),
            summary="合成报告",
            job_snapshot={"title": "测试岗位", "category": "backend"},
        )
        session.add(report)
        await session.flush()
        for verdict, count in verdicts.items():
            for index in range(count):
                session.add(
                    MatchItem(
                        report_id=report.id,
                        requirement_id=uuid4(),
                        rule_base_score=1,
                        weight=3,
                        verdict=verdict,
                        explanation=f"{verdict}-{index}",
                        formula_version="test",
                    )
                )
        await session.commit()
        return report.id


async def test_report_list_verdict_counts_use_a_single_aggregate_query(app_db):
    statements: list[str] = []

    @event.listens_for(app_db.engine.sync_engine, "before_cursor_execute")
    def _record(_conn, _cursor, statement, _parameters, _context, _executemany):
        statements.append(statement.lower())

    async with _client(app_db.app) as client:
        user = await _register(client, "verdicts@example.com")
        owner = UUID(user["id"])
        as_json = {
            "supported": 2, "partial": 1, "claimed_only": 3, "gap": 1, "unsupported": 1,
        }
        r1 = await _seed_report(app_db.factory, owner, as_json)
        r2 = await _seed_report(app_db.factory, owner, {"partial": 2})
        r3 = await _seed_report(app_db.factory, owner, {"gap": 1})

        statements.clear()
        response = await client.get("/api/v1/match-reports?pageSize=3")
        try:
            assert response.status_code == 200, response.text
            items = response.json()["data"]["items"]
            assert len(items) == 3
            counts_by_id = {item["id"]: item["verdictCounts"] for item in items}
            full = counts_by_id[str(r1)]
            assert full == {
                "supported": 2,
                "partial": 1,
                "claimedOnly": 3,
                "gap": 1,
                "unsupported": 1,
                "total": 8,
            }
            assert counts_by_id[str(r2)]["total"] == 2
            assert counts_by_id[str(r3)]["total"] == 1
            assert "claimed_only" not in full
            item_queries = [sql for sql in statements if "match_items" in sql]
            assert len(item_queries) == 1, item_queries
            assert "group by" in item_queries[0]
        finally:
            event.remove(
                app_db.engine.sync_engine, "before_cursor_execute", _record
            )

        # A smaller page must not add per-report queries either.
        statements.clear()

        @event.listens_for(app_db.engine.sync_engine, "before_cursor_execute")
        def _record_small(_conn, _cursor, statement, _parameters, _context, _executemany):
            statements.append(statement.lower())

        try:
            small = await client.get("/api/v1/match-reports?pageSize=1")
            assert small.status_code == 200
            assert len([sql for sql in statements if "match_items" in sql]) == 1
        finally:
            event.remove(
                app_db.engine.sync_engine, "before_cursor_execute", _record_small
            )
