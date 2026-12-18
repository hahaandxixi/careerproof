import asyncio
import logging
from contextlib import asynccontextmanager, suppress
from time import monotonic

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from starlette.datastructures import Headers
from starlette.middleware.errors import ServerErrorMiddleware
from starlette.responses import Response

from app.api.v1 import router as api_v1_router
from app.api.v1.mcp_discover import add_mcp_parse_error_example, create_mcp_router
from app.api.v1.mcp_tools import McpOriginSettings
from app.core.config import settings
from app.core.database import async_session_factory
from app.core.exceptions import install_exception_handlers
from app.core.logging import configure_logging
from app.core.request_context import RequestIdMiddleware
from app.core.security_headers import SecurityHeadersMiddleware
from app.core.trace_middleware import TraceAndTimingMiddleware
from app.services.auth import RegistrationLimit
from app.services.task_dispatcher import dispatch_pending_tasks, stop_dispatched_tasks
from app.services.task_lifecycle import recover_interrupted_tasks

# A recovery round must not indefinitely block startup or all later retries.
# SQLAlchemy's session contexts roll back/close when cancellation unwinds them.
# This is a cooperative asyncio deadline, not a hard kill of a database driver.
_RECOVERY_TIMEOUT_SECONDS = 5.0
_EXPOSE_HEADERS = "Access-Control-Expose-Headers"


class _CareerProofAPI(FastAPI):
    def openapi(self) -> dict:
        previous = self.openapi_schema
        schema = super().openapi()
        if schema is not previous:
            add_mcp_parse_error_example(schema, str(self.url_path_for("mcp_rpc")))
        return schema


class _ApiCORSMiddleware(CORSMiddleware):
    def preflight_response(self, request_headers: Headers) -> Response:
        response = super().preflight_response(request_headers)
        if response.status_code == 200:
            response.headers[_EXPOSE_HEADERS] = self.simple_headers[_EXPOSE_HEADERS]
        return response


async def _recover_once() -> bool:
    try:
        async with asyncio.timeout(_RECOVERY_TIMEOUT_SECONDS):
            await recover_interrupted_tasks(async_session_factory)
            await dispatch_pending_tasks(async_session_factory)
        return True
    except Exception as exc:
        logging.getLogger(__name__).warning(
            "Task recovery unavailable; dispatcher will retry (%s)", type(exc).__name__
        )
        return False


async def _record_recovery(application: FastAPI) -> None:
    application.state.recovery_ok = await _recover_once() is True
    if application.state.recovery_ok:
        application.state.recovery_last_success = monotonic()


async def _recovery_loop(application: FastAPI) -> None:
    while True:
        await _record_recovery(application)
        await asyncio.sleep(settings.task_dispatch_interval_seconds)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    _app.state.recovery_ok = False
    _app.state.recovery_last_success = None
    recovery: asyncio.Task[None] | None = None
    if getattr(settings, "enable_dispatcher", True):
        # Publish liveness immediately; readiness remains false until a whole
        # recovery/dispatch round succeeds. Slow recovery must not hide /health.
        recovery = asyncio.create_task(_recovery_loop(_app))
        _app.state.recovery_task = recovery
    else:
        # API-only deployment: `python -m app.worker` owns recovery and dispatch,
        # so this process must not double-claim tasks. It holds no dispatcher of
        # its own, hence recovery_task stays None - and /ready therefore reports
        # dispatcher=false in this mode, because health.py derives that flag from
        # this attribute. Teaching /ready about an externally managed dispatcher
        # is a health.py change, not a main.py one.
        logging.getLogger(__name__).info(
            "In-process dispatcher disabled; run `python -m app.worker` separately"
        )
        _app.state.recovery_task = None
        _app.state.recovery_ok = True
        _app.state.recovery_last_success = monotonic()
    try:
        yield
    finally:
        _app.state.recovery_ok = False
        if recovery is not None:
            recovery.cancel()
            with suppress(asyncio.CancelledError):
                await recovery
        await stop_dispatched_tasks()


def create_app() -> FastAPI:
    # Structured, request-scoped logs; idempotent so repeated factory calls and
    # test apps never stack handlers.
    configure_logging()
    application = _CareerProofAPI(
        title=settings.app_name,
        version="0.1.0",
        debug=settings.debug,
        docs_url=None if settings.app_env == "production" else "/docs",
        redoc_url=None if settings.app_env == "production" else "/redoc",
        openapi_url=None if settings.app_env == "production" else "/openapi.json",
        lifespan=lifespan,
    )
    application.state.mcp_origin = McpOriginSettings()
    install_exception_handlers(application)
    # Render route errors inside CORS and request context. Starlette's outer
    # ServerErrorMiddleware otherwise generates the 500 after those layers unwind.
    application.add_middleware(
        ServerErrorMiddleware,
        handler=application.exception_handlers.pop(Exception),
        debug=application.debug,
    )
    application.add_middleware(
        _ApiCORSMiddleware,
        allow_origins=settings.frontend_origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["traceparent", "Server-Timing", "X-Request-ID", "WWW-Authenticate"],
    )
    application.add_middleware(SecurityHeadersMiddleware)
    application.add_middleware(RequestIdMiddleware)
    application.add_middleware(TraceAndTimingMiddleware)
    # Per-source guard for public registration; owns its own window instead of
    # consuming the shared login budget for the same address.
    application.state.registration_limit = RegistrationLimit(
        settings.login_source_limit, settings.login_source_window_seconds,
    )
    # Telemetry must never spend the sign-up budget for this address.
    application.state.funnel_limit = RegistrationLimit(
        settings.login_source_limit, settings.login_source_window_seconds, action="统计",
    )
    application.include_router(api_v1_router, prefix=settings.api_v1_prefix)
    application.include_router(create_mcp_router(settings.api_v1_prefix))
    return application


app = create_app()
