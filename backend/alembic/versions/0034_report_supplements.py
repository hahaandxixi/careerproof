"""Store links between report requirements and owned project versions."""

import sqlalchemy as sa

from alembic import op

revision = "0034_report_supplements"
down_revision = "0033_interview_assessments"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "report_supplements",
        sa.Column("match_item_id", sa.Uuid(), sa.ForeignKey("match_items.id", ondelete="CASCADE"),
                  primary_key=True),
        sa.Column("project_version_id", sa.Uuid(),
                  sa.ForeignKey("project_versions.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_report_supplements_project_version_id", "report_supplements",
                    ["project_version_id"])


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT 1 FROM report_supplements LIMIT 1")):
        raise RuntimeError("存在补证记录，请先备份并迁移关联数据。")
    op.drop_table("report_supplements")
