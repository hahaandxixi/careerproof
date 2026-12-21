"""0029/0030 synthetic PostgreSQL upgrades keep the populated 0028 workspace intact.

The fixture mirrors test_ai_request_attempt_migration: gated on an explicitly
selected postgresql+asyncpg URL, it creates its own randomly named cp_test_*
schema, verifies current_schema() before seeding and only ever drops that
generated schema. The revisions are loaded from their files and run with
Operations.context on the schema-local connection: no env.py, no version table
and no configured deployment database is ever read or written. Only the tables
that 0029/0030 touch are reproduced at the 0028 boundary;
applications.student_id carries no foreign key because 0001 points it at
student_profiles, which is outside the surface under test.
"""

import importlib.util
import os
import re
from pathlib import Path
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import create_async_engine

from alembic.migration import MigrationContext
from alembic.operations import Operations

LEGACY_MEMBERSHIP_UQ = "enterprise_memberships_enterprise_id_user_id_key"
MEMBERSHIP_ACTIVE_UQ = "uq_enterprise_membership_active_role"
LEGACY_PENDING_INDEX = "uq_hr_invitation_pending"
PENDING_ROLE_INDEX = "uq_hr_invitation_pending_role"
CODE_INDEX = "ix_enterprises_code"
STAMP = "2026-12-01 09:00:00+00"

WORKSPACE_QUERIES = {
    "enterprises": (
        "SELECT id, created_at, updated_at, version, name, description, is_verified "
        "FROM enterprises ORDER BY id"
    ),
    "memberships": (
        "SELECT enterprise_id, user_id, role::text, is_active "
        "FROM enterprise_memberships ORDER BY enterprise_id, user_id"
    ),
    "invitations": (
        "SELECT enterprise_id, inviter_id, user_id, status, expires_at "
        "FROM hr_invitations ORDER BY id"
    ),
    "jobs": (
        "SELECT id, enterprise_id, created_by, title, company_name, description, status, version "
        "FROM jobs ORDER BY id"
    ),
    "applications": (
        "SELECT id, job_id, student_id, status, version, report_snapshot, reply_text, "
        "consent_at, hr_enterprise_id, hr_archived_at FROM applications ORDER BY id"
    ),
    "hiring_rounds": (
        "SELECT application_id, enterprise_id, round_number, starts_at, location, status, "
        "scores, assessed_by FROM hiring_rounds ORDER BY application_id"
    ),
}

CREATE_0028_TABLES = (
    "CREATE TYPE membership_role AS ENUM ('OWNER', 'HR', 'REVIEWER')",
    "CREATE TYPE user_role AS ENUM ('STUDENT', 'ENTERPRISE', 'ADMIN')",
    """CREATE TABLE users (
        id UUID PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        version INTEGER NOT NULL,
        email VARCHAR(320) NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        display_name VARCHAR(100) NOT NULL,
        role user_role NOT NULL,
        is_active BOOLEAN NOT NULL)""",
    """CREATE TABLE enterprises (
        id UUID PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        version INTEGER NOT NULL,
        name VARCHAR(200) NOT NULL,
        description VARCHAR(2000) NOT NULL,
        is_verified BOOLEAN NOT NULL)""",
    """CREATE TABLE enterprise_memberships (
        id UUID PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        enterprise_id UUID NOT NULL REFERENCES enterprises(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role membership_role NOT NULL,
        is_active BOOLEAN NOT NULL,
        CONSTRAINT enterprise_memberships_enterprise_id_user_id_key
            UNIQUE (enterprise_id, user_id))""",
    """CREATE TABLE hr_invitations (
        id UUID PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        enterprise_id UUID NOT NULL REFERENCES enterprises(id) ON DELETE CASCADE,
        inviter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status VARCHAR(16) NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL)""",
    "CREATE UNIQUE INDEX uq_hr_invitation_pending ON hr_invitations (enterprise_id, user_id) "
    "WHERE status = 'pending'",
    """CREATE TABLE jobs (
        id UUID PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        version INTEGER NOT NULL,
        enterprise_id UUID REFERENCES enterprises(id) ON DELETE SET NULL,
        created_by UUID NOT NULL REFERENCES users(id),
        title VARCHAR(200) NOT NULL,
        company_name VARCHAR(200) NOT NULL,
        description TEXT NOT NULL,
        status VARCHAR(30) NOT NULL)""",
    """CREATE TABLE applications (
        id UUID PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        version INTEGER NOT NULL,
        job_id UUID NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        student_id UUID NOT NULL,
        status VARCHAR(30) NOT NULL,
        report_snapshot JSON NOT NULL,
        reply_text TEXT,
        consent_at TIMESTAMPTZ,
        hr_enterprise_id UUID REFERENCES enterprises(id) ON DELETE SET NULL,
        hr_archived_at TIMESTAMPTZ)""",
    "CREATE UNIQUE INDEX uq_applications_active_job_student ON applications (job_id, student_id) "
    "WHERE status <> 'withdrawn'",
    "CREATE INDEX ix_applications_hr_enterprise_id ON applications (hr_enterprise_id)",
    """CREATE TABLE hiring_rounds (
        id UUID PRIMARY KEY,
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        application_id UUID NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
        enterprise_id UUID NOT NULL REFERENCES enterprises(id) ON DELETE CASCADE,
        round_number INTEGER NOT NULL CHECK (round_number > 0),
        starts_at TIMESTAMPTZ NOT NULL,
        location VARCHAR(120) NOT NULL,
        status VARCHAR(16) NOT NULL
            CHECK (status IN ('pending', 'draft', 'submitted', 'cancelled')),
        scores JSON,
        assessed_by UUID REFERENCES users(id) ON DELETE SET NULL)""",
)


def migration(name):
    path = Path(__file__).resolve().parents[2] / "alembic" / "versions" / name
    spec = importlib.util.spec_from_file_location(name.removesuffix(".py"), path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def run_migration(module, direction):
    def execute(sync):
        with Operations.context(MigrationContext.configure(sync)):
            getattr(module, direction)()

    return execute


@pytest.fixture
async def workspace_pg():
    database_url = os.environ.get("CAREERPROOF_TEST_DATABASE_URL")
    if not database_url:
        pytest.skip("Requires explicit PostgreSQL cp_test schema")
    if not database_url.startswith("postgresql+asyncpg://"):
        raise ValueError("The integration database must use postgresql+asyncpg")
    schema_name = f"cp_test_{uuid4().hex}"
    assert re.fullmatch(r"cp_test_[0-9a-f]{32}", schema_name)
    engine = create_async_engine(
        database_url,
        connect_args={"server_settings": {"search_path": f"{schema_name},public"}},
    )
    schema_created = False
    try:
        async with engine.begin() as connection:
            created = await connection.scalar(text(
                "SELECT 1 FROM information_schema.schemata WHERE schema_name=:name"
            ), {"name": schema_name})
            if created:
                raise RuntimeError(f"Random cp_test schema {schema_name} already exists")
            await connection.execute(text(f'CREATE SCHEMA "{schema_name}"'))
        schema_created = True
        async with engine.begin() as connection:
            schema = await connection.scalar(text("SELECT current_schema()"))
            assert schema == schema_name, f"current_schema fell back to {schema!r}"
            assert schema != "public"
        yield engine, schema_name
    finally:
        if schema_created:
            assert re.fullmatch(r"cp_test_[0-9a-f]{32}", schema_name)
            async with engine.begin() as connection:
                await connection.execute(text(f'DROP SCHEMA "{schema_name}" CASCADE'))
        await engine.dispose()


async def build_0028_workspace(connection):
    """Create the 0028-boundary tables that 0029/0030 touch and populate one workspace."""
    for statement in CREATE_0028_TABLES:
        await connection.exec_driver_sql(statement)
    ids = {
        "owner": uuid4(),
        "owner2": uuid4(),
        "hr": uuid4(),
        "candidate": uuid4(),
        "student": uuid4(),
        "company": uuid4(),
        "company_b": uuid4(),
        "job": uuid4(),
        "application": uuid4(),
        "round": uuid4(),
        "invitation": uuid4(),
    }
    for statement in (
        f"INSERT INTO users (id, created_at, updated_at, version, email, password_hash, "
        f"display_name, role, is_active) VALUES "
        f"('{ids['owner']}', '{STAMP}', '{STAMP}', 1, 'owner-a@example.com', 'hash-a', "
        f"'甲企业主', 'ENTERPRISE', true), "
        f"('{ids['owner2']}', '{STAMP}', '{STAMP}', 1, 'owner-b@example.com', 'hash-b', "
        f"'乙企业主', 'ENTERPRISE', true), "
        f"('{ids['hr']}', '{STAMP}', '{STAMP}', 1, 'hr-a@example.com', 'hash-c', "
        f"'甲招聘专员', 'ENTERPRISE', true), "
        f"('{ids['candidate']}', '{STAMP}', '{STAMP}', 1, 'hr-next@example.com', 'hash-d', "
        f"'待邀招聘', 'ENTERPRISE', true), "
        f"('{ids['student']}', '{STAMP}', '{STAMP}', 1, 'student@example.com', 'hash-e', "
        f"'模拟学生', 'STUDENT', true)",
        f"INSERT INTO enterprises (id, created_at, updated_at, version, name, description, "
        f"is_verified) VALUES "
        f"('{ids['company']}', '{STAMP}', '{STAMP}', 3, '证明科技甲', '模拟企业甲', true), "
        f"('{ids['company_b']}', '{STAMP}', '{STAMP}', 1, '证明科技乙', '模拟企业乙', false)",
        f"INSERT INTO enterprise_memberships (id, created_at, updated_at, enterprise_id, "
        f"user_id, role, is_active) VALUES "
        f"('{uuid4()}', '{STAMP}', '{STAMP}', '{ids['company']}', '{ids['owner']}', "
        f"'OWNER', true), "
        f"('{uuid4()}', '{STAMP}', '{STAMP}', '{ids['company']}', '{ids['hr']}', 'HR', true), "
        f"('{uuid4()}', '{STAMP}', '{STAMP}', '{ids['company_b']}', '{ids['owner2']}', "
        f"'OWNER', true)",
        f"INSERT INTO hr_invitations (id, created_at, updated_at, enterprise_id, inviter_id, "
        f"user_id, status, expires_at) VALUES ('{ids['invitation']}', '{STAMP}', '{STAMP}', "
        f"'{ids['company']}', '{ids['owner']}', '{ids['candidate']}', 'pending', "
        f"'2026-12-26 00:00:00+00')",
        f"INSERT INTO jobs (id, created_at, updated_at, version, enterprise_id, created_by, "
        f"title, company_name, description, status) VALUES ('{ids['job']}', '{STAMP}', "
        f"'{STAMP}', 7, '{ids['company']}', '{ids['owner']}', '订单系统工程师', '证明科技甲', "
        f"'维护仓储订单系统', 'open')",
        f"INSERT INTO applications (id, created_at, updated_at, version, job_id, student_id, "
        f"status, report_snapshot, reply_text, consent_at, hr_enterprise_id, hr_archived_at) "
        f"VALUES ('{ids['application']}', '{STAMP}', '{STAMP}', 2, '{ids['job']}', "
        f"'{ids['student']}', 'replied', '{{\"items\":[1]}}', '请提前十分钟到场', "
        f"'2026-12-02 10:00:00+00', '{ids['company']}', NULL)",
        f"INSERT INTO hiring_rounds (id, created_at, updated_at, application_id, enterprise_id, "
        f"round_number, starts_at, location, status, scores, assessed_by) VALUES "
        f"('{ids['round']}', '{STAMP}', '{STAMP}', '{ids['application']}', '{ids['company']}', "
        f"1, '2026-12-18 14:00:00+00', '线上会议室A', 'submitted', '{{\"communication\":4}}', "
        f"'{ids['hr']}')",
    ):
        await connection.exec_driver_sql(statement)
    return ids


async def workspace_rows(connection):
    return {
        name: [tuple(row) for row in (await connection.exec_driver_sql(sql)).fetchall()]
        for name, sql in WORKSPACE_QUERIES.items()
    }


async def index_names(connection, schema_name, table):
    result = await connection.execute(
        text("SELECT indexname FROM pg_indexes WHERE schemaname = :schema AND tablename = :table"),
        {"schema": schema_name, "table": table},
    )
    return {row[0] for row in result}


async def column_names(connection, schema_name, table):
    result = await connection.execute(
        text(
            "SELECT column_name FROM information_schema.columns "
            "WHERE table_schema = :schema AND table_name = :table"
        ),
        {"schema": schema_name, "table": table},
    )
    return {row[0] for row in result}


async def table_names(connection, schema_name):
    result = await connection.execute(
        text("SELECT table_name FROM information_schema.tables WHERE table_schema = :schema"),
        {"schema": schema_name},
    )
    return {row[0] for row in result}


async def constraint_exists(connection, schema_name, table, name):
    result = await connection.execute(
        text(
            "SELECT 1 FROM information_schema.table_constraints "
            "WHERE table_schema = :schema AND table_name = :table "
            "AND constraint_name = :name"
        ),
        {"schema": schema_name, "table": table, "name": name},
    )
    return result.scalar() == 1


async def test_pg_0029_upgrade_assigns_unique_codes_without_touching_roles(workspace_pg):
    engine, schema_name = workspace_pg
    upgrade_0029 = run_migration(migration("0029_enterprise_roles.py"), "upgrade")
    async with engine.connect() as connection:
        ids = await build_0028_workspace(connection)
        before = await workspace_rows(connection)

        await connection.run_sync(upgrade_0029)

        codes = [
            row[0]
            for row in (
                await connection.exec_driver_sql("SELECT code FROM enterprises ORDER BY id")
            ).fetchall()
        ]
        assert len(codes) == 2 and len(set(codes)) == 2
        assert all(re.fullmatch(r"[A-Z0-9]{8}", code) for code in codes)
        assert CODE_INDEX in await index_names(connection, schema_name, "enterprises")
        with pytest.raises(IntegrityError):
            async with connection.begin_nested():
                await connection.exec_driver_sql(
                    f"UPDATE enterprises SET code=(SELECT code FROM enterprises "
                    f"WHERE id='{ids['company']}') WHERE id='{ids['company_b']}'"
                )
        # The nested transaction already rolled back the conflicting write.
        assert await workspace_rows(connection) == before
        assert not await constraint_exists(
            connection, schema_name, "enterprise_memberships", LEGACY_MEMBERSHIP_UQ
        )
        assert MEMBERSHIP_ACTIVE_UQ in await index_names(
            connection, schema_name, "enterprise_memberships"
        )
        # One account can now hold several roles in separate rows; the owner row stays untouched.
        await connection.exec_driver_sql(
            f"INSERT INTO enterprise_memberships (id, created_at, updated_at, enterprise_id, "
            f"user_id, role, is_active) VALUES ('{uuid4()}', '{STAMP}', '{STAMP}', "
            f"'{ids['company']}', '{ids['hr']}', 'REVIEWER', true)"
        )
        assert [
            tuple(row)
            for row in (
                await connection.exec_driver_sql(
                    f"SELECT role::text FROM enterprise_memberships "
                    f"WHERE enterprise_id='{ids['company']}' AND user_id='{ids['hr']}' "
                    f"ORDER BY role::text"
                )
            ).fetchall()
        ] == [("HR",), ("REVIEWER",)]

        assert [
            tuple(row)
            for row in (
                await connection.exec_driver_sql("SELECT role::text FROM hr_invitations")
            ).fetchall()
        ] == [("HR",)]
        assert PENDING_ROLE_INDEX in await index_names(connection, schema_name, "hr_invitations")
        assert LEGACY_PENDING_INDEX not in await index_names(
            connection, schema_name, "hr_invitations"
        )


async def test_pg_0029_downgrade_refuses_role_loss_then_restores_legacy_shape(workspace_pg):
    engine, schema_name = workspace_pg
    module = migration("0029_enterprise_roles.py")
    async with engine.connect() as connection:
        ids = await build_0028_workspace(connection)
        before = await workspace_rows(connection)
        await connection.run_sync(run_migration(module, "upgrade"))

        # A second role row for one account cannot collapse into the single-role schema.
        await connection.exec_driver_sql(
            f"INSERT INTO enterprise_memberships (id, created_at, updated_at, enterprise_id, "
            f"user_id, role, is_active) VALUES ('{uuid4()}', '{STAMP}', '{STAMP}', "
            f"'{ids['company']}', '{ids['hr']}', 'REVIEWER', true)"
        )
        with pytest.raises(RuntimeError, match="Preserve enterprise roles"):
            await connection.run_sync(run_migration(module, "downgrade"))
        assert "code" in await column_names(connection, schema_name, "enterprises")
        assert MEMBERSHIP_ACTIVE_UQ in await index_names(
            connection, schema_name, "enterprise_memberships"
        )
        await connection.exec_driver_sql(
            f"DELETE FROM enterprise_memberships WHERE user_id='{ids['hr']}' "
            f"AND role = 'REVIEWER'"
        )

        await connection.exec_driver_sql("UPDATE hr_invitations SET role = 'REVIEWER'")
        with pytest.raises(RuntimeError, match="non-HR invitations"):
            await connection.run_sync(run_migration(module, "downgrade"))
        await connection.exec_driver_sql("UPDATE hr_invitations SET role = 'HR'")

        # Duplicate pending invitations are unreachable while the role-era index holds, so
        # simulate an anomalously upgraded database without it.
        duplicate = uuid4()
        await connection.exec_driver_sql(f"DROP INDEX {PENDING_ROLE_INDEX}")
        await connection.exec_driver_sql(
            f"INSERT INTO hr_invitations (id, created_at, updated_at, enterprise_id, "
            f"inviter_id, user_id, role, status, expires_at) VALUES ('{duplicate}', '{STAMP}', "
            f"'{STAMP}', '{ids['company']}', '{ids['owner']}', '{ids['candidate']}', 'HR', "
            f"'pending', '2026-12-28 00:00:00+00')"
        )
        with pytest.raises(RuntimeError, match="multiple pending role invitations"):
            await connection.run_sync(run_migration(module, "downgrade"))
        await connection.exec_driver_sql(f"DELETE FROM hr_invitations WHERE id='{duplicate}'")
        await connection.exec_driver_sql(
            f"CREATE UNIQUE INDEX {PENDING_ROLE_INDEX} ON hr_invitations "
            "(enterprise_id, user_id, role) WHERE status = 'pending'"
        )

        await connection.run_sync(run_migration(module, "downgrade"))
        assert await workspace_rows(connection) == before
        assert "code" not in await column_names(connection, schema_name, "enterprises")
        assert CODE_INDEX not in await index_names(connection, schema_name, "enterprises")
        assert "role" not in await column_names(connection, schema_name, "hr_invitations")
        assert PENDING_ROLE_INDEX not in await index_names(
            connection, schema_name, "hr_invitations"
        )
        assert LEGACY_PENDING_INDEX in await index_names(
            connection, schema_name, "hr_invitations"
        )
        assert MEMBERSHIP_ACTIVE_UQ not in await index_names(
            connection, schema_name, "enterprise_memberships"
        )
        assert await constraint_exists(
            connection, schema_name, "enterprise_memberships", LEGACY_MEMBERSHIP_UQ
        )
        # The restored single-role constraint actually refuses a second role row.
        with pytest.raises(IntegrityError):
            async with connection.begin_nested():
                await connection.exec_driver_sql(
                    f"INSERT INTO enterprise_memberships (id, created_at, updated_at, "
                    f"enterprise_id, user_id, role, is_active) VALUES ('{uuid4()}', '{STAMP}', "
                    f"'{STAMP}', '{ids['company']}', '{ids['hr']}', 'REVIEWER', true)"
                )
        await connection.rollback()


async def test_pg_0030_scheduling_defaults_then_refuses_lossy_downgrade(workspace_pg):
    engine, schema_name = workspace_pg
    module_0029 = migration("0029_enterprise_roles.py")
    module_0030 = migration("0030_interview_requests.py")
    async with engine.connect() as connection:
        ids = await build_0028_workspace(connection)
        before = await workspace_rows(connection)
        await connection.run_sync(run_migration(module_0029, "upgrade"))
        await connection.run_sync(run_migration(module_0030, "upgrade"))

        # Old 0028 jobs and applications carry no new assignment; the existing round keeps
        # its values and only gains the scheduling defaults.
        assert [
            tuple(row)
            for row in (await connection.exec_driver_sql("SELECT reviewer_id, hr_id FROM jobs"))
        ] == [(None, None)]
        assert [
            tuple(row)
            for row in (
                await connection.exec_driver_sql("SELECT assigned_hr_id FROM applications")
            )
        ] == [(None,)]
        assert "ix_applications_assigned_hr_id" in await index_names(
            connection, schema_name, "applications"
        )
        for table, name in (
            ("jobs", "fk_jobs_reviewer"),
            ("jobs", "fk_jobs_hr"),
            ("applications", "fk_applications_assigned_hr"),
            ("hiring_rounds", "fk_hiring_rounds_interviewer"),
        ):
            assert await constraint_exists(connection, schema_name, table, name)
        assert [
            tuple(row)
            for row in (
                await connection.exec_driver_sql(
                    "SELECT duration_min, format, interviewer_id FROM hiring_rounds"
                )
            )
        ] == [(60, "onsite", None)]
        assert {"scheduling_requests", "scheduling_request_events"} <= await table_names(
            connection, schema_name
        )
        assert "uq_scheduling_request_active_round" in await index_names(
            connection, schema_name, "scheduling_requests"
        )
        assert await workspace_rows(connection) == before

        # Every loss the downgrade cannot represent must refuse it in place.
        request_id = uuid4()
        await connection.exec_driver_sql(
            f"INSERT INTO scheduling_requests (id, created_at, updated_at, version, "
            f"application_id, enterprise_id, round_number, status, created_by, interviewer_id) "
            f"VALUES ('{request_id}', '{STAMP}', '{STAMP}', 1, '{ids['application']}', "
            f"'{ids['company']}', 2, 'queued', '{ids['owner']}', '{ids['hr']}')"
        )
        with pytest.raises(RuntimeError, match="preserve scheduling history"):
            await connection.run_sync(run_migration(module_0030, "downgrade"))
        await connection.exec_driver_sql(
            f"DELETE FROM scheduling_requests WHERE id='{request_id}'"
        )

        for statement, cleanup in (
            (
                f"UPDATE jobs SET hr_id='{ids['hr']}' WHERE id='{ids['job']}'",
                f"UPDATE jobs SET hr_id=NULL WHERE id='{ids['job']}'",
            ),
            (
                f"UPDATE applications SET assigned_hr_id='{ids['hr']}' "
                f"WHERE id='{ids['application']}'",
                f"UPDATE applications SET assigned_hr_id=NULL WHERE id='{ids['application']}'",
            ),
            (
                f"UPDATE hiring_rounds SET duration_min=90 WHERE id='{ids['round']}'",
                f"UPDATE hiring_rounds SET duration_min=60 WHERE id='{ids['round']}'",
            ),
        ):
            await connection.exec_driver_sql(statement)
            with pytest.raises(RuntimeError, match="preserve scheduling history"):
                await connection.run_sync(run_migration(module_0030, "downgrade"))
            await connection.exec_driver_sql(cleanup)

        await connection.run_sync(run_migration(module_0030, "downgrade"))
        tables = await table_names(connection, schema_name)
        assert tables.isdisjoint({"scheduling_requests", "scheduling_request_events"})
        for table, gone in (
            ("jobs", {"reviewer_id", "hr_id"}),
            ("applications", {"assigned_hr_id"}),
            ("hiring_rounds", {"duration_min", "format", "interviewer_id"}),
        ):
            assert not gone & await column_names(connection, schema_name, table)
        assert "ix_applications_assigned_hr_id" not in await index_names(
            connection, schema_name, "applications"
        )
        assert await workspace_rows(connection) == before

        # The workspace is back to one role per account, so 0029 still downgrades cleanly.
        await connection.run_sync(run_migration(module_0029, "downgrade"))
        assert await workspace_rows(connection) == before
        assert "code" not in await column_names(connection, schema_name, "enterprises")
        assert await constraint_exists(
            connection, schema_name, "enterprise_memberships", LEGACY_MEMBERSHIP_UQ
        )
        assert LEGACY_PENDING_INDEX in await index_names(
            connection, schema_name, "hr_invitations"
        )
