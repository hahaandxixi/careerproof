"""Workspace roles, role-bearing invitations, and enterprise codes.

Existing owner rows remain owner rows; reviewers are never backfilled. Legacy
single-role constraints are removed so one account can hold several roles in
separate rows.
"""

import secrets
import string

import sqlalchemy as sa

from alembic import op

revision = "0029_enterprise_roles"
down_revision = "0028_matching_funnel"
branch_labels = None
depends_on = None

CODE_ALPHABET = string.ascii_uppercase + string.digits
CODE_INDEX = "ix_enterprises_code"
SQLITE_CODE_TRIGGER = "trg_enterprises_code_auto"
LEGACY_MEMBERSHIP_UQ = "enterprise_memberships_enterprise_id_user_id_key"
MEMBERSHIP_ACTIVE_UQ = "uq_enterprise_membership_active_role"
LEGACY_PENDING_INDEX = "uq_hr_invitation_pending"
PENDING_ROLE_INDEX = "uq_hr_invitation_pending_role"


def _new_code(used: set[str]) -> str:
    while True:
        code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(8))
        if code not in used:
            used.add(code)
            return code


def _upgrade_enterprise_codes(bind) -> None:
    op.add_column(
        "enterprises",
        sa.Column("code", sa.String(8), nullable=False, server_default=""),
    )
    rows = bind.execute(sa.text("SELECT CAST(id AS TEXT) AS id FROM enterprises")).all()
    used: set[str] = set()
    for (enterprise_id,) in rows:
        bind.execute(
            sa.text("UPDATE enterprises SET code = :code WHERE CAST(id AS TEXT) = :id"),
            {"code": _new_code(used), "id": enterprise_id},
        )
    if bind.dialect.name == "sqlite":
        bind.execute(
            sa.text(
                f"CREATE TRIGGER IF NOT EXISTS {SQLITE_CODE_TRIGGER} "
                "AFTER INSERT ON enterprises "
                "WHEN NEW.code IS NULL OR NEW.code = '' "
                "BEGIN "
                "UPDATE enterprises SET code = upper(hex(randomblob(4))) "
                "WHERE rowid = NEW.rowid; "
                "END"
            )
        )
    else:
        op.alter_column(
            "enterprises",
            "code",
            existing_type=sa.String(8),
            existing_nullable=False,
            server_default=sa.text("upper(substr(md5(random()::text), 1, 8))"),
        )
    op.create_index(CODE_INDEX, "enterprises", ["code"], unique=True)


def _upgrade_memberships(bind) -> None:
    pair = {"enterprise_id", "user_id"}
    inspector = sa.inspect(bind)
    if bind.dialect.name == "sqlite":
        legacy = [
            uc
            for uc in inspector.get_unique_constraints("enterprise_memberships")
            if set(uc.get("column_names") or []) == pair
        ]
        if legacy:
            with op.batch_alter_table(
                "enterprise_memberships",
                naming_convention={"uq": "uq_%(table_name)s_%(column_0_name)s"},
            ) as batch:
                for constraint in legacy:
                    name = constraint.get("name") or "uq_enterprise_memberships_enterprise_id"
                    batch.drop_constraint(name, type_="unique")
    else:
        for constraint in inspector.get_unique_constraints("enterprise_memberships"):
            if set(constraint.get("column_names") or []) == pair and constraint.get("name"):
                op.drop_constraint(
                    constraint["name"], "enterprise_memberships", type_="unique"
                )
    remaining = [
        index
        for index in sa.inspect(bind).get_indexes("enterprise_memberships")
        if index.get("unique") and set(index.get("column_names") or []) == pair
    ]
    for index in remaining:
        if index.get("name"):
            op.drop_index(index["name"], table_name="enterprise_memberships")
    op.create_index(
        MEMBERSHIP_ACTIVE_UQ,
        "enterprise_memberships",
        ["enterprise_id", "user_id", "role"],
        unique=True,
        sqlite_where=sa.text("is_active = 1"),
        postgresql_where=sa.text("is_active = true"),
    )


def _upgrade_invitations(bind) -> None:
    if bind.dialect.name == "postgresql":
        bind.execute(
            sa.text(
                "ALTER TABLE hr_invitations ADD COLUMN role membership_role "
                "NOT NULL DEFAULT 'HR'"
            )
        )
    else:
        op.add_column(
            "hr_invitations",
            sa.Column("role", sa.String(16), nullable=False, server_default="HR"),
        )
    index_names = {index["name"] for index in sa.inspect(bind).get_indexes("hr_invitations")}
    if LEGACY_PENDING_INDEX in index_names:
        op.drop_index(LEGACY_PENDING_INDEX, table_name="hr_invitations")
    op.create_index(
        PENDING_ROLE_INDEX,
        "hr_invitations",
        ["enterprise_id", "user_id", "role"],
        unique=True,
        sqlite_where=sa.text("status = 'pending'"),
        postgresql_where=sa.text("status = 'pending'"),
    )


def upgrade() -> None:
    bind = op.get_bind()
    if sa.inspect(bind).has_table("enterprises"):
        _upgrade_enterprise_codes(bind)
    if sa.inspect(bind).has_table("enterprise_memberships"):
        _upgrade_memberships(bind)
    if sa.inspect(bind).has_table("hr_invitations"):
        _upgrade_invitations(bind)


def _downgrade_preflight(bind) -> None:
    inspector = sa.inspect(bind)
    if inspector.has_table("enterprise_memberships"):
        duplicate_roles = bind.execute(
            sa.text(
                "SELECT 1 FROM enterprise_memberships "
                "GROUP BY enterprise_id, user_id HAVING COUNT(*) > 1 LIMIT 1"
            )
        ).first()
        if duplicate_roles:
            raise RuntimeError(
                "Preserve enterprise roles before downgrading; "
                "multiple membership rows per account exist."
            )
    if inspector.has_table("hr_invitations"):
        columns = {column["name"] for column in inspector.get_columns("hr_invitations")}
        if "role" in columns:
            non_hr = bind.execute(
                sa.text(
                    "SELECT 1 FROM hr_invitations "
                    "WHERE CAST(role AS TEXT) <> 'HR' LIMIT 1"
                )
            ).first()
            if non_hr:
                raise RuntimeError(
                    "Preserve invitation roles before downgrading; non-HR invitations exist."
                )
            duplicate_pending = bind.execute(
                sa.text(
                    "SELECT 1 FROM hr_invitations WHERE status = 'pending' "
                    "GROUP BY enterprise_id, user_id HAVING COUNT(*) > 1 LIMIT 1"
                )
            ).first()
            if duplicate_pending:
                raise RuntimeError(
                    "Preserve invitation roles before downgrading; "
                    "multiple pending role invitations exist."
                )


def _downgrade_invitations(bind) -> None:
    index_names = {index["name"] for index in sa.inspect(bind).get_indexes("hr_invitations")}
    if PENDING_ROLE_INDEX in index_names:
        op.drop_index(PENDING_ROLE_INDEX, table_name="hr_invitations")
    columns = {column["name"] for column in sa.inspect(bind).get_columns("hr_invitations")}
    if "role" in columns:
        if bind.dialect.name == "sqlite":
            with op.batch_alter_table("hr_invitations") as batch:
                batch.drop_column("role")
        else:
            op.drop_column("hr_invitations", "role")
    op.create_index(
        LEGACY_PENDING_INDEX,
        "hr_invitations",
        ["enterprise_id", "user_id"],
        unique=True,
        sqlite_where=sa.text("status = 'pending'"),
        postgresql_where=sa.text("status = 'pending'"),
    )


def _downgrade_memberships(bind) -> None:
    index_names = {
        index["name"] for index in sa.inspect(bind).get_indexes("enterprise_memberships")
    }
    if MEMBERSHIP_ACTIVE_UQ in index_names:
        op.drop_index(MEMBERSHIP_ACTIVE_UQ, table_name="enterprise_memberships")
    if bind.dialect.name == "sqlite":
        with op.batch_alter_table(
            "enterprise_memberships",
            naming_convention={"uq": "uq_%(table_name)s_%(column_0_name)s"},
        ) as batch:
            batch.create_unique_constraint(
                LEGACY_MEMBERSHIP_UQ, ["enterprise_id", "user_id"]
            )
    else:
        op.create_unique_constraint(
            LEGACY_MEMBERSHIP_UQ, "enterprise_memberships", ["enterprise_id", "user_id"]
        )


def _downgrade_enterprise_codes(bind) -> None:
    columns = {column["name"] for column in sa.inspect(bind).get_columns("enterprises")}
    if "code" not in columns:
        return
    if bind.dialect.name == "sqlite":
        bind.execute(sa.text(f"DROP TRIGGER IF EXISTS {SQLITE_CODE_TRIGGER}"))
    index_names = {index["name"] for index in sa.inspect(bind).get_indexes("enterprises")}
    if CODE_INDEX in index_names:
        op.drop_index(CODE_INDEX, table_name="enterprises")
    op.drop_column("enterprises", "code")


def downgrade() -> None:
    bind = op.get_bind()
    _downgrade_preflight(bind)
    inspector = sa.inspect(bind)
    if inspector.has_table("hr_invitations"):
        _downgrade_invitations(bind)
    if inspector.has_table("enterprise_memberships"):
        _downgrade_memberships(bind)
    if inspector.has_table("enterprises"):
        _downgrade_enterprise_codes(bind)
