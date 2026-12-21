"""Allow retrying an upload to an existing resume without appending another version."""

import sqlalchemy as sa

from alembic import op

revision = "0035_resume_version_requests"
down_revision = "0034_report_supplements"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("resume_versions", sa.Column("upload_request_id", sa.Uuid(), nullable=True))
    op.create_index(
        "uq_resume_version_upload_request", "resume_versions",
        ["resume_id", "upload_request_id"], unique=True,
    )


def downgrade():
    saved = "SELECT 1 FROM resume_versions WHERE upload_request_id IS NOT NULL LIMIT 1"
    if op.get_bind().scalar(sa.text(saved)):
        raise RuntimeError("已有新版简历的上传记录，请先备份并迁移后再降级。")
    op.drop_index("uq_resume_version_upload_request", table_name="resume_versions")
    op.drop_column("resume_versions", "upload_request_id")
