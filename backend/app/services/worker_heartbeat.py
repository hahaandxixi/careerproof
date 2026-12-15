"""Liveness marker refreshed by ``python -m app.worker`` every dispatch round.

In a dispatcher-less deployment the API process owns no spin loop, so
``/ready`` has no in-process object to inspect. The only honest evidence of a
live task runner is something the worker itself keeps fresh. The marker lives
next to the material storage both processes already share, so no schema change,
no new table and no migration are involved; a read-only or missing file simply
makes readiness fail closed.
"""

from __future__ import annotations

import json
import logging
import os
from datetime import UTC, datetime
from pathlib import Path
from time import time

from app.core.config import settings

logger = logging.getLogger(__name__)


def heartbeat_path() -> Path:
    return Path(settings.worker_heartbeat_path)


def write_worker_heartbeat(*, now: float | None = None, rounds: int | None = None) -> None:
    """Atomically stamp liveness. Never raises: a task loop must not die here."""
    path = heartbeat_path()
    payload: dict[str, object] = {
        "pid": os.getpid(),
        "updatedAt": time() if now is None else now,
    }
    if rounds is not None:
        payload["rounds"] = rounds
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        staging = path.with_name(f"{path.name}.{os.getpid()}.tmp")
        staging.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(staging, path)
    except OSError:
        logger.warning("worker_heartbeat.write_failed path=%s", path)


def read_worker_heartbeat() -> dict | None:
    try:
        payload = json.loads(heartbeat_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return payload if isinstance(payload, dict) else None


def worker_heartbeat_age() -> float | None:
    """Seconds since the worker's last round, or ``None`` when unreadable."""
    payload = read_worker_heartbeat()
    if payload is None:
        return None
    updated = payload.get("updatedAt")
    if isinstance(updated, bool) or not isinstance(updated, int | float):
        return None
    return max(0.0, time() - float(updated))


def worker_is_alive() -> bool:
    age = worker_heartbeat_age()
    if age is None:
        return False
    return age <= settings.worker_heartbeat_timeout_seconds


def fresh_running_heartbeat(value: datetime | None) -> bool:
    """True when a RUNNING row heartbeat is recent enough to prove a worker.

    The lease heartbeat already exists on ``analysis_tasks``; it is a second,
    database-backed witness used when the marker file cannot be read (for
    example an API pod that does not mount the worker's storage).
    """
    if value is None:
        return False
    stamp = value if value.tzinfo is not None else value.replace(tzinfo=UTC)
    age = (datetime.now(UTC) - stamp).total_seconds()
    return 0 <= age <= settings.worker_heartbeat_timeout_seconds
