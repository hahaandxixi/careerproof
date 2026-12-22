"""A member joins with a limited code. Only its digest is stored."""

from datetime import UTC, datetime, timedelta
from hashlib import sha256
from secrets import choice
from uuid import UUID

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import MembershipRole, UserRole
from app.models.identity import Enterprise, User
from app.models.identity import EnterpriseDepartment as Department
from app.models.identity import EnterpriseMembership as Member
from app.models.identity import TeamJoinCode as Code
from app.schemas.enterprises import EnterpriseEnrollment, JoinPreview
from app.services.application_scope import iso_utc
from app.services.enterprises import EnterpriseService
from app.services.identity_keys import bind_key
from app.services.login_limit import LoginLimiter
from app.services.staffing import has_hr, require_hr
from app.services.workspace import current_workspace, lock_enterprise, require_workspace

_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"


def _invalid():
    return AppError("加入码无效、已满或已停用，请向管理员索取新码", code=4049, status_code=404)


def _conflict(message):
    return AppError(message, code=4098, status_code=409)


def _view(code, department_name, *, hr_ready=True):
    expiry = code.expires_at
    if not expiry.tzinfo:
        expiry = expiry.replace(tzinfo=UTC)
    status = "active"
    if code.revoked_at:
        status = "revoked"
    elif expiry <= datetime.now(UTC):
        status = "expired"
    elif code.used_count >= code.max_uses:
        status = "full"
    elif code.department_id and not hr_ready:
        status = "paused"
    return {
        "id": code.id, "role": "reviewer" if code.department_id else "hr",
        "departmentId": code.department_id, "departmentName": department_name,
        "maxUses": code.max_uses, "usedCount": code.used_count,
        "expiresAt": iso_utc(expiry), "status": status,
        "revokedAt": iso_utc(code.revoked_at) if code.revoked_at else None,
    }


class JoinCodeService:
    def __init__(self, session: AsyncSession):
        self.db = session

    async def _owner(self, user, *, lock=True):
        eid, role = await require_workspace(self.db, user)
        if role != MembershipRole.OWNER:
            raise AppError("只有管理员可以管理加入码", code=4033, status_code=403)
        if lock:
            await lock_enterprise(self.db, eid)
            if await require_workspace(self.db, user) != (eid, role):
                raise _conflict("当前企业身份已改变")
        return eid

    def _audit(self, user, action, code):
        self.db.add(AuditLog(
            actor_id=user.id, action=f"join_codes.{action}", resource_type="team_join_codes",
            resource_id=str(code.id), details={"enterpriseId": str(code.enterprise_id)},
        ))

    @staticmethod
    def _codes(eid):
        return (select(Code, Department.name)
                .outerjoin(Department, (Code.department_id == Department.id)
                           & (Department.enterprise_id == eid))
                .where(Code.enterprise_id == eid))

    async def list_codes(self, user):
        eid = await self._owner(user, lock=False)
        rows = await self.db.execute(self._codes(eid).order_by(Code.created_at.desc(), Code.id))
        hr_ready = await has_hr(self.db, eid)
        return [_view(*row, hr_ready=hr_ready) for row in rows]

    async def issue(self, user, *, role, department_name, max_uses, valid_hours):
        eid = await self._owner(user)
        name = (department_name or "").strip() or None
        if (role == "reviewer") != bool(name):
            raise AppError("仅用人部门需要填写部门名称", code=4224, status_code=422)
        did = None
        if name:
            await require_hr(self.db, eid)
            department = await self.db.scalar(select(Department).where(
                Department.enterprise_id == eid, Department.name == name,
            ))
            if department is None:
                department = Department(enterprise_id=eid, name=name)
                self.db.add(department)
                await self.db.flush()
            did = department.id
        now = datetime.now(UTC)
        await self.db.execute(update(Code).where(
            Code.enterprise_id == eid, Code.department_id == did, Code.revoked_at.is_(None),
        ).values(revoked_at=now))
        # Include the visible label in the digest. Only the stored grant determines access.
        hint = "HR" if not name else "DEPT"
        if name and any(term in name for term in ("技术", "研发", "开发", "软件", "工程")):
            hint = "TECH"
        random_part = "".join(choice(_ALPHABET) for _ in range(20))
        plain = hint + random_part
        code = Code(
            enterprise_id=eid, department_id=did, created_by=user.id,
            code_hash=sha256(plain.encode()).hexdigest(), max_uses=max_uses,
            expires_at=now + timedelta(hours=valid_hours),
        )
        self.db.add(code)
        await self.db.flush()
        self._audit(user, "issue", code)
        view = _view(code, name)
        await self.db.commit()
        groups = [random_part[i:i+5] for i in range(0, len(random_part), 5)]
        return {**view, "code": "-".join([hint, *groups])}

    async def revoke(self, code_id: UUID, user: User):
        eid = await self._owner(user)
        row = (await self.db.execute(self._codes(eid).where(Code.id == code_id))).first()
        if not row:
            raise _invalid()
        code, name = row
        if not code.revoked_at:
            code.revoked_at = datetime.now(UTC)
            self._audit(user, "revoke", code)
        view = _view(code, name)
        await self.db.commit()
        return view

    async def _resolve(self, raw_code: str, user: User, *, rejoining: bool, lock: bool):
        if user.role != UserRole.ENTERPRISE or not user.is_active:
            raise AppError("请使用企业账号加入", code=4033, status_code=403)
        plain = "".join(raw_code.split()).replace("-", "").upper()
        if len(plain) not in (20, 22, 24) or any(c not in _ALPHABET for c in plain):
            raise _invalid()
        digest = sha256(plain.encode()).hexdigest()
        eid = await self.db.scalar(select(Code.enterprise_id).where(Code.code_hash == digest))
        if not eid:
            raise _invalid()
        if lock:
            await lock_enterprise(self.db, eid)
        lookup = select(Code).where(
            Code.enterprise_id == eid, Code.code_hash == digest,
            Code.revoked_at.is_(None), Code.expires_at > datetime.now(UTC),
        )
        if lock:
            lookup = lookup.with_for_update().execution_options(populate_existing=True)
        code = await self.db.scalar(lookup)
        if not code:
            raise _invalid()
        did = code.department_id
        role = MembershipRole.REVIEWER if did else MembershipRole.HR
        department = None
        if did:
            department = await self.db.scalar(select(Department.name).where(
                Department.id == did, Department.enterprise_id == eid,
            ))
            if not department:
                raise _invalid()
        account = (Member.enterprise_id == eid, Member.user_id == user.id)
        members = (await self.db.scalars(select(Member).where(*account, Member.is_active))).all()
        if rejoining and (members or not await self.db.scalar(select(Member.id).where(
            *account, Member.is_active.is_(False),
        ).limit(1))):
            raise _invalid()
        if members:
            if len(members) != 1 or (members[0].role, members[0].department_id) != (role, did):
                raise _conflict("已在此企业任职，换岗请先联系管理员")
            if current_workspace(user.id) != (eid, role):
                raise _conflict("已加入该企业，请使用对应身份密钥重新登录")
        else:
            if code.used_count >= code.max_uses:
                raise _invalid()
            if await self.db.scalar(select(Member.id).where(
                *account, Member.is_active.is_(False), Member.updated_at >= code.created_at,
            )):
                raise _conflict("原身份已停用，请向管理员索取新的加入码")
        if did:
            await require_hr(self.db, eid)
        return code, role, department, bool(members)

    async def preview(self, raw_code: str, user: User, *, rejoining: bool = False):
        code, role, department, _ = await self._resolve(
            raw_code, user, rejoining=rejoining, lock=False,
        )
        enterprise = await self.db.get(Enterprise, code.enterprise_id)
        return JoinPreview(name=enterprise.name, role=role, department_name=department)

    async def join(
        self, raw_code: str, user: User, *, rejoining: bool = False,
        admitted_pair_key: str | None = None,
    ):
        # Verify again after the confirmation. A preview reserves no seats or permissions.
        code, role, department, existing = await self._resolve(
            raw_code, user, rejoining=rejoining, lock=True,
        )
        eid, did = code.enterprise_id, code.department_id
        secret = None
        if not existing:
            consumed = await self.db.execute(update(Code).where(
                Code.id == code.id, Code.revoked_at.is_(None),
                Code.expires_at > datetime.now(UTC), Code.used_count < Code.max_uses,
            ).values(used_count=Code.used_count + 1).execution_options(synchronize_session=False))
            if consumed.rowcount != 1:
                raise _invalid()
            member = Member(enterprise_id=eid, user_id=user.id, role=role, department_id=did)
            self.db.add(member)
            self._audit(user, "redeem", code)
            try:
                secret = await bind_key(self.db, member)
                await self.db.flush()
            except IntegrityError as exc:
                await self.db.rollback()
                raise _conflict("成员状态已改变，请刷新") from exc
        enterprise = await self.db.get(Enterprise, eid)
        view = EnterpriseService._view(enterprise, role, did, department)
        if rejoining and admitted_pair_key and secret:
            await LoginLimiter(self.db).clear_verified_pair(admitted_pair_key)
        await self.db.commit()
        return EnterpriseEnrollment(**view.model_dump(), identity_key=secret)
