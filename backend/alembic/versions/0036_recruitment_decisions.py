"""Keep the private recommendation separate from the public result message."""

import sqlalchemy as sa

from alembic import op

revision = "0036_recruitment_decisions"
down_revision = "0035_resume_version_requests"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("applications", sa.Column("review_decision", sa.String(32), nullable=True))
    op.add_column("applications", sa.Column("result_message", sa.String(500), nullable=True))


def downgrade():
    saved = sa.text(
        "SELECT 1 FROM applications "
        "WHERE review_decision IS NOT NULL OR result_message IS NOT NULL LIMIT 1"
    )
    if op.get_bind().scalar(saved):
        raise RuntimeError("已有招聘意见或结果留言，请先备份并迁移后再降级。")
    op.drop_column("applications", "result_message")
    op.drop_column("applications", "review_decision")
