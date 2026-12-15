"""Recognize the retired owner recovery revision without changing its data.

Older installations may already have the owner_recoveries table. Keep it
untouched in both directions. Fresh installs only need the revision marker,
because recruitment depends on the earlier enterprise and user tables.
"""

revision = "0026_owner_recovery"
down_revision = "0025_task_and_usage_indexes"
branch_labels = None
depends_on = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
