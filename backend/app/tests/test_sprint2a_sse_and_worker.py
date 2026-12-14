"""Sprint 2A: real-time task event bus, dispatcher batching and worker process.

The SSE contract itself is pinned by ``test_analysis_sse.py``; these tests cover
the new behaviour behind it: instant wake-ups, the fallback poll, the duration
and concurrency guards, the batched pending-job query, and the standalone worker
loop's start/stop lifecycle.
"""

from __future__ import annotations

import asyncio
import json
import threading
from time import monotonic
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from sqlalchemy.dialects import postgresql, sqlite

from app import worker
from app.api.v1 import analysis
from app.core.exceptions import AppError
from app.models.enums import TaskStatus
from app.services import task_dispatcher, task_events, task_lifecycle

# --------------------------------------------------------------------------- #
# Event bus
# --------------------------------------------------------------------------- #


async def test_publish_wakes_subscriber_and_cleans_up_registry():
    task_id = uuid4()
    async with task_events.subscribe_task_events(task_id) as wakeup:
        assert task_events.subscriber_count() == 1
        started = monotonic()
        task_events.publish_task_event(task_id)
        await asyncio.wait_for(wakeup.get(), timeout=1)
        assert monotonic() - started < 0.5
    assert task_events.subscriber_count() == 0
    assert task_id not in task_events._subscribers.get(asyncio.get_running_loop(), {})


def test_publish_without_running_loop_is_silent():
    # Sync helpers and worker threads must never raise from a status update.
    task_events.publish_task_event(uuid4())


async def test_publish_only_wakes_matching_task_and_collapses_signals():
    watched, ignored = uuid4(), uuid4()
    async with (
        task_events.subscribe_task_events(watched) as watched_queue,
        task_events.subscribe_task_events(ignored) as ignored_queue,
    ):
        task_events.publish_task_event(watched)
        task_events.publish_task_event(watched)  # full queue: skipped, not queued
        assert watched_queue.qsize() == 1
        assert ignored_queue.empty()


def test_second_event_loop_never_receives_another_loops_wakeups():
    task_id = uuid4()
    subscribed = threading.Event()
    outcome: dict[str, object] = {}

    async def subscriber() -> None:
        async with task_events.subscribe_task_events(task_id) as queue:
            subscribed.set()
            await asyncio.sleep(0.3)
            outcome["woken"] = not queue.empty()

    thread = threading.Thread(target=asyncio.run, args=(subscriber(),))
    thread.start()
    try:
        assert subscribed.wait(2)
        # This loop has no subscription of its own; the other loop stays asleep.
        task_events.publish_task_event(task_id)
        asyncio.run(_published_task_event(task_id))
    finally:
        thread.join(5)
    assert outcome["woken"] is False


async def _published_task_event(task_id: UUID) -> None:
    task_events.publish_task_event(task_id)


# --------------------------------------------------------------------------- #
# Lifecycle publishing
# --------------------------------------------------------------------------- #


class _RowResult:
    def __init__(self, rowcount: int) -> None:
        self.rowcount = rowcount


class _StubSession:
    """Only the compare-and-set surface ``task_lifecycle`` touches."""

    def __init__(self, rowcount: int = 1) -> None:
        self.rowcount = rowcount
        self.committed = False

    async def execute(self, _statement):
        return _RowResult(self.rowcount)

    async def commit(self) -> None:
        self.committed = True


async def test_claim_task_and_progress_publish_only_on_success(monkeypatch):
    task_id = uuid4()
    published: list[UUID] = []
    monkeypatch.setattr(task_lifecycle, "publish_task_event", published.append)

    session = _StubSession(rowcount=0)
    assert await task_lifecycle.claim_task(session, task_id, step="解析中") is None
    assert published == []

    session = _StubSession(rowcount=1)
    token = await task_lifecycle.claim_task(session, task_id, step="解析中")
    assert token is not None and session.committed
    assert published == [task_id]

    published.clear()
    assert await task_lifecycle.update_task_progress(
        _StubSession(rowcount=0), task_id, token, progress=50, step="处理中"
    ) is False
    assert published == []
    assert await task_lifecycle.update_task_progress(
        _StubSession(rowcount=1), task_id, token, progress=50, step="处理中"
    ) is True
    assert published == [task_id]


async def test_finish_task_publishes_only_when_the_lease_still_holds(monkeypatch):
    published: list[UUID] = []
    monkeypatch.setattr(task_lifecycle, "publish_task_event", published.append)
    task_id, token = uuid4(), uuid4()

    assert await task_lifecycle.finish_task(_StubSession(0), task_id, token, step="完成") is False
    assert published == []
    assert await task_lifecycle.finish_task(_StubSession(1), task_id, token, step="完成") is True
    assert published == [task_id]


async def test_lifecycle_wakeup_reaches_a_live_subscriber(monkeypatch):
    task_id = uuid4()
    async with task_events.subscribe_task_events(task_id) as wakeup:
        await task_lifecycle.claim_task(_StubSession(), task_id, step="解析中")
        await asyncio.wait_for(wakeup.get(), timeout=1)


# --------------------------------------------------------------------------- #
# SSE stream: instant push, fallback poll, guards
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


class _State:
    def __init__(self, task) -> None:
        self.task = task


class _PollingSession:
    def __init__(self, state: _State) -> None:
        self.state = state

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return False

    async def commit(self) -> None:
        return None


@pytest.fixture
def sse_environment(monkeypatch):
    state = _State(_task())
    monkeypatch.setattr(analysis, "async_session_factory", lambda: _PollingSession(state))
    monkeypatch.setattr(analysis, "_active_streams", type(analysis._active_streams)())
    monkeypatch.setattr(analysis.settings, "sse_poll_fallback_seconds", 5.0)
    monkeypatch.setattr(analysis.settings, "sse_max_duration_seconds", 300.0)
    monkeypatch.setattr(analysis.settings, "sse_max_concurrent_streams", 100)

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

    monkeypatch.setattr(analysis, "AnalysisService", _Service)
    monkeypatch.setattr(analysis, "AnalysisRepository", _Repository)

    class _Session:
        async def commit(self) -> None:
            return None

    return SimpleNamespace(state=state, session=_Session())


async def _open_stream(environment):
    task_id = environment.state.task.id
    response = await analysis.task_events(task_id, SimpleNamespace(), environment.session)
    return response.body_iterator


def _parse_event(chunk: str) -> tuple[str, dict]:
    event_line, data_line = chunk.split("\n")[:2]
    return event_line.removeprefix("event: "), json.loads(data_line.removeprefix("data: "))


async def test_stream_pushes_immediately_when_a_task_event_is_published(sse_environment):
    stream = await _open_stream(sse_environment)
    try:
        event, payload = _parse_event(await asyncio.wait_for(stream.__anext__(), 1))
        assert event == "task.progress"
        sse_environment.state.task = _task(progress=40)
        sse_environment.state.task.id = UUID(payload["taskId"])
        started = monotonic()
        task_events.publish_task_event(sse_environment.state.task.id)
        event, payload = _parse_event(await asyncio.wait_for(stream.__anext__(), 2))
        # Far below the 5s fallback poll: only the bus could have woken us.
        assert monotonic() - started < 1
        assert event == "task.progress"
        assert payload["progress"] == 40
    finally:
        await stream.aclose()
    assert task_events.subscriber_count() == 0


async def test_stream_falls_back_to_polling_without_any_publish(sse_environment, monkeypatch):
    monkeypatch.setattr(analysis.settings, "sse_poll_fallback_seconds", 0.05)
    stream = await _open_stream(sse_environment)
    try:
        _, first = _parse_event(await asyncio.wait_for(stream.__anext__(), 1))
        assert first["progress"] == 10
        sse_environment.state.task = _task(progress=70)
        sse_environment.state.task.id = UUID(first["taskId"])
        _, second = _parse_event(await asyncio.wait_for(stream.__anext__(), 1))
        assert second["progress"] == 70
    finally:
        await stream.aclose()


async def test_stream_ends_after_the_duration_limit(sse_environment, monkeypatch):
    monkeypatch.setattr(analysis.settings, "sse_poll_fallback_seconds", 0.05)
    monkeypatch.setattr(analysis.settings, "sse_max_duration_seconds", 0.01)
    stream = await _open_stream(sse_environment)
    event, _ = _parse_event(await asyncio.wait_for(stream.__anext__(), 1))
    assert event == "task.progress"
    event, payload = _parse_event(await asyncio.wait_for(stream.__anext__(), 1))
    assert event == "task.timeout"
    assert "message" in payload
    with pytest.raises(StopAsyncIteration):
        await asyncio.wait_for(stream.__anext__(), 1)


@pytest.mark.parametrize(
    ("status", "expected_event"),
    [
        (TaskStatus.COMPLETED, "task.completed"),
        (TaskStatus.FAILED, "task.failed"),
        (TaskStatus.CANCELLED, "task.progress"),
    ],
)
async def test_stream_keeps_the_existing_event_names(sse_environment, status, expected_event):
    sse_environment.state.task = _task(status=status, progress=100)
    stream = await _open_stream(sse_environment)
    event, payload = _parse_event(await asyncio.wait_for(stream.__anext__(), 1))
    assert event == expected_event
    # Sprint 3B adds the monotonic event cursor to every state frame; the rest of
    # the contract (names, fields, terminal behaviour) is unchanged.
    assert set(payload) == {
        "taskId", "status", "progress", "currentStep", "errorMessage", "eventSeq",
    }
    assert isinstance(payload["eventSeq"], int) and payload["eventSeq"] >= 1
    assert payload["status"] == status.value
    if status in {TaskStatus.COMPLETED, TaskStatus.FAILED}:
        with pytest.raises(StopAsyncIteration):
            await stream.__anext__()
    await stream.aclose()


async def test_stream_rejects_the_connection_over_the_concurrency_cap(
    sse_environment, monkeypatch
):
    monkeypatch.setattr(analysis.settings, "sse_max_concurrent_streams", 1)
    stream = await _open_stream(sse_environment)
    # A live (suspended) stream holds the only slot.
    await asyncio.wait_for(stream.__anext__(), 1)
    with pytest.raises(AppError) as error:
        await analysis.task_events(
            sse_environment.state.task.id, SimpleNamespace(), sse_environment.session
        )
    assert error.value.status_code == 429
    assert error.value.code == 4292
    # Finishing a stream gives its slot back.
    await stream.aclose()
    replacement = await _open_stream(sse_environment)
    await asyncio.wait_for(replacement.__anext__(), 1)
    await replacement.aclose()


# --------------------------------------------------------------------------- #
# Dispatcher: batched version lookups, handler registry, SKIP LOCKED
# --------------------------------------------------------------------------- #


class _Rows:
    def __init__(self, rows) -> None:
        self._rows = rows

    def all(self) -> list:
        return self._rows


class _FakeSession:
    def __init__(self, tasks, resume_rows, project_rows, dialect_name="sqlite") -> None:
        self.tasks = tasks
        self.resume_rows = resume_rows
        self.project_rows = project_rows
        self.dialect_name = dialect_name
        self.statements: list = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_exc):
        return False

    def get_bind(self):
        return SimpleNamespace(dialect=SimpleNamespace(name=self.dialect_name))

    async def scalars(self, statement):
        self.statements.append(statement)
        return iter(self.tasks)

    async def execute(self, statement):
        self.statements.append(statement)
        sql = str(statement.compile(dialect=sqlite.dialect()))
        return _Rows(self.resume_rows if "resume_versions" in sql else self.project_rows)


def _pending_task(task_type: str):
    return SimpleNamespace(id=uuid4(), task_type=task_type)


async def test_pending_jobs_uses_three_queries_for_a_whole_batch():
    match = _pending_task("job_match")
    resume_a, resume_b = _pending_task("resume_parse"), _pending_task("resume_parse")
    scan = _pending_task("project_scan")
    session = _FakeSession(
        tasks=[match, resume_a, resume_b, scan],
        resume_rows=[(resume_a.id, uuid4()), (resume_b.id, uuid4())],
        project_rows=[(scan.id, uuid4())],
    )
    jobs = await task_dispatcher._pending_jobs(lambda: session)

    assert len(session.statements) == 3  # pending page + one query per material type
    assert [job[0] for job in jobs] == [match.id, resume_a.id, resume_b.id, scan.id]
    resume_version = jobs[1][2][1]
    assert resume_version in {row[1] for row in session.resume_rows}


async def test_pending_jobs_skips_tasks_without_a_material_version():
    resume = _pending_task("resume_parse")
    session = _FakeSession(tasks=[resume], resume_rows=[], project_rows=[])
    assert await task_dispatcher._pending_jobs(lambda: session) == []


async def test_pending_jobs_locks_rows_only_on_postgres():
    task = _pending_task("job_match")
    postgres = _FakeSession([task], [], [], dialect_name="postgresql")
    await task_dispatcher._pending_jobs(lambda: postgres)
    compiled = str(postgres.statements[0].compile(dialect=postgresql.dialect()))
    assert "FOR UPDATE SKIP LOCKED" in compiled

    local = _FakeSession([task], [], [], dialect_name="sqlite")
    await task_dispatcher._pending_jobs(lambda: local)
    compiled = str(local.statements[0].compile(dialect=sqlite.dialect()))
    assert "FOR UPDATE" not in compiled


@pytest.mark.parametrize(
    "task_type",
    ["job_match", "application_verification", "interview_practice", "resume_parse",
     "project_scan"],
)
async def test_handler_registry_covers_every_task_type(task_type):
    assert task_type in task_dispatcher.TASK_HANDLERS


def test_handler_registry_resolves_patched_executors(monkeypatch):
    async def patched(_task_id):
        return None

    monkeypatch.setattr(task_dispatcher, "execute_match_task", patched)
    task = _pending_task("job_match")
    callback, args = task_dispatcher.TASK_HANDLERS["job_match"](task, ({}, {}), None)
    assert callback is patched
    assert args == (task.id,)


def test_handler_registry_keeps_interview_session_factory():
    task = _pending_task("interview_practice")
    factory = object()
    _, args = task_dispatcher.TASK_HANDLERS["interview_practice"](task, ({}, {}), factory)
    assert args == (task.id, factory)


async def test_dispatch_pending_tasks_still_uses_the_patched_executor(monkeypatch):
    task = _pending_task("job_match")
    session = _FakeSession(tasks=[task], resume_rows=[], project_rows=[])
    ran: list[UUID] = []

    async def patched(task_id):
        ran.append(task_id)

    monkeypatch.setattr(task_dispatcher, "execute_match_task", patched)
    monkeypatch.setattr(task_dispatcher.settings, "task_concurrency", 2)
    try:
        assert await task_dispatcher.dispatch_pending_tasks(lambda: session) == 1
        await task_dispatcher.wait_for_dispatched_tasks()
    finally:
        await task_dispatcher.stop_dispatched_tasks()
    assert ran == [task.id]


# --------------------------------------------------------------------------- #
# Lifespan: in-process dispatcher can be switched off
# --------------------------------------------------------------------------- #


async def test_lifespan_skips_the_spin_loop_when_dispatcher_is_disabled(monkeypatch):
    from app import main

    monkeypatch.setattr(main.settings, "enable_dispatcher", False)
    rounds: list[str] = []

    async def spin(_application):
        rounds.append("spin")
        await asyncio.sleep(10)

    async def stopped():
        rounds.append("stopped")

    monkeypatch.setattr(main, "_recovery_loop", spin)
    monkeypatch.setattr(main, "stop_dispatched_tasks", stopped)
    application = SimpleNamespace(state=SimpleNamespace())
    async with main.lifespan(application):
        assert application.state.recovery_task is None
        assert application.state.recovery_ok is True
        assert application.state.recovery_last_success is not None
        assert rounds == []

    assert application.state.recovery_ok is False
    assert rounds == ["stopped"]


async def test_lifespan_keeps_the_spin_loop_by_default(monkeypatch):
    from app import main

    monkeypatch.setattr(main.settings, "enable_dispatcher", True)
    started = asyncio.Event()

    async def spin(_application):
        started.set()
        await asyncio.sleep(10)

    async def stopped():
        return None

    monkeypatch.setattr(main, "_recovery_loop", spin)
    monkeypatch.setattr(main, "stop_dispatched_tasks", stopped)
    application = SimpleNamespace(state=SimpleNamespace())
    async with main.lifespan(application):
        await asyncio.wait_for(started.wait(), 1)
        assert isinstance(application.state.recovery_task, asyncio.Task)
    assert application.state.recovery_task.cancelled() or application.state.recovery_task.done()


# --------------------------------------------------------------------------- #
# Standalone worker process
# --------------------------------------------------------------------------- #


@pytest.fixture
def worker_hooks(monkeypatch):
    calls: list[str] = []

    async def recovered(_factory):
        calls.append("recover")

    async def dispatched(_factory):
        calls.append("dispatch")

    async def stopped():
        calls.append("stopped")

    monkeypatch.setattr(worker, "recover_interrupted_tasks", recovered)
    monkeypatch.setattr(worker, "dispatch_pending_tasks", dispatched)
    monkeypatch.setattr(worker, "stop_dispatched_tasks", stopped)
    monkeypatch.setattr(worker.settings, "task_dispatch_interval_seconds", 0.01)
    return calls


async def test_worker_round_runs_recovery_then_dispatch(worker_hooks):
    assert await worker.run_worker_round() is True
    assert worker_hooks == ["recover", "dispatch"]


async def test_worker_round_swallows_failures(monkeypatch, caplog):
    async def broken(_factory):
        raise RuntimeError("SYNTHETIC_WORKER_DATABASE_PASSWORD")

    monkeypatch.setattr(worker, "recover_interrupted_tasks", broken)
    assert await worker.run_worker_round() is False
    assert "RuntimeError" in caplog.text
    assert "SYNTHETIC_WORKER_DATABASE_PASSWORD" not in caplog.text


async def test_run_worker_polls_until_stop_then_stops_tasks(worker_hooks):
    stop = asyncio.Event()

    async def stop_after_two_dispatches():
        while worker_hooks.count("dispatch") < 2:
            await asyncio.sleep(0)
        stop.set()

    stopper = asyncio.create_task(stop_after_two_dispatches())
    await asyncio.wait_for(worker.run_worker(stop), 2)
    await stopper
    assert worker_hooks.count("dispatch") >= 2
    assert worker_hooks[-1] == "stopped"


async def test_run_worker_cancels_cleanly(worker_hooks):
    running = asyncio.create_task(worker.run_worker(asyncio.Event()))
    await asyncio.sleep(0.05)
    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await running
    assert worker_hooks[-1] == "stopped"
