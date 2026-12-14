"""Sprint 1A runtime guards: correlation ids, safe 500, JSON logs, limits, indexes."""

import json
import logging

import pytest
import sqlalchemy as sa
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from starlette.applications import Starlette
from starlette.requests import Request
from starlette.responses import PlainTextResponse
from starlette.routing import Route

from alembic.migration import MigrationContext
from alembic.operations import Operations
from app.core.database import _postgres_engine_options
from app.core.exceptions import AppError, install_exception_handlers
from app.core.logging import JsonFormatter, RequestIdFilter, configure_logging
from app.core.request_context import RequestIdMiddleware, request_id_context
from app.main import create_app
from app.models.analysis import AnalysisTask
from app.services.auth import RegistrationLimit
from app.tests.test_ai_request_attempt_migration import migration


async def _ok(_request: Request) -> PlainTextResponse:
    return PlainTextResponse("ok")


@pytest.mark.parametrize(
    ("supplied", "echoed"),
    [("opaque-id_123", True), ("bad id with spaces", False), ("x" * 65, False), ("", False)],
)
async def test_request_id_header_is_sanitized_before_echo(supplied, echoed):
    application = Starlette(routes=[Route("/ok", _ok)])
    application.add_middleware(RequestIdMiddleware)
    async with AsyncClient(
        transport=ASGITransport(app=application), base_url="http://test"
    ) as client:
        response = await client.get("/ok", headers={"X-Request-ID": supplied})
    issued = response.headers["X-Request-ID"]
    assert 1 <= len(issued) <= 64
    if echoed:
        assert issued == supplied
    else:
        assert issued != supplied


async def test_unhandled_exception_returns_safe_envelope(caplog):
    application = FastAPI(debug=False)

    @application.get("/boom")
    async def boom():
        raise RuntimeError("SYNTHETIC_PRIVATE_DETAIL")

    install_exception_handlers(application)
    with caplog.at_level(logging.ERROR):
        async with AsyncClient(
            transport=ASGITransport(app=application, raise_app_exceptions=False),
            base_url="http://test",
        ) as client:
            response = await client.get("/boom")
    assert response.status_code == 500
    body = response.json()
    assert body["code"] == 5000
    assert set(body) == {"code", "message", "data", "requestId"}
    assert "SYNTHETIC_PRIVATE_DETAIL" not in response.text
    assert "Unhandled exception: RuntimeError" in caplog.text
    assert "SYNTHETIC_PRIVATE_DETAIL" not in caplog.text


def test_json_formatter_emits_only_safe_fields_with_request_id():
    record = logging.LogRecord("app.test", logging.INFO, __file__, 1, "hello %s", ("world",), None)
    RequestIdFilter().filter(record)
    payload = json.loads(JsonFormatter().format(record))
    assert set(payload) == {"ts", "level", "logger", "msg", "request_id"}
    assert payload["msg"] == "hello world"
    assert payload["request_id"] == "-"

    token = request_id_context.set("req-42")
    try:
        RequestIdFilter().filter(record)
        assert json.loads(JsonFormatter().format(record))["request_id"] == "req-42"
    finally:
        request_id_context.reset(token)


def test_configure_logging_installs_a_single_handler():
    def installed() -> int:
        return sum(
            bool(getattr(handler, "_careerproof_json_handler", False))
            for handler in logging.getLogger().handlers
        )

    configure_logging()
    first = installed()
    configure_logging()
    configure_logging()
    assert installed() == first == 1


def test_registration_limit_bounds_one_source_and_resets_after_window():
    limit = RegistrationLimit(2, 60)
    limit.admit("192.0.2.7", now=1_000)
    limit.admit("192.0.2.7", now=1_001)
    with pytest.raises(AppError) as denied:
        limit.admit("192.0.2.7", now=1_002)
    assert denied.value.status_code == 429 and denied.value.code == 4293
    assert denied.value.headers["Retry-After"] == "58"
    # Another source keeps its own allowance.
    limit.admit("192.0.2.8", now=1_002)
    # The fixed window expires without any explicit cleanup.
    limit.admit("192.0.2.7", now=1_060)


def test_postgres_engine_options_are_not_applied_to_sqlite():
    assert _postgres_engine_options("sqlite+aiosqlite:///tmp/test.db") == {}
    options = _postgres_engine_options("postgresql+asyncpg://user:secret@127.0.0.1/db")
    assert options["pool_size"] == 10
    assert options["max_overflow"] == 20
    assert options["pool_timeout"] == 15
    assert options["pool_recycle"] == 1800
    assert options["connect_args"]["server_settings"] == {
        "statement_timeout": "8000",
        "idle_in_transaction_session_timeout": "5000",
    }


def test_create_app_registers_the_registration_limit():
    application = create_app()
    assert isinstance(application.state.registration_limit, RegistrationLimit)


def test_0025_adds_and_drops_the_queue_and_usage_indexes(tmp_path):
    engine = sa.create_engine(f"sqlite:///{tmp_path / 'indexes.db'}")
    try:
        with engine.begin() as connection:
            AnalysisTask.__table__.create(connection)
            # Simulate pre-0025 schema before running 0025.upgrade().
            connection.execute(sa.text("DROP INDEX IF EXISTS ix_analysis_tasks_pending_queue"))
            sa.Table(
                "ai_usage_logs",
                sa.MetaData(),
                sa.Column("analysis_task_id", sa.Uuid(), nullable=False),
                sa.Column("created_at", sa.DateTime(timezone=True)),
            ).create(connection)
            module = migration("0025_task_and_usage_indexes.py")
            assert module.revision == "0025_task_and_usage_indexes"
            assert module.down_revision == "0024_resume_upload_request"
            with Operations.context(MigrationContext.configure(connection)):
                module.upgrade()
            assert "ix_analysis_tasks_pending_queue" in {
                index["name"] for index in sa.inspect(connection).get_indexes("analysis_tasks")
            }
            assert [
                index["column_names"]
                for index in sa.inspect(connection).get_indexes("ai_usage_logs")
                if index["name"] == "ix_ai_usage_logs_task_created"
            ] == [["analysis_task_id", "created_at"]]
            with Operations.context(MigrationContext.configure(connection)):
                module.downgrade()
            assert "ix_analysis_tasks_pending_queue" not in {
                index["name"] for index in sa.inspect(connection).get_indexes("analysis_tasks")
            }
            assert not [
                index for index in sa.inspect(connection).get_indexes("ai_usage_logs")
                if index["name"] == "ix_ai_usage_logs_task_created"
            ]
    finally:
        engine.dispose()


async def test_application_page_query_count_does_not_grow_with_rows(
    jobs_db, tmp_path, monkeypatch
):  # noqa: F811
    from app.tests.test_z57_pagination import (
        close,
        fetch_page,
        seed_owned_applications,
        setup,
        source_scope,
    )

    hr, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    statements = []
    engine = factory.kw["bind"].sync_engine

    def record(_conn, _cursor, statement, _parameters, _context, _executemany):
        if statement.lstrip().upper().startswith("SELECT"):
            statements.append(statement)

    try:
        scope = await source_scope(factory, job["id"], str(rid))
        await seed_owned_applications(factory, scope, count=2)
        sa.event.listen(engine, "before_cursor_execute", record)
        page = await fetch_page(student, "/applications/mine", pageSize=20)
        assert page["total"] == 2
        small_page = len(statements)

        statements.clear()
        await seed_owned_applications(factory, scope, count=4)
        page = await fetch_page(student, "/applications/mine", pageSize=20)
        assert page["total"] == 6 and len(page["items"]) == 6
        # Related rows are prefetched in batches: five more applications must not
        # add four queries each.
        assert len(statements) == small_page
        assert small_page <= 8
    finally:
        sa.event.remove(engine, "before_cursor_execute", record)
        await close(hr, student, outsider)


async def test_paged_summary_equals_the_single_application_view(jobs_db, tmp_path, monkeypatch):  # noqa: F811
    from app.tests.test_z57_pagination import (
        close,
        fetch_page,
        seed_owned_applications,
        setup,
        source_scope,
    )

    hr, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        scope = await source_scope(factory, job["id"], str(rid))
        await seed_owned_applications(factory, scope, count=3)
        page = await fetch_page(student, "/applications/mine", pageSize=20)
        assert page["total"] == 3
        for item in page["items"]:
            detail = await student.get(f"/api/v1/applications/{item['id']}")
            assert detail.status_code == 200, detail.text
            assert detail.json()["data"] == item
    finally:
        await close(hr, student, outsider)
