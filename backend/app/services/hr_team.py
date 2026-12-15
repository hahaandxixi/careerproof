"""Explicit enterprise invitations. An invitation alone never grants access."""

from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import MembershipRole, UserRole
from app.models.identity import Enterprise, HrInvitation, User
from app.models.identity import EnterpriseMembership as Member
from app.services.application_scope import iso_utc, memberships


def _missing():
    return AppError("未找到可操作的邀请或成员", code=4049, status_code=404)


def _conflict():
    return AppError("邀请已失效或成员状态已改变，请刷新后核对", code=4098, status_code=409)


class HrTeamService:
    def __init__(self, session: AsyncSession, actor: User):
        if not actor.is_active or actor.role != UserRole.ENTERPRISE:
            raise AppError("请使用企业账号管理 HR 成员", code=4033, status_code=403)
        self.db = session
        self.actor = actor.id

    async def read(self):
        groups = await self.db.execute(
            select(Enterprise.id, Enterprise.name, Member.role)
            .join(Member, Member.enterprise_id == Enterprise.id)
            .where(Member.user_id == self.actor, Member.is_active.is_(True))
            .order_by(Enterprise.created_at, Enterprise.id)
        )
        owned, joined = {}, []
        for eid, name, role in groups:
            org = {"enterpriseId": str(eid), "name": name}
            if role == MembershipRole.OWNER:
                owned[eid] = dict(org, members=[], pending=[])
            elif role == MembershipRole.HR:
                joined.append(org)

        pending = (
            select(HrInvitation)
            .where(HrInvitation.status == "pending", HrInvitation.expires_at > datetime.now(UTC))
            .order_by(HrInvitation.created_at, HrInvitation.id)
        )
        if owned:
            people = await self.db.execute(
                select(Member, User.display_name)
                .join(User, User.id == Member.user_id)
                .where(
                    Member.enterprise_id.in_(owned),
                    Member.role == MembershipRole.HR,
                    Member.is_active.is_(True),
                )
                .order_by(Member.created_at, Member.id)
            )
            for member, name in people:
                owned[member.enterprise_id]["members"].append(
                    {
                        "membershipId": str(member.id),
                        "userId": str(member.user_id),
                        "displayName": name,
                    }
                )
            sent = await self.db.execute(
                pending.add_columns(User.display_name)
                .join(User, User.id == HrInvitation.user_id)
                .where(HrInvitation.enterprise_id.in_(owned))
            )
            for invite, name in sent:
                owned[invite.enterprise_id]["pending"].append(
                    {
                        "invitationId": str(invite.id),
                        "userId": str(invite.user_id),
                        "displayName": name,
                        "expiresAt": iso_utc(invite.expires_at),
                    }
                )
        received = await self.db.execute(
            pending.add_columns(Enterprise.name)
            .join(Enterprise)
            .where(HrInvitation.user_id == self.actor)
        )
        return {
            "accountId": str(self.actor),
            "owned": list(owned.values()),
            "joined": joined,
            "invitations": [
                {
                    "invitationId": str(i.id),
                    "enterpriseId": str(i.enterprise_id),
                    "name": name,
                    "expiresAt": iso_utc(i.expires_at),
                }
                for i, name in received
            ],
        }

    async def _lock_owner(self, eid: UUID, owner: UUID):
        # Serialize membership changes for one enterprise, including the case
        # where the recipient has no membership row to lock yet.
        locked = await self.db.scalar(
            select(Enterprise.id)
            .where(
                Enterprise.id == eid, Enterprise.id.in_(memberships(owner, MembershipRole.OWNER))
            )
            .with_for_update()
        )
        if locked is None or not await self.db.scalar(
            select(Member.id)
            .join(User, User.id == Member.user_id)
            .where(
                Member.enterprise_id == eid,
                Member.user_id == owner,
                Member.role == MembershipRole.OWNER,
                Member.is_active.is_(True),
                User.role == UserRole.ENTERPRISE,
                User.is_active.is_(True),
            )
            .with_for_update(of=Member)
        ):
            raise _missing()

    async def _recipient(self, eid, uid):
        if not await self.db.scalar(
            select(User.id)
            .where(User.id == uid, User.role == UserRole.ENTERPRISE, User.is_active.is_(True))
            .with_for_update()
        ):
            raise _missing()
        member = await self.db.scalar(
            select(Member)
            .where(Member.enterprise_id == eid, Member.user_id == uid)
            .with_for_update()
        )
        if member and (member.is_active or member.role != MembershipRole.HR):
            raise _conflict()
        return member

    async def _finish(self, eid, action, resource):
        try:
            await self.db.flush()
            self.db.add(
                AuditLog(
                    actor_id=self.actor,
                    action="hr_team." + action,
                    resource_type=resource.__tablename__,
                    resource_id=str(resource.id),
                    details={"enterpriseId": str(eid), "userId": str(resource.user_id)},
                )
            )
            await self.db.commit()
        except IntegrityError as exc:
            await self.db.rollback()
            raise _conflict() from exc
        return await self.read()

    async def invite(self, eid: UUID, uid: UUID):
        await self._lock_owner(eid, self.actor)
        await self._recipient(eid, uid)
        now = datetime.now(UTC)
        existing = (
            HrInvitation.enterprise_id == eid,
            HrInvitation.user_id == uid,
            HrInvitation.status == "pending",
        )
        await self.db.execute(
            update(HrInvitation)
            .where(*existing, HrInvitation.expires_at <= now)
            .values(status="expired")
        )
        if await self.db.scalar(select(HrInvitation.id).where(*existing)):
            raise _conflict()
        invitation = HrInvitation(
            enterprise_id=eid,
            inviter_id=self.actor,
            user_id=uid,
            expires_at=now + timedelta(days=7),
        )
        self.db.add(invitation)
        return await self._finish(eid, "invite", invitation)

    async def decide(self, invitation_id: UUID, decision: str):
        scope = (
            HrInvitation.enterprise_id.in_(memberships(self.actor, MembershipRole.OWNER))
            if decision == "cancel"
            else HrInvitation.user_id == self.actor
        )
        invite = await self.db.scalar(
            select(HrInvitation).where(HrInvitation.id == invitation_id, scope)
        )
        if not invite:
            raise _missing()
        eid = invite.enterprise_id
        if decision != "decline":
            await self._lock_owner(eid, self.actor if decision == "cancel" else invite.inviter_id)
        member = await self._recipient(eid, self.actor) if decision == "accept" else None
        # Conditional write prevents replay even where SELECT FOR UPDATE is unavailable.
        result = await self.db.execute(
            update(HrInvitation)
            .where(
                HrInvitation.id == invitation_id,
                HrInvitation.status == "pending",
                HrInvitation.expires_at > datetime.now(UTC),
                scope,
            )
            .values(
                status={"accept": "accepted", "decline": "declined", "cancel": "cancelled"}[
                    decision
                ]
            )
            .execution_options(synchronize_session=False)
        )
        if result.rowcount != 1:
            raise _conflict()
        if decision == "accept":
            if member:
                # A delayed deactivation request for the old term must not apply here.
                member.id = uuid4()
                member.is_active = True
            else:
                self.db.add(Member(enterprise_id=eid, user_id=self.actor, role=MembershipRole.HR))
        return await self._finish(eid, decision, invite)

    async def deactivate(self, eid: UUID, membership_id: UUID):
        await self._lock_owner(eid, self.actor)
        member = await self.db.scalar(
            select(Member)
            .where(
                Member.id == membership_id,
                Member.enterprise_id == eid,
                Member.role == MembershipRole.HR,
                Member.is_active.is_(True),
            )
            .with_for_update()
        )
        if not member:
            raise _missing()
        member.is_active = False
        return await self._finish(eid, "deactivate", member)
