"""Store the two independent scorecards on their original interview round."""

import sqlalchemy as sa

from alembic import op

revision = "0033_interview_assessments"
down_revision = "0032_enterprise_login_keys"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("hiring_rounds", sa.Column("assessments", sa.JSON(none_as_null=True)))


def downgrade():
    if op.get_bind().scalar(sa.text(
        "SELECT 1 FROM hiring_rounds WHERE assessments IS NOT NULL LIMIT 1"
    )):
        raise RuntimeError("已有面试双评数据，不能直接删除。请先备份并迁移评分。")
    op.drop_column("hiring_rounds", "assessments")
