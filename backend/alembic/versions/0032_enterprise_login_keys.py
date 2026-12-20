"""Require a private login key per enterprise identity.

Existing accounts receive keys through the local provisioning command, never
through a password-only HTTP request or migration logs.
"""

import sqlalchemy as sa

from alembic import op

revision = "0032_enterprise_login_keys"
down_revision = "0031_department_claims"
branch_labels = None
depends_on = None


def upgrade() -> None:
    if op.get_bind().execute(sa.text(
        "SELECT 1 FROM enterprise_memberships WHERE is_active "
        "GROUP BY enterprise_id, user_id HAVING COUNT(*) > 1"
    )).first():
        raise RuntimeError("同一企业内存在一人多岗，需确认保留的身份，不能自动删改。")
    op.create_index(
        "uq_enterprise_member_active", "enterprise_memberships", ["enterprise_id", "user_id"],
        unique=True, sqlite_where=sa.text("is_active = 1"), postgresql_where=sa.text("is_active"),
    )
    op.drop_index("uq_enterprise_membership_active_role", table_name="enterprise_memberships")
    for name, columns, condition in (
        ("uq_team_department_code", ["enterprise_id", "department_id"], "IS NOT NULL"),
        ("uq_team_hr_code", ["enterprise_id"], "IS NULL"),
    ):
        predicate = sa.text(f"revoked_at IS NULL AND department_id {condition}")
        op.create_index(name, "team_join_codes", columns, unique=True,
                        postgresql_where=predicate, sqlite_where=predicate)
    op.create_table(
        "enterprise_login_keys",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"),
                  nullable=False, index=True),
        sa.Column("membership_id", sa.Uuid(),
                  sa.ForeignKey("enterprise_memberships.id", ondelete="CASCADE"), unique=True),
        sa.Column("key_hash", sa.String(64), nullable=False, unique=True),
    )
    op.create_index(
        "uq_enterprise_pending_key", "enterprise_login_keys", ["user_id"],
        unique=True, postgresql_where=sa.text("membership_id IS NULL"),
        sqlite_where=sa.text("membership_id IS NULL"),
    )
    # Legacy enterprise sessions did not prove an identity. Student sessions survive.
    op.execute("UPDATE users SET version = version + 1 WHERE role = 'ENTERPRISE'")
    op.execute(
        "UPDATE refresh_tokens SET revoked_at = CURRENT_TIMESTAMP "
        "WHERE revoked_at IS NULL AND user_id IN (SELECT id FROM users WHERE role = 'ENTERPRISE')"
    )


def downgrade() -> None:
    op.drop_table("enterprise_login_keys")
    op.drop_index("uq_team_hr_code", table_name="team_join_codes")
    op.drop_index("uq_team_department_code", table_name="team_join_codes")
    op.create_index(
        "uq_enterprise_membership_active_role", "enterprise_memberships",
        ["enterprise_id", "user_id", "role"], unique=True,
        sqlite_where=sa.text("is_active = 1"), postgresql_where=sa.text("is_active"),
    )
    op.drop_index("uq_enterprise_member_active", table_name="enterprise_memberships")
