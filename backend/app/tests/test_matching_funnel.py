"""Anonymous matching-funnel ingestion, cohort summary and privacy contract."""

import importlib.util
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from alembic.migration import MigrationContext
from alembic.operations import Operations
from app.core.database import Base, get_session
from app.main import create_app
from app.models.enums import UserRole
from app.models.identity import (
    Enterprise,
    EnterpriseDepartment,
    EnterpriseLoginKey,
    EnterpriseMembership,
    RefreshToken,
    StudentProfile,
    User,
)
from app.models.matching_funnel import STEP_NAMES, MatchingFunnelJourney
from app.services.auth import RegistrationLimit

API = "/api/v1"
EVENTS = f"{API}/matching-funnel/events"
SUMMARY = f"{API}/matching-funnel/summary"
PASSWORD = "funnel-test-password"


def client_for(app):
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://test")


@pytest.fixture
async def funnel_env(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'matching-funnel.db'}")
    tables = [
        User.__table__,
        Enterprise.__table__,
        EnterpriseDepartment.__table__,
        EnterpriseMembership.__table__,
        EnterpriseLoginKey.__table__,
        RefreshToken.__table__,
        StudentProfile.__table__,
        MatchingFunnelJourney.__table__,
    ]
    async with engine.begin() as connection:
        await connection.run_sync(
            lambda sync: Base.metadata.create_all(sync, tables=tables)
        )
    factory = async_sessionmaker(engine, expire_on_commit=False)

    async def session_override():
        async with factory() as session:
            yield session

    app = create_app()
    app.dependency_overrides[get_session] = session_override
    try:
        yield app, factory
    finally:
        app.dependency_overrides.clear()
        await engine.dispose()


async def register_user(client, email, role="student"):
    response = await client.post(
        f"{API}/auth/register",
        json={
            "email": email,
            "password": PASSWORD,
            "displayName": "测试用户",
            "role": role,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]["user"]


async def promote_admin(factory, user_id):
    async with factory() as session:
        user = await session.get(User, UUID(str(user_id)))
        user.role = UserRole.ADMIN
        await session.commit()


async def post_event(client, journey_id, step, kind=None, **extra):
    payload = {"journeyId": str(journey_id), "step": step}
    if kind is not None:
        payload["kind"] = kind
    payload.update(extra)
    return await client.post(EVENTS, json=payload)


def assert_counts(counts):
    assert set(counts) == {*STEP_NAMES, "pending"}
    assert all(
        isinstance(value, int) and not isinstance(value, bool) and value >= 0
        for value in counts.values()
    )


def as_utc(value):
    return value if value.tzinfo is not None else value.replace(tzinfo=UTC)


async def test_anonymous_start_role_walls_and_strict_privacy(funnel_env):
    app, factory = funnel_env
    async with (
        client_for(app) as anon,
        client_for(app) as student,
        client_for(app) as enterprise,
        client_for(app) as admin,
    ):
        student_user = await register_user(student, "funnel-student@example.com")
        await register_user(enterprise, "funnel-enterprise@example.com", "enterprise")
        admin_user = await register_user(admin, "funnel-admin@example.com")
        await promote_admin(factory, admin_user["id"])

        journey_id = uuid4()
        accepted = await post_event(anon, journey_id, "start")
        assert accepted.status_code == 200, accepted.text
        assert accepted.json()["code"] == 0
        assert accepted.json()["data"] == {}
        assert (await post_event(anon, journey_id, "start")).status_code == 200
        explicit_null = await anon.post(
            EVENTS, json={"journeyId": str(journey_id), "step": "start", "kind": None}
        )
        assert explicit_null.status_code == 200

        assert (await post_event(anon, uuid4(), "authenticated")).status_code == 401
        assert (await anon.post(
            EVENTS, json={"journeyId": "not-a-uuid", "step": "start"}
        )).status_code == 422
        assert (await anon.post(
            EVENTS, json={"journeyId": str(uuid4()), "step": "unknown"}
        )).status_code == 422
        assert (await post_event(anon, uuid4(), "start", kind="other")).status_code == 422

        secrets = {
            "email": "PRIVATE_EMAIL@example.com",
            "userId": str(student_user["id"]),
            "ip": "203.0.113.9",
            "document": "PRIVATE_DOCUMENT_TEXT",
            "raw": {"text": "PRIVATE_RAW_TEXT"},
        }
        for field, value in secrets.items():
            rejected = await post_event(
                anon, uuid4(), "start", **{field: value}
            )
            assert rejected.status_code == 422
            for marker in (
                "PRIVATE_EMAIL@example.com",
                "PRIVATE_DOCUMENT_TEXT",
                "PRIVATE_RAW_TEXT",
                "203.0.113.9",
            ):
                assert marker not in rejected.text

        for other in (enterprise, admin):
            assert (await post_event(other, uuid4(), "start")).status_code == 403
            assert (await post_event(other, uuid4(), "authenticated")).status_code == 403
        assert (await post_event(student, journey_id, "authenticated")).status_code == 200

        async with factory() as session:
            rows = list(await session.scalars(select(MatchingFunnelJourney)))
            assert len(rows) == 1
            row = rows[0]
            assert row.journey_id == journey_id
            assert row.start is True and row.authenticated is True
            assert row.kind is None and row.started_at is not None
            assert {column.name for column in MatchingFunnelJourney.__table__.columns} == {
                "journey_id", "started_at", "kind", *STEP_NAMES,
            }
            assert all(
                marker not in repr(row.__dict__)
                for marker in (
                    str(student_user["id"]), "PRIVATE_DOCUMENT_TEXT",
                    "PRIVATE_RAW_TEXT", "PRIVATE_EMAIL@example.com", "203.0.113.9",
                )
            )

        denied = await student.get(SUMMARY)
        assert denied.status_code == 403
        assert (await enterprise.get(SUMMARY)).status_code == 403
        assert (await anon.get(SUMMARY)).status_code == 401

        overview = await admin.get(SUMMARY, params={"days": 7})
        assert overview.status_code == 200, overview.text
        assert overview.headers["cache-control"] == "private, no-store"
        for marker in (
            "PRIVATE_DOCUMENT_TEXT", "PRIVATE_RAW_TEXT", str(student_user["id"])
        ):
            assert marker not in overview.text
        data = overview.json()["data"]
        assert set(data) == {"days", "overall", "resume", "project"}
        assert data["days"] == 7
        for group in ("overall", "resume", "project"):
            assert_counts(data[group])
        assert data["overall"]["start"] == 1
        assert data["overall"]["authenticated"] == 1
        assert data["resume"]["start"] == 0 and data["project"]["start"] == 0
        assert (await admin.get(SUMMARY, params={"days": 0})).status_code == 422
        assert (await admin.get(SUMMARY, params={"days": 31})).status_code == 422


async def test_counting_attempts_never_spends_the_registration_limit(funnel_env):
    app, _ = funnel_env
    app.state.funnel_limit = RegistrationLimit(1, 3600, action="统计")
    app.state.registration_limit = RegistrationLimit(1, 3600)
    async with client_for(app) as client:
        assert (await post_event(client, uuid4(), "start")).status_code == 200
        blocked = await post_event(client, uuid4(), "start")
        assert blocked.status_code == 429 and "统计" in blocked.text
        assert int(blocked.headers["Retry-After"]) > 0
        await register_user(client, "separate-budgets@example.com")


async def test_out_of_order_duplicates_and_single_kind_attribution(funnel_env):
    app, factory = funnel_env
    async with (
        client_for(app) as admin,
        client_for(app) as student,
        client_for(app) as anon,
    ):
        admin_user = await register_user(admin, "funnel-admin-2@example.com")
        await promote_admin(factory, admin_user["id"])
        await register_user(student, "funnel-student-2@example.com")

        first = uuid4()
        submitted = await post_event(student, first, "submitted", kind="resume")
        assert submitted.status_code == 200
        assert (await post_event(student, first, "submitted", kind="resume")).status_code == 200
        # The first material kind is retained; later conflicting kinds never split counts.
        applied = await post_event(student, first, "applied", kind="project")
        assert applied.status_code == 200

        stray = uuid4()
        assert (await post_event(student, stray, "submitted", kind="project")).status_code == 200

        before_start = (await admin.get(SUMMARY, params={"days": 7})).json()["data"]
        assert before_start["overall"]["start"] == 0
        assert before_start["overall"]["submitted"] == 0

        assert (await post_event(anon, first, "start")).status_code == 200
        recorded_start = datetime.now(UTC) - timedelta(days=2)
        async with factory() as session:
            row = await session.get(MatchingFunnelJourney, first)
            row.started_at = recorded_start
            await session.commit()
        assert (await post_event(anon, first, "start")).status_code == 200
        assert (await post_event(student, first, "parsed", kind="resume")).status_code == 200
        assert (await post_event(student, first, "matched", kind="resume")).status_code == 200
        assert (await post_event(student, first, "matched", kind="resume")).status_code == 200

        async with factory() as session:
            row = await session.get(MatchingFunnelJourney, first)
            assert as_utc(row.started_at) == recorded_start
            assert row.kind == "resume"

        data = (await admin.get(SUMMARY, params={"days": 7})).json()["data"]
        assert data["overall"]["start"] == 1
        assert data["overall"]["submitted"] == 1
        assert data["overall"]["parsed"] == 1
        assert data["overall"]["matched"] == 1
        assert data["overall"]["applied"] == 1
        assert data["resume"]["start"] == 1
        assert data["resume"]["submitted"] == 1
        assert data["overall"]["pending"] == 0
        assert data["resume"]["applied"] == 1
        assert all(value == 0 for value in data["project"].values())

        assert (await post_event(anon, stray, "start")).status_code == 200
        after_stray_start = (await admin.get(SUMMARY, params={"days": 7})).json()["data"]
        assert after_stray_start["overall"]["start"] == 2
        assert after_stray_start["overall"]["submitted"] == 2
        assert after_stray_start["resume"]["submitted"] == 1
        assert after_stray_start["project"]["start"] == 1
        assert after_stray_start["project"]["submitted"] == 1
        assert after_stray_start["project"]["pending"] == 1
        assert after_stray_start["resume"]["start"] == 1


async def test_distinct_counts_failures_empty_and_days_cohort_filter(funnel_env):
    app, factory = funnel_env
    async with (
        client_for(app) as admin,
        client_for(app) as student,
        client_for(app) as anon,
    ):
        admin_user = await register_user(admin, "funnel-admin-3@example.com")
        await promote_admin(factory, admin_user["id"])
        await register_user(student, "funnel-student-3@example.com")

        success = uuid4()
        failure = uuid4()
        project = uuid4()
        unknown = uuid4()

        assert (await post_event(anon, success, "start")).status_code == 200
        assert (await post_event(student, success, "authenticated")).status_code == 200
        for step, kind in (
            ("submitted", "resume"), ("parsed", None), ("matched", None),
            ("report_ready", None), ("applied", None),
        ):
            assert (await post_event(student, success, step, kind=kind)).status_code == 200
        assert (await post_event(student, success, "applied")).status_code == 200

        assert (await post_event(anon, failure, "start")).status_code == 200
        assert (await post_event(student, failure, "authenticated")).status_code == 200
        failed = await post_event(student, failure, "submitted", kind="resume")
        assert failed.status_code == 200
        for step in (
            "upload_failed", "upload_failed", "parse_failed", "parse_failed", "empty"
        ):
            assert (await post_event(student, failure, step)).status_code == 200

        assert (await post_event(anon, project, "start")).status_code == 200
        for step, kind in (
            ("submitted", "project"), ("parsed", None), ("match_failed", None),
            ("match_failed", None), ("job_open", None),
        ):
            assert (await post_event(student, project, step, kind=kind)).status_code == 200

        assert (await post_event(anon, unknown, "start")).status_code == 200
        assert (await post_event(anon, unknown, "start")).status_code == 200

        data = (await admin.get(SUMMARY, params={"days": 7})).json()["data"]
        assert data["overall"] == {
            "pending": 0,
            "start": 4, "authenticated": 2, "submitted": 3, "parsed": 2,
            "upload_failed": 1, "parse_failed": 1, "matched": 1, "empty": 1,
            "match_failed": 1, "job_open": 1, "report_ready": 1, "applied": 1,
        }
        assert data["resume"] == {
            "pending": 0,
            "start": 2, "authenticated": 2, "submitted": 2, "parsed": 1,
            "upload_failed": 1, "parse_failed": 1, "matched": 1, "empty": 1,
            "match_failed": 0, "job_open": 0, "report_ready": 1, "applied": 1,
        }
        assert data["project"] == {
            "pending": 0,
            "start": 1, "authenticated": 0, "submitted": 1, "parsed": 1,
            "upload_failed": 0, "parse_failed": 0, "matched": 0, "empty": 0,
            "match_failed": 1, "job_open": 1, "report_ready": 0, "applied": 0,
        }

        async with factory() as session:
            row = await session.get(MatchingFunnelJourney, success)
            row.started_at = datetime.now(UTC) - timedelta(days=8)
            old_unknown = await session.get(MatchingFunnelJourney, unknown)
            old_unknown.started_at = datetime.now(UTC) - timedelta(days=31)
            await session.commit()

        # A duplicate start stays idempotent and never resets the cohort day.
        assert (await post_event(anon, unknown, "start")).status_code == 200
        async with factory() as session:
            old_unknown = await session.get(MatchingFunnelJourney, unknown)
            assert old_unknown.started_at is not None
            assert as_utc(old_unknown.started_at) < datetime.now(UTC) - timedelta(days=30)

        seven = (await admin.get(SUMMARY, params={"days": 7})).json()["data"]
        assert seven["overall"] == {
            "pending": 0,
            "start": 2, "authenticated": 1, "submitted": 2, "parsed": 1,
            "upload_failed": 1, "parse_failed": 1, "matched": 0, "empty": 1,
            "match_failed": 1, "job_open": 1, "report_ready": 0, "applied": 0,
        }
        assert seven["resume"]["start"] == 1
        assert seven["project"]["start"] == 1

        thirty = (await admin.get(SUMMARY, params={"days": 30})).json()["data"]
        assert thirty["overall"] == {
            "pending": 0,
            "start": 3, "authenticated": 2, "submitted": 3, "parsed": 2,
            "upload_failed": 1, "parse_failed": 1, "matched": 1, "empty": 1,
            "match_failed": 1, "job_open": 1, "report_ready": 1, "applied": 1,
        }
        assert thirty["resume"]["start"] == 2
        assert thirty["project"]["start"] == 1


def load_migration():
    path = (
        Path(__file__).resolve().parents[2]
        / "alembic" / "versions" / "0028_matching_funnel.py"
    )
    spec = importlib.util.spec_from_file_location("matching_funnel_0028", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_matching_funnel_migration_roundtrip_sqlite(tmp_path):
    module = load_migration()
    assert module.revision == "0028_matching_funnel"
    assert module.down_revision == "0027_hr_invitations"

    engine = sa.create_engine(f"sqlite:///{tmp_path / 'matching-funnel-migration.db'}")
    try:
        with engine.begin() as connection:
            with Operations.context(MigrationContext.configure(connection)):
                module.upgrade()
            inspector = sa.inspect(connection)
            assert "matching_funnel_journeys" in inspector.get_table_names()
            columns = {
                column["name"]: column
                for column in inspector.get_columns("matching_funnel_journeys")
            }
            assert set(columns) == {
                "journey_id", "started_at", "kind", *STEP_NAMES,
            }
            assert columns["journey_id"]["nullable"] is False
            assert columns["started_at"]["nullable"] is True
            assert columns["kind"]["nullable"] is True
            assert all(columns[step]["nullable"] is False for step in STEP_NAMES)
            indexes = {
                index["name"]
                for index in inspector.get_indexes("matching_funnel_journeys")
            }
            assert "ix_matching_funnel_started_at" in indexes

            journey_hex = uuid4().hex
            connection.exec_driver_sql(
                "INSERT INTO matching_funnel_journeys (journey_id) VALUES (?)",
                (journey_hex,),
            )
            with pytest.raises(IntegrityError), connection.begin_nested():
                connection.exec_driver_sql(
                    "INSERT INTO matching_funnel_journeys (journey_id) VALUES (?)",
                    (journey_hex,),
                )
            with pytest.raises(IntegrityError), connection.begin_nested():
                connection.exec_driver_sql(
                    "INSERT INTO matching_funnel_journeys (journey_id, kind) VALUES (?, ?)",
                    (uuid4().hex, "invalid"),
                )
            with Operations.context(MigrationContext.configure(connection)):
                with pytest.raises(RuntimeError, match="Preserve matching statistics"):
                    module.downgrade()
                assert connection.exec_driver_sql(
                    "SELECT journey_id FROM matching_funnel_journeys"
                ).scalar_one() == journey_hex
                connection.exec_driver_sql(
                    "DELETE FROM matching_funnel_journeys WHERE journey_id=?", (journey_hex,)
                )
                module.downgrade()
            assert (
                "matching_funnel_journeys"
                not in sa.inspect(connection).get_table_names()
            )
    finally:
        engine.dispose()
