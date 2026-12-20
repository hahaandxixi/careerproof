"""Departments, join codes, and explicit reviewer assignment fields.

Existing rows keep their storage and indexes: no department or reviewer grants
are created, no legacy owner becomes HR or reviewer, and Job.reviewer_id stays
as unused history.
"""

import sqlalchemy as sa

from alembic import op

revision = "0031_department_claims"
down_revision = "0030_interview_requests"
branch_labels = None
depends_on = None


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
    op.create_table(
        "enterprise_departments",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "enterprise_id",
            sa.Uuid(),
            sa.ForeignKey("enterprises.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("name", sa.String(60), nullable=False),
        sa.UniqueConstraint(
            "enterprise_id", "name", name="uq_enterprise_departments_enterprise_name"
        ),
    )
    op.create_index(
        "ix_enterprise_departments_enterprise_id",
        "enterprise_departments",
        ["enterprise_id"],
    )

    op.create_table(
        "team_join_codes",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column(
            "enterprise_id",
            sa.Uuid(),
            sa.ForeignKey("enterprises.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column(
            "department_id",
            sa.Uuid(),
            sa.ForeignKey("enterprise_departments.id", ondelete="CASCADE"),
            nullable=True,
        ),
        sa.Column(
            "created_by",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="RESTRICT"),
            nullable=False,
        ),
        sa.Column("code_hash", sa.String(64), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("revoked_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("max_uses", sa.Integer(), nullable=False),
        sa.Column("used_count", sa.Integer(), nullable=False, server_default="0"),
    )
    op.create_index(
        "ix_team_join_codes_enterprise_id", "team_join_codes", ["enterprise_id"]
    )
    op.create_index(
        "ix_team_join_codes_department_id", "team_join_codes", ["department_id"]
    )
    op.create_index(
        "ix_team_join_codes_code_hash", "team_join_codes", ["code_hash"], unique=True
    )

    _add_nullable_fk(
        "enterprise_memberships",
        "department_id",
        "fk_enterprise_memberships_department",
        "enterprise_departments.id",
    )
    op.create_index(
        "ix_enterprise_memberships_department_id",
        "enterprise_memberships",
        ["department_id"],
    )
    _add_nullable_fk(
        "jobs",
        "department_id",
        "fk_jobs_department",
        "enterprise_departments.id",
    )
    op.create_index("ix_jobs_department_id", "jobs", ["department_id"])
    _add_nullable_fk(
        "applications",
        "assigned_reviewer_id",
        "fk_applications_assigned_reviewer",
        "users.id",
    )
    op.create_index(
        "ix_applications_assigned_reviewer_id",
        "applications",
        ["assigned_reviewer_id"],
    )


def _exists(bind, table: str, condition: str = "1 = 1") -> bool:
    return bool(bind.scalar(sa.text(f"SELECT 1 FROM {table} WHERE {condition} LIMIT 1")))


def downgrade() -> None:
    if op.get_context().as_sql:
        raise RuntimeError("Cannot check department claims history in an offline downgrade")
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute(
            "LOCK TABLE team_join_codes, enterprise_departments, "
            "enterprise_memberships, jobs, applications IN ACCESS EXCLUSIVE MODE"
        )
    if (
        _exists(bind, "team_join_codes")
        or _exists(bind, "enterprise_departments")
        or _exists(bind, "enterprise_memberships", "department_id IS NOT NULL")
        or _exists(bind, "jobs", "department_id IS NOT NULL")
        or _exists(bind, "applications", "assigned_reviewer_id IS NOT NULL")
    ):
        raise RuntimeError("Cannot downgrade: preserve department and claim history")
    if bind.dialect.name == "sqlite" and bind.dialect.server_version_info < (3, 35):
        raise RuntimeError("SQLite 3.35 or later is required for non-rebuilding DROP COLUMN")

    for table, index, constraint, column in (
        (
            "applications",
            "ix_applications_assigned_reviewer_id",
            "fk_applications_assigned_reviewer",
            "assigned_reviewer_id",
        ),
        ("jobs", "ix_jobs_department_id", "fk_jobs_department", "department_id"),
        (
            "enterprise_memberships",
            "ix_enterprise_memberships_department_id",
            "fk_enterprise_memberships_department",
            "department_id",
        ),
    ):
        op.drop_index(index, table_name=table)
        if bind.dialect.name != "sqlite":
            op.drop_constraint(constraint, table, type_="foreignkey")
        op.drop_column(table, column)

    op.drop_index("ix_team_join_codes_code_hash", table_name="team_join_codes")
    op.drop_index("ix_team_join_codes_department_id", table_name="team_join_codes")
    op.drop_index("ix_team_join_codes_enterprise_id", table_name="team_join_codes")
    op.drop_table("team_join_codes")
    op.drop_index(
        "ix_enterprise_departments_enterprise_id", table_name="enterprise_departments"
    )
    op.drop_table("enterprise_departments")
