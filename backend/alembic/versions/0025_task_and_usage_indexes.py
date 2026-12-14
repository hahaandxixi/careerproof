"""Queue and per-task usage indexes.

The task dispatcher scans only pending rows oldest-first, and the daily budget
sums usage rows per task, so both lookups get a purpose-built index instead of
scanning the full history.
"""

import sqlalchemy as sa

from alembic import op

revision = "0025_task_and_usage_indexes"
down_revision = "0024_resume_upload_request"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Partial index: only pending tasks can be claimed. PostgreSQL applies the
    # predicate; other dialects (including SQLite tests) render a safe plain
    # index on the same columns.
    op.create_index(
        "ix_analysis_tasks_pending_queue",
        "analysis_tasks",
        ["created_at", "id"],
        postgresql_where=sa.text("status = 'PENDING'"),
    )
    op.create_index(
        "ix_ai_usage_logs_task_created",
        "ai_usage_logs",
        ["analysis_task_id", "created_at"],
    )


def downgrade() -> None:
    op.drop_index("ix_ai_usage_logs_task_created", table_name="ai_usage_logs")
    op.drop_index("ix_analysis_tasks_pending_queue", table_name="analysis_tasks")
