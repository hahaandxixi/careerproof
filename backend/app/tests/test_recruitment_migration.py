"""Check both migration directions on a private in-memory database."""

import importlib.util
from pathlib import Path

import pytest
import sqlalchemy as sa

from alembic import command, context
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.operations import Operations
from alembic.script import ScriptDirectory

PREVIOUS = "0025_task_and_usage_indexes"
RETIRED = "0026_owner_recovery"
RECRUITMENT = "0026_recruitment"
INVITATIONS = "0027_hr_invitations"
FUNNEL = "0028_matching_funnel"


def migration_config() -> Config:
    config = Config()
    config.set_main_option("script_location", str(Path(__file__).resolve().parents[2] / "alembic"))
    return config


def test_legacy_applications_get_no_implicit_hr_access():
    path = Path(__file__).resolve().parents[2] / "alembic/versions/0026_recruitment.py"
    spec = importlib.util.spec_from_file_location("recruitment_migration", path)
    migration = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(migration)
    engine = sa.create_engine("sqlite://")
    with engine.begin() as conn, Operations.context(MigrationContext.configure(conn)):
        for name in ("users", "enterprises", "applications"):
            conn.exec_driver_sql(f"CREATE TABLE {name} (id CHAR(32) PRIMARY KEY)")
        conn.exec_driver_sql("INSERT INTO applications (id) VALUES ('historical')")
        migration.upgrade()
        assert conn.exec_driver_sql(
            "SELECT id, hr_enterprise_id, hr_archived_at FROM applications"
        ).one() == ("historical", None, None)
        assert sa.inspect(conn).has_table("hiring_rounds")
        migration.downgrade()
        assert not sa.inspect(conn).has_table("hiring_rounds")
        assert conn.exec_driver_sql("SELECT * FROM applications").one() == ("historical",)
    engine.dispose()


def test_legacy_marker_and_recruitment_are_on_one_path_from_base():
    scripts = ScriptDirectory.from_config(migration_config())
    assert scripts.get_heads() == ["0036_recruitment_decisions"]
    revisions = [script.revision for script in scripts.walk_revisions()]
    assert revisions[:13] == [
        "0036_recruitment_decisions",
        "0035_resume_version_requests",
        "0034_report_supplements",
        "0033_interview_assessments",
        "0032_enterprise_login_keys",
        "0031_department_claims",
        "0030_interview_requests",
        "0029_enterprise_roles",
        FUNNEL,
        INVITATIONS,
        RECRUITMENT,
        RETIRED,
        PREVIOUS,
    ]
    assert revisions[-1] == "0001_initial"
    assert all(not (r.is_branch_point or r.is_merge_point) for r in scripts.walk_revisions())


@pytest.fixture
def database(monkeypatch):
    # Use the real Alembic revision graph and version table, but never import the
    # deployment env.py, read its URL or open a connection to a configured database.
    # 0001 requires PostgreSQL vector extensions. Reproduce the relevant 0025
    # tables here and run the actual migrations from that boundary in SQLite.
    engine = sa.create_engine("sqlite://")
    try:
        with engine.begin() as conn:

            def local_env(_scripts):
                context.configure(connection=conn)
                with context.begin_transaction():
                    context.run_migrations()

            monkeypatch.setattr(ScriptDirectory, "run_env", local_env)
            conn.exec_driver_sql("PRAGMA foreign_keys=ON")
            assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
            for sql in (
                "CREATE TABLE users (id CHAR(32) PRIMARY KEY, role TEXT, "
                "version INTEGER NOT NULL DEFAULT 1)",
                "CREATE TABLE refresh_tokens (user_id CHAR(32), revoked_at DATETIME)",
                "CREATE TABLE enterprises (id CHAR(32) PRIMARY KEY)",
                "CREATE TABLE jobs (id CHAR(32) PRIMARY KEY)",
                "CREATE TABLE resume_versions (id CHAR(32) PRIMARY KEY, resume_id CHAR(32))",
                "CREATE TABLE enterprise_memberships (id CHAR(32) PRIMARY KEY, "
                "enterprise_id CHAR(32), "
                "user_id CHAR(32), role TEXT, is_active BOOLEAN, UNIQUE(enterprise_id, user_id))",
                "INSERT INTO enterprise_memberships VALUES ('m','company','owner','OWNER',1)",
                "CREATE TABLE applications (id CHAR(32) PRIMARY KEY, job_id TEXT NOT NULL, "
                "student_id TEXT NOT NULL, status TEXT NOT NULL, report_snapshot TEXT NOT NULL, "
                "version INTEGER NOT NULL, reply_text TEXT, consent_at TEXT)",
                "CREATE UNIQUE INDEX uq_applications_active_job_student "
                "ON applications(job_id, student_id) WHERE status != 'withdrawn'",
                "CREATE TABLE application_events (id CHAR(32) PRIMARY KEY, "
                "application_id CHAR(32) REFERENCES applications(id) ON DELETE CASCADE, "
                "detail TEXT NOT NULL)",
                "CREATE TABLE notifications (id CHAR(32) PRIMARY KEY, "
                "event_id CHAR(32) REFERENCES application_events(id) ON DELETE CASCADE)",
                "INSERT INTO users (id, role) VALUES "
                "('owner','ENTERPRISE'), ('reviewer','ENTERPRISE'), ('student','STUDENT')",
                "INSERT INTO refresh_tokens (user_id) VALUES ('owner'), ('student')",
                "INSERT INTO enterprises VALUES ('company')",
                "INSERT INTO applications VALUES "
                "('past','j','s','withdrawn','{\"items\":[]}',4,NULL,'2026-10-08'),"
                "('current','j','s','replied','{\"items\":[1]}',3,'saved reply','2026-10-09')",
                "INSERT INTO application_events VALUES "
                "('e1','past','withdrawn'),('e2','current','replied')",
                "INSERT INTO notifications VALUES ('n1','e1'),('n2','e2')",
            ):
                conn.exec_driver_sql(sql)
            yield conn
    finally:
        engine.dispose()


def legacy_records(conn):
    return {
        "applications": conn.exec_driver_sql(
            "SELECT id,job_id,student_id,status,report_snapshot,version,reply_text,consent_at "
            "FROM applications ORDER BY id"
        ).all(),
        "events": conn.exec_driver_sql("SELECT * FROM application_events ORDER BY id").all(),
        "notifications": conn.exec_driver_sql("SELECT * FROM notifications ORDER BY id").all(),
        "owner_recoveries": (
            conn.exec_driver_sql("SELECT * FROM owner_recoveries ORDER BY id").all()
            if sa.inspect(conn).has_table("owner_recoveries")
            else None
        ),
    }


@pytest.mark.parametrize(
    ("start", "legacy_table"),
    [(PREVIOUS, False), (RETIRED, True), (RETIRED, False), (PREVIOUS, True)],
)
def test_upgrade_from_legacy_or_new_installation_preserves_records(database, start, legacy_table):
    conn = database
    config = migration_config()
    if legacy_table:
        # Opaque legacy data belongs to the old schema. No recovery feature is needed.
        conn.exec_driver_sql(
            "CREATE TABLE owner_recoveries (id CHAR(32) PRIMARY KEY, "
            "enterprise_id CHAR(32) REFERENCES enterprises(id) ON DELETE CASCADE, "
            "owner_id CHAR(32) REFERENCES users(id) ON DELETE CASCADE, "
            "verified_by CHAR(32) REFERENCES users(id) ON DELETE CASCADE, "
            "reference TEXT UNIQUE NOT NULL)"
        )
        conn.exec_driver_sql(
            "INSERT INTO owner_recoveries VALUES ('case','company','owner','reviewer','original')"
        )
    command.stamp(config, start)
    current = MigrationContext.configure(conn).get_current_revision
    assert current() == start
    before = legacy_records(conn)
    command.upgrade(config, "head")
    assert current() == "0036_recruitment_decisions"
    assert sa.inspect(conn).has_table("report_supplements")
    assert conn.exec_driver_sql(
        "SELECT id, version FROM users ORDER BY id"
    ).all() == [("owner", 2), ("reviewer", 2), ("student", 1)]
    assert conn.exec_driver_sql(
        "SELECT user_id FROM refresh_tokens WHERE revoked_at IS NULL"
    ).scalars().all() == ["student"]
    assert conn.exec_driver_sql("SELECT role, department_id FROM enterprise_memberships").all() == [
        ("OWNER", None)
    ]
    assert (
        conn.exec_driver_sql("SELECT assigned_reviewer_id, assigned_hr_id FROM applications").all()
        == [(None, None)] * 2
    )
    assert conn.exec_driver_sql("SELECT count(*) FROM matching_funnel_journeys").scalar() == 0
    assert conn.exec_driver_sql("SELECT count(*) FROM hr_invitations").scalar() == 0
    assert legacy_records(conn) == before
    assert conn.exec_driver_sql(
        "SELECT hr_enterprise_id,hr_archived_at FROM applications"
    ).all() == [(None, None), (None, None)]
    assert conn.exec_driver_sql("SELECT count(*) FROM hiring_rounds").scalar() == 0
    assert conn.exec_driver_sql("PRAGMA foreign_key_check").all() == []
    assert any(
        fk[2:5] == ("enterprises", "hr_enterprise_id", "id") and fk[6] == "SET NULL"
        for fk in conn.exec_driver_sql("PRAGMA foreign_key_list('applications')")
    )
    assert {i["name"] for i in sa.inspect(conn).get_indexes("applications")} >= {
        "uq_applications_active_job_student",
        "ix_applications_hr_enterprise_id",
    }
    with pytest.raises(sa.exc.IntegrityError), conn.begin_nested():
        conn.exec_driver_sql("UPDATE applications SET hr_enterprise_id='not-an-employer'")
    assert conn.exec_driver_sql("PRAGMA foreign_keys").scalar() == 1
    # Rerunning at head must not recreate tables or grants.
    command.upgrade(config, "head")
    command.downgrade(config, PREVIOUS)
    assert current() == PREVIOUS
    assert not sa.inspect(conn).has_table("matching_funnel_journeys")
    assert not sa.inspect(conn).has_table("hr_invitations")
    assert not sa.inspect(conn).has_table("hiring_rounds")
    assert all(
        not c["name"].startswith("hr_") for c in sa.inspect(conn).get_columns("applications")
    )
    assert legacy_records(conn) == before
    command.upgrade(config, "head")
    assert current() == "0036_recruitment_decisions"
    assert legacy_records(conn) == before


@pytest.mark.parametrize(
    "insert",
    [
        "UPDATE applications SET hr_enterprise_id='company' WHERE id='current'",
        "UPDATE applications SET hr_archived_at='2026-10-25' WHERE id='current'",
        "INSERT INTO hiring_rounds (id,created_at,updated_at,application_id,enterprise_id,"
        "round_number,starts_at,location,status) VALUES ('r','2026-10-10','2026-10-11',"
        "'current','company',1,'2026-10-15','Room A','cancelled')",
    ],
    ids=["hr-grant", "archive", "cancelled-interview"],
)
def test_downgrade_refuses_to_discard_recruitment_history(database, insert):
    config = migration_config()
    command.stamp(config, PREVIOUS)
    command.upgrade(config, RECRUITMENT)
    database.exec_driver_sql(insert)
    applications = "SELECT * FROM applications ORDER BY id"
    rounds = "SELECT * FROM hiring_rounds"
    before = [database.exec_driver_sql(query).all() for query in (applications, rounds)]
    with pytest.raises(RuntimeError, match="preserve recruitment history"):
        command.downgrade(config, PREVIOUS)
    assert MigrationContext.configure(database).get_current_revision() == RECRUITMENT
    assert [database.exec_driver_sql(query).all() for query in (applications, rounds)] == before


def test_upgrading_recruitment_to_invitations_preserves_grants_and_blocks_lossy_downgrade(database):
    config = migration_config()
    command.stamp(config, RETIRED)
    command.upgrade(config, RECRUITMENT)
    database.exec_driver_sql(
        "UPDATE applications SET hr_enterprise_id='company' WHERE id='current'"
    )
    query = (
        "SELECT id,job_id,student_id,status,report_snapshot,version,reply_text,consent_at,"
        "hr_enterprise_id,hr_archived_at FROM applications ORDER BY id"
    )
    applications = database.exec_driver_sql(query).all()
    command.upgrade(config, "head")
    revision = MigrationContext.configure(database).get_current_revision()
    assert revision == "0036_recruitment_decisions"
    assert database.exec_driver_sql(query).all() == applications
    database.exec_driver_sql(
        "INSERT INTO hr_invitations "
        "(id,created_at,updated_at,enterprise_id,inviter_id,user_id,status,expires_at) "
        "VALUES ('i','2026-11-05','2026-11-05','company','owner','reviewer','pending','2026-11-07')"
    )
    invitation_rows = (
        "SELECT id,created_at,updated_at,enterprise_id,inviter_id,user_id,status,expires_at "
        "FROM hr_invitations"
    )
    invitations = database.exec_driver_sql(invitation_rows).all()
    command.downgrade(config, INVITATIONS)
    assert (
        database.exec_driver_sql(
            invitation_rows
        ).all()
        == invitations
    )
    with pytest.raises(RuntimeError, match="Preserve invitation history"):
        command.downgrade(config, PREVIOUS)
    assert MigrationContext.configure(database).get_current_revision() == INVITATIONS
    assert (
        database.exec_driver_sql(
            invitation_rows
        ).all()
        == invitations
    )
    assert database.exec_driver_sql(query).all() == applications



@pytest.mark.parametrize("column", ["review_decision", "result_message"])
def test_cannot_lose_feedback(database, column):
    config = migration_config()
    command.stamp(config, PREVIOUS)
    command.upgrade(config, "head")
    database.exec_driver_sql(f"UPDATE applications SET {column}='passed' WHERE id='current'")
    with pytest.raises(RuntimeError, match="招聘意见或结果留言"):
        command.downgrade(config, "0035_resume_version_requests")
    assert database.exec_driver_sql(
        f"SELECT {column} FROM applications WHERE id='current'"
    ).scalar() == "passed"


def test_cannot_lose_dual_assessments(database):
    config = migration_config()
    command.stamp(config, PREVIOUS)
    command.upgrade(config, "head")
    database.exec_driver_sql(
        "INSERT INTO hiring_rounds (id,created_at,updated_at,application_id,enterprise_id,"
        "round_number,starts_at,location,status,assessments) VALUES ('r','2026-10-10','2026-10-11',"
        "'current','company',1,'2026-10-15','Room A','draft','{}')"
    )
    with pytest.raises(RuntimeError, match="双评数据"):
        command.downgrade(config, "0032_enterprise_login_keys")
    assert database.exec_driver_sql("SELECT assessments FROM hiring_rounds").scalar() == "{}"
