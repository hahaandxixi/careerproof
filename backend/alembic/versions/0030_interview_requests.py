"""Interview scheduling requests, events and HR assignment fields."""

import sqlalchemy as sa

from alembic import op

revision = "0030_interview_requests"
down_revision = "0029_enterprise_roles"
branch_labels = None
depends_on = None

ACTIVE_STATUSES = (
    "status IN ('queued', 'claimed', 'needs_update', 'invited', "
    "'confirmed', 'reschedule')"
)
ALL_STATUSES = (
    "status IN ('queued', 'claimed', 'needs_update', 'invited', "
    "'confirmed', 'reschedule', 'cancelled', 'revoked', 'completed')"
)


def _add_nullable_fk(table: str, column: str, constraint: str, target: str) -> None:
    if op.get_bind().dialect.name == "sqlite":
        parent, key = target.split(".")
        op.execute(
            f"ALTER TABLE {table} ADD COLUMN {column} CHAR(32) "
            f"CONSTRAINT {constraint} REFERENCES {parent}({key}) ON DELETE SET NULL"
        )
    else:
        op.add_column(
            table,
            sa.Column(
                column,
                sa.Uuid(),
                sa.ForeignKey(target, name=constraint, ondelete="SET NULL"),
                nullable=True,
            ),
        )


def upgrade() -> None:
    _add_nullable_fk("jobs", "reviewer_id", "fk_jobs_reviewer", "users.id")
    _add_nullable_fk("jobs", "hr_id", "fk_jobs_hr", "users.id")
    _add_nullable_fk(
        "applications", "assigned_hr_id", "fk_applications_assigned_hr", "users.id"
    )
    op.create_index("ix_applications_assigned_hr_id", "applications", ["assigned_hr_id"])
    op.add_column(
        "hiring_rounds",
        sa.Column("duration_min", sa.Integer(), nullable=False, server_default="60"),
    )
    op.add_column(
        "hiring_rounds",
        sa.Column("format", sa.String(16), nullable=False, server_default="onsite"),
    )
    _add_nullable_fk(
        "hiring_rounds", "interviewer_id", "fk_hiring_rounds_interviewer", "users.id"
    )

    op.create_table(
        "scheduling_requests",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("version", sa.Integer(), nullable=False),
        sa.Column(
            "application_id",
            sa.Uuid(),
            sa.ForeignKey("applications.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "enterprise_id",
            sa.Uuid(),
            sa.ForeignKey("enterprises.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("round_number", sa.Integer(), nullable=False),
        sa.Column("status", sa.String(20), nullable=False, server_default="queued"),
        sa.Column(
            "created_by",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column(
            "assignee_hr_id",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
        sa.Column(
            "interviewer_id",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("format", sa.String(16), nullable=False, server_default="video"),
        sa.Column("duration_min", sa.Integer(), nullable=False, server_default="45"),
        sa.Column(
            "preferred_slots", sa.JSON(), nullable=False, server_default=sa.text("'[]'")
        ),
        sa.Column(
            "focus_evidence_ids", sa.JSON(), nullable=False, server_default=sa.text("'[]'")
        ),
        sa.Column("internal_note", sa.Text(), nullable=False, server_default=""),
        sa.Column("urgent", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column("feedback", sa.Text(), nullable=True),
        sa.Column("candidate_message", sa.Text(), nullable=True),
        sa.Column("invited_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("claimed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("confirmed_at", sa.DateTime(timezone=True), nullable=True),
        sa.CheckConstraint(
            "round_number > 0", name="ck_scheduling_requests_round_number"
        ),
        sa.CheckConstraint(ALL_STATUSES, name="ck_scheduling_requests_status"),
        sa.CheckConstraint(
            "format IN ('video', 'onsite', 'phone')",
            name="ck_scheduling_requests_format",
        ),
        sa.CheckConstraint(
            "duration_min >= 15 AND duration_min <= 180",
            name="ck_scheduling_requests_duration_min",
        ),
    )
    op.create_index(
        "ix_scheduling_requests_enterprise_id", "scheduling_requests", ["enterprise_id"]
    )
    op.create_index(
        "ix_scheduling_requests_assignee_hr_id", "scheduling_requests", ["assignee_hr_id"]
    )
    op.create_index(
        "uq_scheduling_request_active_round",
        "scheduling_requests",
        ["application_id", "round_number"],
        unique=True,
        postgresql_where=sa.text(ACTIVE_STATUSES),
        sqlite_where=sa.text(ACTIVE_STATUSES),
    )
    op.create_table(
        "scheduling_request_events",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "request_id",
            sa.Uuid(),
            sa.ForeignKey("scheduling_requests.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "actor_id",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("action", sa.String(50), nullable=False),
        sa.Column("details", sa.JSON(), nullable=False, server_default=sa.text("'{}'")),
    )
    op.create_index(
        "ix_scheduling_request_events_request_id",
        "scheduling_request_events",
        ["request_id"],
    )


def downgrade() -> None:
    if op.get_context().as_sql:
        raise RuntimeError("Cannot check scheduling history in an offline downgrade")
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute(
            "LOCK TABLE scheduling_requests, scheduling_request_events, jobs, "
            "applications, hiring_rounds IN ACCESS EXCLUSIVE MODE"
        )
    if (
        bind.scalar(sa.text("SELECT 1 FROM scheduling_requests LIMIT 1"))
        or bind.scalar(sa.text("SELECT 1 FROM scheduling_request_events LIMIT 1"))
        or bind.scalar(
            sa.text(
                "SELECT 1 FROM jobs WHERE reviewer_id IS NOT NULL "
                "OR hr_id IS NOT NULL LIMIT 1"
            )
        )
        or bind.scalar(
            sa.text(
                "SELECT 1 FROM applications WHERE assigned_hr_id IS NOT NULL LIMIT 1"
            )
        )
        or bind.scalar(
            sa.text(
                "SELECT 1 FROM hiring_rounds WHERE interviewer_id IS NOT NULL "
                "OR duration_min != 60 OR format != 'onsite' LIMIT 1"
            )
        )
    ):
        raise RuntimeError("Cannot downgrade: preserve scheduling history")
    if bind.dialect.name == "sqlite" and bind.dialect.server_version_info < (3, 35):
        raise RuntimeError("SQLite 3.35 or later is required for non-rebuilding DROP COLUMN")

    op.drop_index(
        "ix_scheduling_request_events_request_id", table_name="scheduling_request_events"
    )
    op.drop_table("scheduling_request_events")
    op.drop_index(
        "uq_scheduling_request_active_round", table_name="scheduling_requests"
    )
    op.drop_index(
        "ix_scheduling_requests_assignee_hr_id", table_name="scheduling_requests"
    )
    op.drop_index(
        "ix_scheduling_requests_enterprise_id", table_name="scheduling_requests"
    )
    op.drop_table("scheduling_requests")
    op.drop_index("ix_applications_assigned_hr_id", table_name="applications")
    if bind.dialect.name != "sqlite":
        op.drop_constraint(
            "fk_hiring_rounds_interviewer", "hiring_rounds", type_="foreignkey"
        )
        op.drop_constraint(
            "fk_applications_assigned_hr", "applications", type_="foreignkey"
        )
        op.drop_constraint("fk_jobs_hr", "jobs", type_="foreignkey")
        op.drop_constraint("fk_jobs_reviewer", "jobs", type_="foreignkey")
    op.drop_column("hiring_rounds", "interviewer_id")
    op.drop_column("hiring_rounds", "format")
    op.drop_column("hiring_rounds", "duration_min")
    op.drop_column("applications", "assigned_hr_id")
    op.drop_column("jobs", "hr_id")
    op.drop_column("jobs", "reviewer_id")
