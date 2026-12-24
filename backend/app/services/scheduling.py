"""Transactional interview request creation and action workflow."""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import UUID

from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError
from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseMembership, StudentProfile, User
from app.models.recruitment import Application, ApplicationEvent, Job
from app.models.scheduling import SchedulingRequest
from app.schemas.scheduling import RequestAction, RequestForm
from app.services.application_scope import TEAM_CONSENT, access_role
from app.services.meeting_ops import (
    candidate_time,
    change_slot,
    finish_meeting,
    record_transition,
    remind_score,
    reserve_slot,
    submit_scores,
)
from app.services.meeting_read import (
    OPEN as ACTIVE_STATUSES,
)
from app.services.meeting_read import (
    active_hr_ids,
    focus_labels,
    get_request,
    latest_claimable_round,
    list_requests,
    request_stats,
)
from app.services.recruitment_feedback import opened_by_reviewer
from app.services.recruitment_result import has_final_result
from app.services.workspace import lock_enterprise, require_workspace
from app.tools.fixture_provenance import is_fixture_job


def _now() -> datetime:
    return datetime.now(UTC)


def _no_access() -> AppError:
    return AppError("面试安排不存在或无权访问", status_code=404, code=4049)


def _no_application() -> AppError:
    return AppError("投递不存在或无权访问", status_code=404, code=4049)


def _conflict(message: str) -> AppError:
    return AppError(message, code=4098, status_code=409)


def _invalid(message: str) -> AppError:
    return AppError(message, code=4224, status_code=422)


def _clean_location(value: str | None) -> str:
    location = " ".join((value or "").split())
    if not location:
        raise _invalid("请填写面试地点")
    if len(location) > 120:
        raise _invalid("面试地点过长")
    return location


def _clean_slots(values: list[str] | None) -> list[str]:
    if values is None:
        return []
    return [" ".join(value.split()) for value in values]


class SchedulingService:
    def __init__(self, session: AsyncSession):
        self.session = session

    async def list(self, user: User, application_id: UUID | None = None) -> list[dict]:
        return await list_requests(self.session, user, application_id)

    async def detail(self, user: User, request_id: UUID) -> dict:
        return await get_request(self.session, user, request_id)

    async def stats(self, user: User) -> dict:
        return await request_stats(self.session, user)

    async def _lock_application(self, application_id: UUID) -> Application | None:
        return await self.session.scalar(
            select(Application)
            .where(Application.id == application_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )

    async def _lock_job(self, job_id: UUID) -> Job | None:
        return await self.session.scalar(
            select(Job)
            .where(Job.id == job_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )

    async def _lock_request(self, request_id: UUID) -> SchedulingRequest | None:
        return await self.session.scalar(
            select(SchedulingRequest)
            .where(SchedulingRequest.id == request_id)
            .with_for_update()
            .execution_options(populate_existing=True)
        )

    async def _member_under_lock(
        self, enterprise_id: UUID, user: User, role: MembershipRole
    ) -> bool:
        current = await self.session.scalar(
            select(EnterpriseMembership.role)
            .join(User, User.id == EnterpriseMembership.user_id)
            .where(
                EnterpriseMembership.enterprise_id == enterprise_id,
                EnterpriseMembership.user_id == user.id,
                EnterpriseMembership.role == role,
                EnterpriseMembership.is_active.is_(True),
                User.is_active.is_(True),
                User.role == UserRole.ENTERPRISE,
            )
            .with_for_update(of=EnterpriseMembership)
        )
        return current == role

    async def _ensure_member(
        self,
        enterprise_id: UUID,
        user: User,
        role: MembershipRole,
        workspace_role: MembershipRole | None,
    ) -> None:
        if workspace_role != role:
            raise _no_access()
        if not await self._member_under_lock(enterprise_id, user, role):
            raise _no_access()

    async def _claim_conflict(self, req: SchedulingRequest, user: User) -> AppError:
        if req.assignee_hr_id == user.id:
            return _conflict("你已认领该候选人。请刷新待办。")
        name = await self.session.scalar(
            select(User.display_name)
            .join(EnterpriseMembership, User.id == EnterpriseMembership.user_id)
            .where(
                User.id == req.assignee_hr_id,
                User.is_active.is_(True),
                User.role == UserRole.ENTERPRISE,
                EnterpriseMembership.enterprise_id == req.enterprise_id,
                EnterpriseMembership.role == MembershipRole.HR,
                EnterpriseMembership.is_active.is_(True),
            )
        )
        if not name:
            return _conflict("该候选人的负责人已变更。请刷新待办。")
        return _conflict(f"该候选人已由 HR {' '.join(name.split())}认领。请刷新待办。")

    async def _student_owns(self, item: Application, user: User) -> bool:
        if user.role != UserRole.STUDENT or not user.is_active:
            return False
        owner_id = await self.session.scalar(
            select(StudentProfile.user_id).where(StudentProfile.id == item.student_id)
        )
        return owner_id == user.id

    @staticmethod
    def _check_version(item: Application, payload_version: int) -> None:
        if item.version != payload_version:
            raise _conflict("投递已更新，请刷新后再试")

    @staticmethod
    def _application_ready(item: Application, job: Job) -> bool:
        return bool(
            item.status != "withdrawn"
            and item.consent_at is not None
            and item.report_snapshot
            and job.enterprise_id is not None
            and not is_fixture_job(job)
        )

    async def _opened(self, item: Application) -> bool:
        if item.consent_version == TEAM_CONSENT:
            return await opened_by_reviewer(self.session, item)
        if item.status != "submitted":
            return True
        viewed = await self.session.scalar(
            select(ApplicationEvent.id)
            .where(
                ApplicationEvent.application_id == item.id,
                ApplicationEvent.event_type == "viewed",
            )
            .limit(1)
        )
        return viewed is not None

    @staticmethod
    def _expected_round(requests: list[SchedulingRequest]) -> int:
        if not requests:
            return 1
        highest = max(row.round_number for row in requests)
        latest = next(row for row in reversed(requests) if row.round_number == highest)
        if latest.status in {"cancelled", "revoked"}:
            return highest
        return highest + 1

    async def _check_locked_application(self, item: Application) -> None:
        if item.hr_archived_at is not None:
            raise _conflict("已归档的面试记录不可修改")
        if await has_final_result(self.session, item.id):
            raise _conflict("招聘结果已确认，无法新增或修改面试安排")

    async def create(self, application_id: UUID, payload: RequestForm, user: User) -> dict:
        if user.role != UserRole.ENTERPRISE or not user.is_active:
            raise AppError("仅已分配的面试官可以发起面试", code=4033, status_code=403)
        try:
            enterprise_id, workspace_role = await require_workspace(self.session, user)
            if workspace_role != MembershipRole.REVIEWER:
                raise AppError("仅已分配的面试官可以发起面试", code=4033, status_code=403)

            await lock_enterprise(self.session, enterprise_id)
            item = await self._lock_application(application_id)
            if item is None:
                raise _no_application()
            job = await self._lock_job(item.job_id)
            if (
                job is None
                or job.enterprise_id != enterprise_id
                or item.assigned_reviewer_id != user.id
                or await access_role(self.session, item, job, user) != MembershipRole.REVIEWER
                or is_fixture_job(job)
            ):
                raise _no_application()
            if not await self._member_under_lock(enterprise_id, user, MembershipRole.REVIEWER):
                raise _no_application()
            if item.status == "withdrawn" or item.consent_at is None or not item.report_snapshot:
                raise _no_application()

            self._check_version(item, payload.version)
            await self._check_locked_application(item)
            if item.review_decision:
                raise _conflict("已交 HR 核对结果，不能再发起面试。")
            if not await self._opened(item):
                raise _conflict("请先查看本次投递报告后再发起面试")

            existing = list(
                await self.session.scalars(
                    select(SchedulingRequest)
                    .where(SchedulingRequest.application_id == item.id)
                    .order_by(
                        SchedulingRequest.round_number,
                        SchedulingRequest.created_at,
                        SchedulingRequest.id,
                    )
                    .with_for_update()
                )
            )
            if any(row.status in ACTIVE_STATUSES for row in existing):
                raise _conflict("该投递已有进行中的面试安排")
            if payload.round_number != self._expected_round(existing):
                raise _conflict("请按顺序创建面试轮次")

            # Validate selected evidence strictly against the frozen snapshot.
            focus_labels(item, list(payload.focus_evidence_ids))

            active_hrs = set(await active_hr_ids(self.session, enterprise_id))
            if not active_hrs:
                raise _conflict("企业尚未配置有效 HR，请先配置 HR")
            if payload.hr_id is not None:
                if payload.hr_id not in active_hrs:
                    raise _invalid("指定的 HR 无效或不在该企业")
                hr_id: UUID | None = payload.hr_id
            elif job.hr_id is not None and job.hr_id in active_hrs:
                hr_id = job.hr_id
            elif len(active_hrs) == 1:
                hr_id = next(iter(active_hrs))
            else:
                hr_id = None

            now = _now()
            req = SchedulingRequest(
                application_id=item.id,
                enterprise_id=enterprise_id,
                round_number=payload.round_number,
                status="claimed" if hr_id is not None else "queued",
                created_by=user.id,
                assignee_hr_id=hr_id,
                interviewer_id=user.id,
                format=payload.format,
                duration_min=payload.duration_min,
                preferred_slots=_clean_slots(payload.preferred_slots),
                focus_evidence_ids=list(payload.focus_evidence_ids),
                internal_note=payload.internal_note,
                urgent=payload.urgent,
                feedback=None,
                candidate_message=None,
                invited_at=None,
                claimed_at=now if hr_id is not None else None,
                confirmed_at=None,
            )
            if hr_id is not None:
                item.hr_enterprise_id = enterprise_id
                item.assigned_hr_id = hr_id
            else:
                item.hr_enterprise_id = None
                item.assigned_hr_id = None
            if item.report_snapshot.get("screening") == "pending":
                item.report_snapshot = {**item.report_snapshot, "screening": "passed"}
            self.session.add(req)
            await self.session.flush()
            await record_transition(self.session, item, req, user, "create", None)
            await self.session.commit()
        except AppError:
            await self.session.rollback()
            raise
        except IntegrityError as exc:
            await self.session.rollback()
            raise _conflict("面试安排已存在或已更新，请刷新后重试") from exc
        return await get_request(self.session, user, req.id)

    async def _authorize_action(
        self,
        item: Application,
        job: Job,
        req: SchedulingRequest,
        user: User,
        workspace_role: MembershipRole | None,
        action: str,
    ) -> None:
        if action == "claim":
            await self._ensure_member(req.enterprise_id, user, MembershipRole.HR, workspace_role)
        elif action == "release":
            await self._ensure_member(req.enterprise_id, user, MembershipRole.HR, workspace_role)
            if req.status == "claimed":
                if req.assignee_hr_id != user.id:
                    raise _no_access()
            elif req.assignee_hr_id is not None and req.assignee_hr_id != user.id:
                raise _no_access()
        elif action == "reassign":
            await self._ensure_member(req.enterprise_id, user, MembershipRole.HR, workspace_role)
            if req.assignee_hr_id is not None and req.assignee_hr_id != user.id:
                raise _no_access()
        elif action in {"ask_update", "invite"}:
            await self._ensure_member(req.enterprise_id, user, MembershipRole.HR, workspace_role)
            if req.assignee_hr_id != user.id:
                raise _no_access()
        elif action == "update":
            await self._ensure_member(
                req.enterprise_id, user, MembershipRole.REVIEWER, workspace_role
            )
        elif action in {"confirm", "decline"}:
            if not await self._student_owns(item, user):
                raise _no_access()
        elif action == "reschedule":
            if user.role == UserRole.STUDENT:
                if not await self._student_owns(item, user):
                    raise _no_access()
            elif workspace_role == MembershipRole.REVIEWER:
                await self._ensure_member(
                    req.enterprise_id, user, MembershipRole.REVIEWER, workspace_role
                )
            elif workspace_role == MembershipRole.HR:
                await self._ensure_member(
                    req.enterprise_id, user, MembershipRole.HR, workspace_role
                )
                if req.assignee_hr_id != user.id:
                    raise _no_access()
            else:
                raise _no_access()
        elif action in {"cancel", "no_show"}:
            if user.role != UserRole.ENTERPRISE:
                raise _no_access()
            if workspace_role == MembershipRole.REVIEWER:
                await self._ensure_member(
                    req.enterprise_id, user, MembershipRole.REVIEWER, workspace_role
                )
            elif workspace_role == MembershipRole.HR:
                await self._ensure_member(
                    req.enterprise_id, user, MembershipRole.HR, workspace_role
                )
                if req.assignee_hr_id is not None and req.assignee_hr_id != user.id:
                    raise _no_access()
                if req.assignee_hr_id is None and req.status != "queued":
                    raise _no_access()
            else:
                raise _no_access()
        elif action in {"finish_interview", "score", "remind_score"}:
            if workspace_role == MembershipRole.HR:
                await self._ensure_member(
                    req.enterprise_id, user, MembershipRole.HR, workspace_role
                )
                if (
                    item.consent_version != TEAM_CONSENT
                    or req.assignee_hr_id != user.id
                    or item.assigned_hr_id != user.id
                    or item.hr_enterprise_id != req.enterprise_id
                ):
                    raise _no_access()
            else:
                await self._ensure_member(
                    req.enterprise_id, user, MembershipRole.REVIEWER, workspace_role
                )
        else:
            raise _invalid("不支持的面试安排操作")

    async def action(self, request_id: UUID, payload: RequestAction, user: User) -> dict | None:
        try:
            workspace_id: UUID | None = None
            workspace_role: MembershipRole | None = None
            if user.role == UserRole.ENTERPRISE:
                if not user.is_active:
                    raise _no_access()
                workspace_id, workspace_role = await require_workspace(self.session, user)
                if workspace_role == MembershipRole.OWNER:
                    raise _no_access()
            elif user.role == UserRole.STUDENT:
                if not user.is_active:
                    raise _no_access()
            else:
                raise _no_access()

            link = (
                await self.session.execute(
                    select(SchedulingRequest.application_id, SchedulingRequest.enterprise_id).where(
                        SchedulingRequest.id == request_id
                    )
                )
            ).first()
            if link is None:
                raise _no_access()
            application_id, request_enterprise = link

            if workspace_id is not None and workspace_id != request_enterprise:
                raise _no_access()
            await lock_enterprise(self.session, request_enterprise)
            item = await self._lock_application(application_id)
            if item is None:
                raise _no_access()
            job = await self._lock_job(item.job_id)
            req = await self._lock_request(request_id)
            if (
                job is None
                or req is None
                or req.application_id != item.id
                or req.enterprise_id != request_enterprise
                or job.enterprise_id != req.enterprise_id
            ):
                raise _no_access()
            if not self._application_ready(item, job):
                raise _no_access()

            action = payload.action
            if workspace_role == MembershipRole.REVIEWER and (
                item.assigned_reviewer_id != user.id or req.interviewer_id != user.id
                or await access_role(self.session, item, job, user) != MembershipRole.REVIEWER
            ):
                raise _no_access()
            if (
                workspace_role == MembershipRole.HR
                and item.consent_version == TEAM_CONSENT
                and action != "claim"
                and (
                    req.assignee_hr_id != user.id
                    or item.assigned_hr_id != user.id
                    or item.hr_enterprise_id != req.enterprise_id
                )
            ):
                raise _no_access()
            await self._authorize_action(item, job, req, user, workspace_role, action)
            if action == "claim" and req.assignee_hr_id is not None and req.status in (
                *ACTIVE_STATUSES, "completed",
            ):
                raise await self._claim_conflict(req, user)
            # A released historical round cannot transfer an already owned
            # application back to another HR, even with a fresh version.
            if (action == "claim" and req.assignee_hr_id is None
                    and item.assigned_hr_id is not None):
                raise _conflict("该候选人已有负责人。请刷新待办。")
            self._check_version(item, payload.version)
            if not (action == "claim" and req.status == "completed" and req.assignee_hr_id is None):
                await self._check_locked_application(item)

            previous = req.status
            now = _now()
            student = user.role == UserRole.STUDENT
            if action in {"confirm", "reschedule", "decline", "no_show"} or (
                action == "cancel" and previous in {"invited", "confirmed"}
            ):
                if previous not in {"invited", "confirmed"}:
                    raise _conflict("当前没有可操作的面试邀请，请刷新后核对")
                previous_start = await change_slot(self.session, req, action, now, student=student)

            if action == "claim":
                if req.assignee_hr_id is not None or req.status not in (
                    *ACTIVE_STATUSES,
                    "completed",
                ):
                    raise _conflict("该面试安排已被认领或状态已变化")
                claimed = await self.session.execute(
                    update(SchedulingRequest)
                    .where(
                        SchedulingRequest.id == req.id,
                        SchedulingRequest.assignee_hr_id.is_(None),
                        SchedulingRequest.status == previous,
                        latest_claimable_round(),
                    )
                    .values(
                        assignee_hr_id=user.id,
                        claimed_at=now,
                        status="claimed" if previous == "queued" else previous,
                    )
                    .execution_options(synchronize_session="fetch")
                )
                if claimed.rowcount != 1:
                    raise _conflict("该面试安排已更新。请刷新待办。")
                item.hr_enterprise_id = req.enterprise_id
                item.assigned_hr_id = user.id
            elif action == "release":
                if req.status != "claimed":
                    raise _conflict("仅已认领的面试安排可以退回队列")
                req.status = "queued"
                req.assignee_hr_id = None
                req.claimed_at = None
                item.hr_enterprise_id = None
                item.assigned_hr_id = None
            elif action == "reassign":
                if req.status not in {"queued", "claimed", "needs_update"}:
                    raise _conflict("当前状态不可重新分配 HR")
                active = set(await active_hr_ids(self.session, req.enterprise_id))
                if payload.hr_id not in active or payload.hr_id == user.id:
                    raise _invalid("指定的 HR 无效或不在该企业")
                if req.status == "queued":
                    req.status = "claimed"
                req.assignee_hr_id = payload.hr_id
                if req.claimed_at is None:
                    req.claimed_at = now
                item.hr_enterprise_id = req.enterprise_id
                item.assigned_hr_id = payload.hr_id
            elif action == "ask_update":
                if req.status != "claimed":
                    raise _conflict("仅待处理的面试安排可以请面试官补充")
                if payload.feedback is not None:
                    req.feedback = payload.feedback
                req.status = "needs_update"
                item.hr_enterprise_id = req.enterprise_id
                item.assigned_hr_id = req.assignee_hr_id
            elif action == "update":
                if req.status != "needs_update":
                    raise _conflict("当前面试安排无需面试官更新")
                if payload.preferred_slots is not None:
                    req.preferred_slots = _clean_slots(payload.preferred_slots)
                if payload.feedback is not None:
                    req.feedback = payload.feedback
                active = set(await active_hr_ids(self.session, req.enterprise_id))
                if req.assignee_hr_id in active:
                    req.status = "claimed"
                    item.hr_enterprise_id = req.enterprise_id
                    item.assigned_hr_id = req.assignee_hr_id
                else:
                    req.status = "queued"
                    req.assignee_hr_id = None
                    req.claimed_at = None
                    item.hr_enterprise_id = None
                    item.assigned_hr_id = None
            elif action == "invite":
                if item.assigned_reviewer_id != req.interviewer_id:
                    raise _conflict("请先为岗位重新分配核验人")
                if req.status not in {"claimed", "reschedule"}:
                    raise _conflict("当前状态不可发送面试邀请")
                if payload.starts_at is None or payload.starts_at.tzinfo is None:
                    raise _invalid("请填写带时区的面试时间")
                if payload.location is None:
                    raise _invalid("请填写面试地点")
                starts_at = payload.starts_at.astimezone(UTC)
                if starts_at <= now:
                    raise _conflict("预约时间必须晚于当前时间")
                location = _clean_location(payload.location)
                await reserve_slot(self.session, item, job, req, starts_at, location)
                req.status = "invited"
                req.invited_at = now
                req.confirmed_at = None
                req.candidate_message = payload.candidate_message
                item.hr_enterprise_id = req.enterprise_id
                item.assigned_hr_id = user.id
            elif action == "confirm":
                if req.status != "invited":
                    raise _conflict("当前面试邀请不可确认")
                req.status = "confirmed"
                req.confirmed_at = now
            elif action == "reschedule":
                req.status = "reschedule"
                req.confirmed_at = None
                if student and item.consent_version == TEAM_CONSENT:
                    req.preferred_slots = [
                        candidate_time(payload.preferred_slots, now, previous_start)
                    ]
                elif payload.preferred_slots is not None:
                    req.preferred_slots = _clean_slots(payload.preferred_slots)
                # The former invitation no longer applies. Only HR writes candidate-facing copy.
                req.candidate_message = (
                    payload.candidate_message if workspace_role == MembershipRole.HR else None
                )
            elif action in {"cancel", "decline", "no_show"}:
                if req.status not in ACTIVE_STATUSES:
                    raise _conflict("面试安排已结束，无法取消")
                # Cancelling a round preserves the handoff for closing and archiving.
                req.status = "cancelled"
                req.confirmed_at = None
                req.candidate_message = None
            elif action in {"finish_interview", "score", "remind_score"}:
                if req.status == "completed":
                    raise _conflict("评分已提交，不可修改")
                if req.status not in {"invited", "confirmed"}:
                    raise _conflict("请先由 HR 发送面试邀请")
                is_hr = workspace_role == MembershipRole.HR
                if action == "finish_interview":
                    await finish_meeting(self.session, item, req, user, hr=is_hr)
                elif action == "remind_score":
                    await remind_score(self.session, item, job, req, user, now, hr=is_hr)
                else:
                    values = payload.levels if is_hr else payload.scores
                    if values is None:
                        raise _invalid("HR 请选择四档评价" if is_hr else "用人部门请填写面试分数")
                    complete = await submit_scores(
                        self.session, item, req, user, values, payload.submit,
                        hr=is_hr, note=payload.rating_note,
                    )
                    if complete:
                        req.status = "completed"

            if action != "remind_score":
                await record_transition(self.session, item, req, user, action, previous)
            await self.session.commit()
        except AppError:
            await self.session.rollback()
            raise
        except IntegrityError as exc:
            await self.session.rollback()
            raise _conflict("面试安排已更新，请刷新后重试") from exc

        try:
            return await get_request(self.session, user, request_id)
        except AppError as exc:
            if exc.status_code == 404:
                return None
            raise
