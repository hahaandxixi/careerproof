"""HR access requires a recipient decision. Existing memberships stay unchanged."""

import sqlalchemy as sa

from alembic import op

revision = "0027_hr_invitations"
down_revision = "0026_recruitment"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "hr_invitations",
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
            "inviter_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column(
            "user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False
        ),
        sa.Column("status", sa.String(16), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    for column in ("enterprise_id", "user_id"):
        op.create_index(f"ix_hr_invitations_{column}", "hr_invitations", [column])
    op.create_index(
        "uq_hr_invitation_pending",
        "hr_invitations",
        ["enterprise_id", "user_id"],
        unique=True,
        sqlite_where=sa.text("status = 'pending'"),
        postgresql_where=sa.text("status = 'pending'"),
    )


def downgrade() -> None:
    if op.get_bind().execute(sa.text("SELECT 1 FROM hr_invitations LIMIT 1")).first():
        raise RuntimeError("HR invitations exist. Preserve invitation history before downgrading.")
    op.drop_table("hr_invitations")
