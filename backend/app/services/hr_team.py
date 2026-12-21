"""Only the selected administrator can manage the enterprise roster."""

from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import MembershipRole, UserRole
from app.models.identity import Enterprise, EnterpriseDepartment, User
from app.models.identity import EnterpriseMembership as Member
from app.services.meeting_team import release_member_work
from app.services.workspace import lock_enterprise, require_workspace


def _missing():
    return AppError("未找到可操作的成员", code=4049, status_code=404)


class HrTeamService:
    def __init__(self, session: AsyncSession, actor: User):
        if not actor.is_active or actor.role != UserRole.ENTERPRISE:
            raise AppError("请使用企业账号管理团队成员", code=4033, status_code=403)
        self.db = session
        self.user = actor

    async def read(self):
        eid, role = await require_workspace(self.db, self.user)
        result = {"accountId": str(self.user.id), "owned": [], "joined": [], "invitations": []}
        name = await self.db.scalar(select(Enterprise.name).where(Enterprise.id == eid))
        org = {"enterpriseId": str(eid), "name": name, "role": role.value}
        if role != MembershipRole.OWNER:
            result["joined"].append(org)
            return result
        rows = await self.db.execute(
            select(Member, User.display_name, EnterpriseDepartment.name)
            .join(User, User.id == Member.user_id)
            .outerjoin(
                EnterpriseDepartment,
                (EnterpriseDepartment.id == Member.department_id)
                & (EnterpriseDepartment.enterprise_id == eid),
            )
            .where(Member.enterprise_id == eid, Member.is_active.is_(True))
            .order_by(Member.created_at, Member.id)
        )
        members = [
            {
                "membershipId": str(member.id),
                "userId": str(member.user_id),
                "role": member.role.value,
                "displayName": display,
                "departmentName": department,
            }
            for member, display, department in rows
        ]
        result["owned"].append(dict(org, members=members, pending=[]))
        return result

    async def deactivate(self, eid: UUID, membership_id: UUID):
        if await require_workspace(self.db, self.user) != (eid, MembershipRole.OWNER):
            raise _missing()
        await lock_enterprise(self.db, eid)
        if await require_workspace(self.db, self.user) != (eid, MembershipRole.OWNER):
            raise _missing()
        member = await self.db.scalar(
            select(Member)
            .where(Member.enterprise_id == eid, Member.id == membership_id, Member.is_active)
            .with_for_update()
        )
        if not member:
            raise _missing()
        if member.role == MembershipRole.OWNER:
            another = await self.db.scalar(select(Member.id).where(
                Member.enterprise_id == eid, Member.id != member.id,
                Member.is_active, Member.role == MembershipRole.OWNER,
            ))
            if not another or member.user_id == self.user.id:
                raise AppError("不能停用自己或最后一名管理员", code=4098, status_code=409)
        member.is_active = False
        await self.db.flush()
        await release_member_work(self.db, member, self.user)
        self.db.add(AuditLog(
            actor_id=self.user.id, action="hr_team.deactivate",
            resource_type=member.__tablename__, resource_id=str(member.id),
            details={"enterpriseId": str(eid), "userId": str(member.user_id)},
        ))
        await self.db.commit()
        return await self.read()
