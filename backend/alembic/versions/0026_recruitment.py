"""Per-application HR grants and formal interview rounds. No implicit grants."""

import sqlalchemy as sa

from alembic import op

revision = "0026_recruitment"
down_revision = "0026_owner_recovery"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_bind().dialect.name == "sqlite":
        # Batch rebuilding applications can cascade-delete events and notifications.
        # A nullable inline reference can be added in place, even with FK checks on.
        op.execute(
            "ALTER TABLE applications ADD COLUMN hr_enterprise_id CHAR(32) "
            "CONSTRAINT fk_application_hr_enterprise REFERENCES enterprises(id) ON DELETE SET NULL"
        )
    else:
        op.add_column(
            "applications",
            sa.Column(
                "hr_enterprise_id",
                sa.Uuid(),
                sa.ForeignKey(
                    "enterprises.id", name="fk_application_hr_enterprise", ondelete="SET NULL"
                ),
                nullable=True,
            ),
        )
    op.add_column(
        "applications", sa.Column("hr_archived_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.create_index("ix_applications_hr_enterprise_id", "applications", ["hr_enterprise_id"])
    op.create_table(
        "hiring_rounds",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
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
        sa.Column("starts_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("location", sa.String(120), nullable=False),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("scores", sa.JSON(none_as_null=True), nullable=True),
        sa.Column("assessed_by", sa.Uuid(), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.UniqueConstraint("application_id", "round_number", name="uq_hiring_round"),
        sa.CheckConstraint("round_number > 0", name="ck_hiring_round_number"),
        sa.CheckConstraint(
            "status IN ('pending', 'draft', 'submitted', 'cancelled')",
            name="ck_hiring_round_status",
        ),
    )
    op.create_index("ix_hiring_slot", "hiring_rounds", ["enterprise_id", "starts_at"])


def downgrade() -> None:
    # An earlier schema cannot represent HR grants, archived decisions or round history.
    if op.get_context().as_sql:
        raise RuntimeError("Cannot check recruitment history in an offline downgrade")
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        # Hold the same locks needed by the DDL through the history checks.
        op.execute("LOCK TABLE applications, hiring_rounds IN ACCESS EXCLUSIVE MODE")
    if bind.scalar(sa.text("SELECT 1 FROM hiring_rounds LIMIT 1")) or bind.scalar(
        sa.text(
            "SELECT 1 FROM applications WHERE hr_enterprise_id IS NOT NULL "
            "OR hr_archived_at IS NOT NULL LIMIT 1"
        )
    ):
        raise RuntimeError("Cannot downgrade: preserve recruitment history")
    if bind.dialect.name == "sqlite" and bind.dialect.server_version_info < (3, 35):
        raise RuntimeError("SQLite 3.35 or later is required for non-rebuilding DROP COLUMN")
    op.drop_table("hiring_rounds")
    op.drop_index("ix_applications_hr_enterprise_id", table_name="applications")
    if bind.dialect.name != "sqlite":
        op.drop_constraint("fk_application_hr_enterprise", "applications", type_="foreignkey")
    op.drop_column("applications", "hr_archived_at")
    op.drop_column("applications", "hr_enterprise_id")
