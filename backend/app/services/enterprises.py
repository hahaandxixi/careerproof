from uuid import UUID

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError
from app.models.enums import MembershipRole, UserRole
from app.models.identity import (
    Enterprise,
    EnterpriseDepartment,
    EnterpriseMembership,
    User,
    generate_enterprise_code,
)
from app.schemas.enterprises import (
    EnterpriseCreate,
    EnterpriseEnrollment,
    EnterpriseStaffMember,
    EnterpriseView,
)
from app.services.identity_keys import bind_key
from app.services.workspace import can_manage_team, current_workspace, require_workspace


def _not_found():
    return AppError("未找到可访问的企业", code=4049, status_code=404)


class EnterpriseService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def _list(self, user: User, code: str | None = None) -> list[EnterpriseView]:
        m, d = EnterpriseMembership, EnterpriseDepartment
        stmt = (
            select(Enterprise, m.role, d.id, d.name)
            .join(m, m.enterprise_id == Enterprise.id)
            .outerjoin(d, (d.id == m.department_id) & (d.enterprise_id == m.enterprise_id))
            .where(m.user_id == user.id, m.is_active.is_(True))
            .order_by(Enterprise.created_at, Enterprise.id, m.created_at, m.id)
        )
        scope = current_workspace(user.id)
        if scope:
            stmt = stmt.where(m.enterprise_id == scope[0], m.role == scope[1])
        if code is not None:
            stmt = stmt.where(Enterprise.code == code)
        views = [self._view(*row) for row in await self.session.execute(stmt)]
        for view in views:
            view.can_manage_team = await can_manage_team(self.session, user, view.id, view.role)
        return views

    async def mine(self, user: User) -> list[EnterpriseView]:
        return await self._list(user)

    async def resolve(self, code: str, user: User) -> list[EnterpriseView]:
        views = await self._list(user, code.strip().upper())
        if not views:
            raise _not_found()
        return views

    async def staff(self, enterprise_id: UUID, user: User) -> list[EnterpriseStaffMember]:
        eid, role = await require_workspace(self.session, user)
        if eid != enterprise_id:
            raise _not_found()
        m, d = EnterpriseMembership, EnterpriseDepartment
        stmt = (
            select(m.user_id, User.display_name, m.role, d.id, d.name)
            .join(User, User.id == m.user_id)
            .outerjoin(d, (d.id == m.department_id) & (d.enterprise_id == m.enterprise_id))
            .where(
                m.enterprise_id == eid, m.is_active.is_(True),
                m.role.in_([MembershipRole.HR, MembershipRole.REVIEWER]),
                User.is_active.is_(True), User.role == UserRole.ENTERPRISE,
            )
            .order_by(m.created_at, m.id)
        )
        if role == MembershipRole.REVIEWER:
            mine = await self.session.scalar(select(m.department_id).where(
                m.enterprise_id == eid, m.user_id == user.id, m.role == role, m.is_active.is_(True),
            ))
            if mine is None:
                raise _not_found()
            stmt = stmt.where((m.role == MembershipRole.HR) | (d.id == mine))
        return [
            EnterpriseStaffMember(
                user_id=uid, display_name=name, role=identity,
                department_id=did, department_name=department,
            )
            for uid, name, identity, did, department in await self.session.execute(stmt)
        ]

    async def create(self, request: EnterpriseCreate, user: User) -> EnterpriseEnrollment:
        if user.role not in {UserRole.ENTERPRISE, UserRole.ADMIN}:
            raise AppError("只有企业账号可以创建组织", code=4033, status_code=403)
        user_id = user.id
        # Existing clients create an owner. The HR registration flow starts a new team directly.
        role = (
            MembershipRole.HR
            if request.start_as_hr and user.role == UserRole.ENTERPRISE
            else MembershipRole.OWNER
        )
        for _ in range(8):
            enterprise = Enterprise(
                name=request.name,
                code=generate_enterprise_code(),
                description=request.description,
            )
            self.session.add(enterprise)
            try:
                await self.session.flush()
                member = EnterpriseMembership(
                    enterprise_id=enterprise.id,
                    user_id=user_id,
                    role=role,
                    is_active=True,
                )
                self.session.add(member)
                secret = await bind_key(self.session, member)
                await self.session.commit()
            except IntegrityError:
                await self.session.rollback()
                continue
            return EnterpriseEnrollment(
                **self._view(enterprise, role).model_dump(exclude={"can_manage_team"}),
                can_manage_team=True,
                identity_key=secret,
            )
        raise AppError("企业创建失败，请重试", code=4098, status_code=409)

    @staticmethod
    def _view(enterprise, role, department_id=None, department_name=None) -> EnterpriseView:
        return EnterpriseView(
            id=enterprise.id,
            name=enterprise.name,
            code=enterprise.code,
            description=enterprise.description,
            is_verified=enterprise.is_verified,
            role=role,
            department_id=department_id,
            department_name=department_name,
        )
