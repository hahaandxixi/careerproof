"""Private sign-in keys are separate from department enrollment codes."""

from secrets import token_urlsafe
from uuid import UUID, uuid4

from sqlalchemy import select

from app.core.exceptions import AppError
from app.core.security import token_digest
from app.models.enums import UserRole
from app.models.identity import EnterpriseLoginKey as LoginKey
from app.models.identity import EnterpriseMembership as Member
from app.models.identity import User


def issue_key(session, user_id, membership_id=None):
    secret = token_urlsafe(24)
    row = LoginKey(
        id=uuid4(), user_id=user_id, membership_id=membership_id, key_hash=token_digest(secret),
    )
    session.add(row)
    return row.id, secret


async def bind_key(session, membership: Member) -> str | None:
    """The first grant binds the registration key. Another grant gets its own key."""
    await session.flush()
    pending = await session.scalar(select(LoginKey).where(
        LoginKey.user_id == membership.user_id,
        LoginKey.membership_id.is_(None),
    ).with_for_update())
    if pending:
        pending.membership_id = membership.id
        return None
    _, secret = issue_key(session, membership.user_id, membership.id)
    return secret


def _valid_keys(user_id):
    return (
        select(LoginKey.id, Member.enterprise_id, Member.role)
        .outerjoin(Member, (Member.id == LoginKey.membership_id) & (Member.user_id == user_id))
        .where(
            LoginKey.user_id == user_id,
            LoginKey.membership_id.is_(None) | Member.is_active.is_(True),
        )
    )


async def authenticate_key(session, user: User, raw_key: str | None):
    secret = (raw_key or "").strip()
    if user.role != UserRole.ENTERPRISE and not secret:
        return None
    if user.role == UserRole.ENTERPRISE and secret:
        identity_id = await session.scalar(
            _valid_keys(user.id).where(LoginKey.key_hash == token_digest(secret))
        )
        if identity_id is not None:
            return identity_id
    raise AppError("账号、密码或企业身份密钥不正确", code=4012, status_code=401)


async def session_identity(session, user: User, payload: dict):
    """The signed session proves one grant. It can never select a different grant."""
    if user.role != UserRole.ENTERPRISE:
        return None
    try:
        identity_id = UUID(payload["identity_id"])
    except (KeyError, ValueError, TypeError, AttributeError) as exc:
        raise AppError("请使用企业身份密钥重新登录", code=4010, status_code=401) from exc
    row = (await session.execute(
        _valid_keys(user.id).where(LoginKey.id == identity_id)
    )).one_or_none()
    if row is None:
        raise AppError("企业身份已失效，请重新登录", code=4010, status_code=401)
    return row
