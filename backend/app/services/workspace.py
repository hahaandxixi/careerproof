"""A workspace selects an existing grant. A company code never grants one."""

from contextvars import ContextVar
from uuid import UUID

from sqlalchemy import select

from app.core.exceptions import AppError
from app.models.enums import MembershipRole, UserRole
from app.models.identity import Enterprise
from app.models.identity import EnterpriseMembership as Member
from app.services.identity_keys import session_identity

# RequestIdMiddleware runs each HTTP handler in its own task. Include the principal
# so a background recheck for another user cannot inherit a different selection.
_selection: ContextVar[tuple[UUID, UUID, MembershipRole] | None] = ContextVar(
    "enterprise_selection",
    default=None,
)


def current_workspace(user_id):
    choice = _selection.get()
    return choice[1:] if choice and choice[0] == user_id else None


def _forbidden():
    return AppError("当前身份无法访问，请用对应的身份密钥登录", status_code=403, code=4033)


def _grants(user_id):
    return select(Member.enterprise_id, Member.role).where(
        Member.user_id == user_id, Member.is_active.is_(True)
    )


async def bind_workspace(request, session, user, payload):
    _selection.set(None)
    identity = await session_identity(session, user, payload)
    if identity is None:
        return
    eid = request.headers.get("X-Enterprise-Id")
    role = request.headers.get("X-Enterprise-Role")
    # Selection headers can confirm the signed identity, never switch it.
    if (eid is not None or role is not None) and (
        eid != str(identity.enterprise_id) or role != getattr(identity.role, "value", None)
    ):
        raise _forbidden()
    if identity.enterprise_id is None:
        # A newly registered account has no access to hiring data.
        if request.url.path.rstrip("/").endswith((
            "/users/me", "/enterprises", "/enterprises/me", "/enterprises/resolve",
            "/enterprises/join", "/enterprises/join/preview",
        )):
            return
        raise _forbidden()
    _selection.set((user.id, identity.enterprise_id, identity.role))


async def lock_enterprise(session, enterprise_id):
    # Reserve the same organization lock before membership, booking or assignment writes.
    if not await session.scalar(
        select(Enterprise.id).where(Enterprise.id == enterprise_id).with_for_update()
    ):
        raise _forbidden()


async def can_manage_team(session, user, eid, role):
    """Check a verified workspace. Suspensions never promote another HR."""
    if role == MembershipRole.OWNER:
        return True
    if role != MembershipRole.HR:
        return False
    first = (await session.execute(
        select(Member.user_id, Member.is_active)
        .where(Member.enterprise_id == eid, Member.role == MembershipRole.HR)
        .order_by(Member.created_at, Member.id).limit(1)
    )).first()
    return bool(first and first.is_active and first.user_id == user.id)


async def require_workspace(session, user):
    if user.role != UserRole.ENTERPRISE or not user.is_active:
        raise _forbidden()
    stmt = _grants(user.id)
    active = current_workspace(user.id)
    if active:
        stmt = stmt.where(Member.enterprise_id == active[0], Member.role == active[1])
    rows = (await session.execute(stmt.limit(2))).all()
    if len(rows) != 1:
        raise _forbidden()
    return tuple(rows[0])
