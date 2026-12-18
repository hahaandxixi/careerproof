"""P2-02: failed dispatcher rounds must never leave /ready healthy."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from app import main, worker
from app.api.v1 import health
from app.core.config import settings
from app.services.worker_heartbeat import (
    read_worker_heartbeat,
    worker_is_alive,
    worker_is_healthy,
    write_worker_heartbeat,
)

SECRET = "SYNTHETIC_WORKER_FAILURE_SECRET"


@pytest.fixture
def standalone_ready(monkeypatch, tmp_path):
    heartbeat_file = tmp_path / "worker-heartbeat.json"
    monkeypatch.setattr(settings, "worker_heartbeat_path", heartbeat_file)
    monkeypatch.setattr(settings, "enable_dispatcher", False)
    monkeypatch.setattr(settings, "task_dispatch_interval_seconds", 0.01)
    monkeypatch.setattr(settings, "worker_heartbeat_timeout_seconds", 60.0)

    # The database probe succeeds and even exposes a freshly heartbeating
    # RUNNING task; that must not by itself prove a healthy dispatcher.
    fresh_running = datetime.now(UTC)

    class _Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

        async def execute(self, _statement):
            return SimpleNamespace()

        async def scalar(self, _statement):
            return fresh_running

    monkeypatch.setattr(health, "async_session_factory", lambda: _Session())
    application = FastAPI()
    application.include_router(health.router)
    return SimpleNamespace(app=application, heartbeat_file=heartbeat_file)


async def _ready(application: FastAPI):
    async with AsyncClient(
        transport=ASGITransport(app=application), base_url="http://test"
    ) as client:
        return await client.get("/ready")


async def _wait_until(predicate, timeout: float = 3.0) -> None:
    async with asyncio.timeout(timeout):
        while not predicate():
            await asyncio.sleep(0.005)


async def test_fresh_running_heartbeat_cannot_mask_a_failed_worker(standalone_ready):
    response = await _ready(standalone_ready.app)
    assert response.status_code == 503
    assert response.json()["data"] == {
        "status": "not_ready",
        "database": True,
        "dispatcher": False,
    }

    # Fresh liveness with a failed round is still not ready.
    write_worker_heartbeat(healthy=False)
    assert worker_is_alive() is True
    assert worker_is_healthy() is False
    response = await _ready(standalone_ready.app)
    assert response.status_code == 503
    assert response.json()["data"]["dispatcher"] is False


@pytest.mark.parametrize(
    ("failing_stage", "failing_event"),
    [("recover", "recover"), ("dispatch", "dispatch")],
)
async def test_failed_round_marks_not_ready_logs_and_recovers_on_next_success(
    standalone_ready, monkeypatch, caplog, failing_stage, failing_event
):
    events: list[str] = []
    recovered_once = asyncio.Event()
    dispatched_ok = asyncio.Event()
    should_fail = True

    async def recover(_factory):
        events.append("recover")
        if failing_stage == "recover" and should_fail:
            raise RuntimeError(SECRET)
        recovered_once.set()

    async def dispatch(_factory):
        events.append("dispatch")
        if failing_stage == "dispatch" and should_fail:
            raise RuntimeError(SECRET)
        dispatched_ok.set()

    async def stopped():
        events.append("stopped")

    monkeypatch.setattr(worker, "recover_interrupted_tasks", recover)
    monkeypatch.setattr(worker, "dispatch_pending_tasks", dispatch)
    monkeypatch.setattr(worker, "stop_dispatched_tasks", stopped)

    stop = asyncio.Event()
    running = asyncio.create_task(worker.run_worker(stop))
    try:
        def failed_at_least_once():
            payload = read_worker_heartbeat() or {}
            return (
                failing_event in events
                and payload.get("healthy") is False
                and "RuntimeError" in caplog.text
            )

        await _wait_until(failed_at_least_once)
        assert SECRET not in caplog.text
        not_ready = await _ready(standalone_ready.app)
        assert not_ready.status_code == 503
        assert not_ready.json()["data"] == {
            "status": "not_ready",
            "database": True,
            "dispatcher": False,
        }

        should_fail = False
        await _wait_until(lambda: dispatched_ok.is_set() and worker_is_healthy())
        assert worker_is_alive() is True
        healthy = await _ready(standalone_ready.app)
        assert healthy.status_code == 200
        assert healthy.json()["data"] == {
            "status": "ready",
            "database": True,
            "dispatcher": True,
        }
    finally:
        stop.set()
        await asyncio.wait_for(running, 3)

    # Shutdown stops cleanly and immediately withdraws readiness.
    assert events[-1] == "stopped"
    assert worker_is_alive() is True
    assert worker_is_healthy() is False
    assert (await _ready(standalone_ready.app)).status_code == 503


async def test_cancelled_round_preserves_cancellation_cleanup_and_non_ready(
    standalone_ready, monkeypatch
):
    entered = asyncio.Event()
    cleaned: list[bool] = []

    async def recover(_factory):
        entered.set()
        await asyncio.sleep(3600)

    async def dispatch(_factory):
        return None

    async def stopped():
        cleaned.append(True)

    monkeypatch.setattr(worker, "recover_interrupted_tasks", recover)
    monkeypatch.setattr(worker, "dispatch_pending_tasks", dispatch)
    monkeypatch.setattr(worker, "stop_dispatched_tasks", stopped)

    running = asyncio.create_task(worker.run_worker(asyncio.Event()))
    try:
        await asyncio.wait_for(entered.wait(), 2)
        running.cancel()
        with pytest.raises(asyncio.CancelledError):
            await running
    finally:
        if not running.done():
            running.cancel()

    assert cleaned == [True]
    payload = read_worker_heartbeat()
    assert payload is not None and payload["healthy"] is False
    assert (await _ready(standalone_ready.app)).status_code == 503


async def test_embedded_dispatcher_failure_is_not_ready_until_next_success(
    monkeypatch, caplog
):
    monkeypatch.setattr(settings, "enable_dispatcher", True)
    monkeypatch.setattr(settings, "worker_heartbeat_timeout_seconds", 60.0)

    class _Session:
        async def __aenter__(self):
            return self

        async def __aexit__(self, *_exc):
            return False

        async def execute(self, _statement):
            return SimpleNamespace()

    monkeypatch.setattr(health, "async_session_factory", lambda: _Session())
    application = FastAPI()
    application.include_router(health.router)
    application.state.recovery_task = SimpleNamespace(done=lambda: False)
    application.state.recovery_last_success = None

    async def broken(_factory):
        raise RuntimeError(SECRET)

    async def recovered(_factory):
        return None

    async def dispatched(_factory):
        return None

    monkeypatch.setattr(main, "recover_interrupted_tasks", broken)
    monkeypatch.setattr(main, "dispatch_pending_tasks", dispatched)
    await main._record_recovery(application)
    assert application.state.recovery_ok is False
    assert application.state.recovery_last_success is None
    assert "RuntimeError" in caplog.text
    assert SECRET not in caplog.text
    failed = await _ready(application)
    assert failed.status_code == 503

    monkeypatch.setattr(main, "recover_interrupted_tasks", recovered)
    await main._record_recovery(application)
    assert application.state.recovery_ok is True
    assert application.state.recovery_last_success is not None
    recovered_response = await _ready(application)
    assert recovered_response.status_code == 200
    assert recovered_response.json()["data"] == {
        "status": "ready",
        "database": True,
        "dispatcher": True,
    }
