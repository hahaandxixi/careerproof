import asyncio
from datetime import UTC, datetime
from time import monotonic

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from sqlalchemy import func, select, text

from app.core.config import settings
from app.core.database import async_session_factory
from app.models.analysis import AnalysisTask
from app.models.enums import TaskStatus
from app.schemas.common import ApiResponse, HealthData, success
from app.services.worker_heartbeat import fresh_running_heartbeat, worker_is_alive

router = APIRouter(tags=["health"])


@router.get("/health", response_model=ApiResponse[HealthData])
async def health() -> ApiResponse[HealthData]:
    return success(HealthData(status="ok", service=settings.app_name, timestamp=datetime.now(UTC)))


@router.get("/ready")
async def ready(request: Request) -> JSONResponse:
    """Liveness stays cheap; readiness requires a bounded DB probe and live dispatcher."""
    # In API-only mode the in-process spin loop is absent by design, so the flag
    # must come from evidence a separate worker process left behind, never from
    # "this process holds no loop, therefore fine".
    standalone_worker = not getattr(settings, "enable_dispatcher", True)
    database = False
    last_task_heartbeat: datetime | None = None
    try:
        async with asyncio.timeout(2):
            async with async_session_factory() as session:
                await session.execute(text("SELECT 1"))
                database = True
                if standalone_worker:
                    last_task_heartbeat = await session.scalar(
                        select(func.max(AnalysisTask.heartbeat_at)).where(
                            AnalysisTask.status == TaskStatus.RUNNING
                        )
                    )
    except Exception:
        # Connection strings and driver errors must not become public response data.
        pass
    state = request.app.state
    recovery = getattr(state, "recovery_task", None)
    last_success = getattr(state, "recovery_last_success", None)
    if standalone_worker:
        dispatcher = bool(
            database and (worker_is_alive() or fresh_running_heartbeat(last_task_heartbeat))
        )
    else:
        dispatcher = bool(
            recovery is not None
            and not recovery.done()
            and getattr(state, "recovery_ok", False)
            and last_success is not None
            and monotonic() - last_success <= max(5, settings.task_dispatch_interval_seconds * 3)
        )
    available = database and dispatcher
    body = success(
        {
            "status": "ready" if available else "not_ready",
            "database": database,
            "dispatcher": dispatcher,
        }
    ).model_dump(mode="json", by_alias=True)
    if not available:
        body.update(code=5031, message="Service dependencies are not ready")
    return JSONResponse(body, status_code=200 if available else 503)
