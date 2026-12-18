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
from pathlib import Path
from time import time

from app.core.config import settings

logger = logging.getLogger(__name__)


def heartbeat_path() -> Path:
    return Path(settings.worker_heartbeat_path)


def write_worker_heartbeat(
    *, now: float | None = None, rounds: int | None = None, healthy: bool = True
) -> None:
    """Atomically stamp liveness and readiness. Never raises: a task loop must not die here."""
    path = heartbeat_path()
    payload: dict[str, object] = {
        "pid": os.getpid(),
        "updatedAt": time() if now is None else now,
        "healthy": bool(healthy),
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


def _fresh(payload: dict | None) -> bool:
    if payload is None:
        return False
    updated = payload.get("updatedAt")
    if isinstance(updated, bool) or not isinstance(updated, int | float):
        return False
    return 0 <= time() - updated <= settings.worker_heartbeat_timeout_seconds


def worker_is_alive() -> bool:
    return _fresh(read_worker_heartbeat())


def worker_is_healthy() -> bool:
    """Check freshness and dispatch success from the same atomic snapshot."""
    payload = read_worker_heartbeat()
    return payload is not None and payload.get("healthy") is True and _fresh(payload)
