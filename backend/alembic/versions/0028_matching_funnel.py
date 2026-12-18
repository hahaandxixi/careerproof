"""Anonymous matching funnel journeys without identity or document fields."""

import sqlalchemy as sa

from alembic import op

revision = "0028_matching_funnel"
down_revision = "0027_hr_invitations"
branch_labels = None
depends_on = None

STEP_NAMES = (
    "start",
    "authenticated",
    "submitted",
    "parsed",
    "upload_failed",
    "parse_failed",
    "matched",
    "empty",
    "match_failed",
    "job_open",
    "report_ready",
    "applied",
)


def upgrade() -> None:
    op.create_table(
        "matching_funnel_journeys",
        sa.Column("journey_id", sa.Uuid(), primary_key=True, nullable=False),
        sa.Column("started_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("kind", sa.String(16), nullable=True),
        *[
            sa.Column(step, sa.Boolean(), nullable=False, server_default=sa.false())
            for step in STEP_NAMES
        ],
        sa.CheckConstraint("kind IN ('resume', 'project')", name="ck_matching_funnel_kind"),
    )
    op.create_index(
        "ix_matching_funnel_started_at", "matching_funnel_journeys", ["started_at"]
    )


def downgrade() -> None:
    if op.get_bind().execute(sa.text("SELECT 1 FROM matching_funnel_journeys LIMIT 1")).first():
        raise RuntimeError("Preserve matching statistics before removing the funnel table.")
    op.drop_index(
        "ix_matching_funnel_started_at", table_name="matching_funnel_journeys"
    )
    op.drop_table("matching_funnel_journeys")
