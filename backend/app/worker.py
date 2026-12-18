"""Standalone dispatcher process: ``python -m app.worker``.

Why a separate process exists
-----------------------------
Web requests only enqueue ``analysis_tasks`` rows; the work itself is claimed by
compare-and-set leases. Running recovery plus dispatch in the API process is fine
for one instance, but with several API workers every process would spin its own
loop and race for the same rows. Deploying with ``ENABLE_DISPATCHER=false`` and
this worker keeps request latency independent from task execution and gives task
throughput its own scaling knob.

The loop is deliberately boring: recover expired leases, dispatch pending rows,
sleep, repeat. Every round is bounded so one slow database cannot stall signal
handling forever, and shutdown cancels in-flight tasks before exiting.
"""

from __future__ import annotations

import asyncio
import logging
import signal
from contextlib import suppress
from types import FrameType
from typing import Any

from app.core.config import settings
from app.core.database import async_session_factory
from app.core.logging import configure_logging
from app.services.task_dispatcher import dispatch_pending_tasks, stop_dispatched_tasks
from app.services.task_lifecycle import recover_interrupted_tasks
from app.services.worker_heartbeat import write_worker_heartbeat

logger = logging.getLogger(__name__)

# Same ceiling as the API recovery loop: a stuck round must not freeze signals.
_ROUND_TIMEOUT_SECONDS = 5.0


async def run_worker_round() -> bool:
    """One bounded recovery + dispatch pass. Never raises."""
    try:
        async with asyncio.timeout(_ROUND_TIMEOUT_SECONDS):
            await recover_interrupted_tasks(async_session_factory)
            await dispatch_pending_tasks(async_session_factory)
        return True
    except Exception as exc:
        logger.warning(
            "Worker round unavailable; retrying (%s)", type(exc).__name__
        )
        return False


def _install_signal_handlers(stop: asyncio.Event) -> list[tuple[int, Any]]:
    """Turn SIGINT/SIGTERM into a graceful stop; return previous handlers.

    ``loop.add_signal_handler`` is unsupported on the Windows proactor loop, so
    this uses ``signal.signal`` (main thread only) and hops back onto the loop.
    """
    loop = asyncio.get_running_loop()
    previous: list[tuple[int, Any]] = []

    def _request_stop(_signum: int, _frame: FrameType | None) -> None:
        loop.call_soon_threadsafe(stop.set)

    for name in ("SIGINT", "SIGTERM"):
        signum = getattr(signal, name, None)
        if signum is None:
            continue
        try:
            previous.append((signum, signal.getsignal(signum)))
            signal.signal(signum, _request_stop)
        except (OSError, ValueError):
            previous.pop()
    return previous


def _restore_signal_handlers(previous: list[tuple[int, Any]]) -> None:
    for signum, handler in previous:
        with suppress(OSError, ValueError):
            signal.signal(signum, handler)


async def run_worker(stop: asyncio.Event | None = None) -> None:
    """Dispatch until ``stop`` is set (or the task is cancelled), then clean up."""
    stop_event = stop if stop is not None else asyncio.Event()
    previous = _install_signal_handlers(stop_event) if stop is None else []
    logger.info("Dispatcher worker started (interval=%ss)", settings.task_dispatch_interval_seconds)
    if getattr(settings, "enable_dispatcher", False):
        # Not fatal: PostgreSQL SKIP LOCKED keeps both claimers correct, but two
        # runners double the polling and hide which one owns a task.
        logger.warning(
            "ENABLE_DISPATCHER is true while `python -m app.worker` runs; "
            "the API process also dispatches. Set ENABLE_DISPATCHER=false for a "
            "single owner of task execution."
        )
    rounds = 0
    # A recently stopped worker may have left a fresh timestamp.
    write_worker_heartbeat(rounds=rounds, healthy=False)
    try:
        while not stop_event.is_set():
            rounds += 1
            healthy = await run_worker_round()
            write_worker_heartbeat(rounds=rounds, healthy=healthy)
            with suppress(TimeoutError):
                await asyncio.wait_for(
                    stop_event.wait(), timeout=settings.task_dispatch_interval_seconds
                )
    finally:
        write_worker_heartbeat(rounds=rounds, healthy=False)
        _restore_signal_handlers(previous)
        await stop_dispatched_tasks()
        logger.info("Dispatcher worker stopped")


def main() -> None:
    configure_logging()
    with suppress(KeyboardInterrupt, asyncio.CancelledError):
        asyncio.run(run_worker())


if __name__ == "__main__":
    main()
