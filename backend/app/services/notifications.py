"""Generic event notices; authorization is checked again before navigation."""

from datetime import UTC, datetime

from sqlalchemy import and_, func, or_, select, update

from app.core.exceptions import AppError
from app.models.enums import MembershipRole, UserRole
from app.models.identity import Enterprise, EnterpriseMembership, StudentProfile, User
from app.models.notification import Notification
from app.models.recruitment import Application, ApplicationEvent, HiringRound, Job
from app.models.scheduling import SchedulingRequest
from app.services.application_scope import (
    TEAM_CONSENT,
    access_role,
    department_jobs,
    member_role,
    memberships,
    visible_applications,
)
from app.services.meeting_read import OPEN, active_hr_ids
from app.services.recruitment_stage import recruitment_stage
from app.tools.fixture_provenance import fixture_job_ids, is_fixture_job

MESSAGES = {
    "submitted": "投递已提交",
    "viewed": "企业已查看",
    "downloaded": "企业已下载简历",
    "replied": "企业已回复",
    "withdrawn": "投递授权已撤回",
    "handoff": "投递已转交 HR",
    "revoked": "用人部门已撤回转交",
    "scheduled": "面试安排已更新",
    "team_queued": "用人部门发起了约面",
    "team_claimed": "HR 已认领约面请求",
    "team_needs_update": "HR 请你补充可面试时间",
    "team_invited": "HR 已发出面试邀请",
    "team_confirmed": "候选人已确认面试",
    "team_reschedule": "面试需要重新安排",
    "team_time_change": "候选人申请改期，请查看建议时间",
    "team_decline": "候选人已放弃本轮面试",
    "team_no_show": "本轮面试已标记为未出席",
    "team_decision": "请核对招聘结果",
    "team_feedback": "本轮已取消，请认领反馈",
    "team_rate": "请完成本轮面试评分",
    "team_completed": "面试评分已提交",
    "team_cancelled": "本轮面试已取消",
    "team_revoked": "投递授权已撤回",
    "final_result": "企业已确认招聘结果",
}


async def notify_application_event(session, item, event):
    # Caller holds the application/job lock. The event and all notices commit together.
    student = await session.get(StudentProfile, item.student_id)
    recipients = {student.user_id}
    if event.event_type in {"submitted", "withdrawn"}:
        job = await session.get(Job, item.job_id)
        managers = await session.scalars(
            select(EnterpriseMembership.user_id)
            .join(User)
            .where(
                EnterpriseMembership.enterprise_id == job.enterprise_id,
                EnterpriseMembership.is_active.is_(True),
                EnterpriseMembership.role == MembershipRole.REVIEWER,
                EnterpriseMembership.department_id.is_not(None),
                EnterpriseMembership.department_id == job.department_id,
                User.is_active.is_(True),
                User.role == UserRole.ENTERPRISE,
            )
        )
        recipients.update(managers)
        if (item.consent_version == TEAM_CONSENT and event.event_type == "submitted"
                and not (item.report_snapshot or {}).get("directResume")):
            recipients.update(await active_hr_ids(session, job.enterprise_id))
    session.add_all([Notification(event_id=event.id, recipient_id=uid) for uid in recipients])


def _current_reminder(user_id):
    # Only the last reminder for an unfinished, still assigned round is actionable.
    # Use the same predicate for counts, listings, mark-read and direct navigation.
    slot = HiringRound
    cards = slot.assessments
    return select(slot.id).where(
        slot.application_id == Application.id,
        slot.enterprise_id == Job.enterprise_id,
        slot.status == "draft",
        Application.status != "withdrawn",
        Application.hr_archived_at.is_(None),
        Application.consent_version == TEAM_CONSENT,
        Application.hr_enterprise_id == Job.enterprise_id,
        Application.assigned_reviewer_id == slot.interviewer_id,
        or_(
            and_(
                Application.assigned_hr_id == user_id,
                Application.assigned_reviewer_id == ApplicationEvent.actor_id,
                cards["technical"]["reminderType"].as_string() == ApplicationEvent.event_type,
            ),
            and_(
                Application.assigned_reviewer_id == user_id,
                Application.assigned_hr_id == ApplicationEvent.actor_id,
                cards["hr"]["reminderType"].as_string() == ApplicationEvent.event_type,
            ),
        ),
    ).correlate(Application, ApplicationEvent, Job).exists()


class NotificationService:
    def __init__(self, session):
        self.session = session

    @staticmethod
    def _recipient_scope(user):
        conditions = [Notification.recipient_id == user.id]
        if user.role == UserRole.STUDENT:
            fixture_events = (
                select(ApplicationEvent.id)
                .join(Application, Application.id == ApplicationEvent.application_id)
                .where(or_(
                    Application.job_id.in_(fixture_job_ids()),
                    ApplicationEvent.event_type.startswith("team_"),
                    ApplicationEvent.event_type.startswith("handoff:"),
                    ApplicationEvent.event_type.startswith("revoked:"),
                ))
            )
            conditions.append(Notification.event_id.not_in(fixture_events))
        elif user.role == UserRole.ENTERPRISE:
            # Never display another professional identity's unread count or messages.
            events = (
                select(ApplicationEvent.id)
                .join(Application, Application.id == ApplicationEvent.application_id)
                .join(Job, Job.id == Application.job_id)
                .where(or_(
                    ~ApplicationEvent.event_type.startswith("team_rate:"),
                    _current_reminder(user.id),
                ))
                .where(or_(
                    and_(department_jobs(user.id), or_(
                        Application.assigned_reviewer_id == user.id,
                        and_(Application.assigned_reviewer_id.is_(None),
                             ApplicationEvent.event_type == "submitted",
                             Application.status != "withdrawn"),
                    )),
                    and_(Job.enterprise_id.in_(memberships(user.id, MembershipRole.HR)),
                         or_(and_(ApplicationEvent.event_type == "submitted",
                                  Application.consent_version == TEAM_CONSENT,
                                  Application.status != "withdrawn"),
                             ApplicationEvent.event_type.startswith("team_"),
                             ApplicationEvent.event_type.startswith("handoff:"))),
                ))
            )
            conditions.append(Notification.event_id.in_(events))
        return conditions

    async def _owned(self, notification_id, user):
        row = await self.session.scalar(
            select(Notification).where(
                Notification.id == notification_id, *self._recipient_scope(user)
            )
        )
        if row is None:
            raise AppError("通知不存在或无权访问", status_code=404, code=4049)
        return row

    async def _target(self, row, user):
        event = await self.session.get(ApplicationEvent, row.event_id)
        item = await self.session.get(Application, event.application_id)
        job = await self.session.get(Job, item.job_id)
        if not item.consent_at or not item.report_snapshot:
            return event, None, job
        if user.role == UserRole.STUDENT:
            student = await self.session.get(StudentProfile, item.student_id)
            if student.user_id == user.id and not is_fixture_job(job):
                return event, f"/applications#application-{item.id}", job
        elif user.role == UserRole.ENTERPRISE and item.status != "withdrawn":
            # Events are historical. Use today's authorization and stage when the
            # recipient opens a notice, even if a later round has started.
            role = await access_role(self.session, item, job, user)
            if event.event_type.startswith("team_rate:"):
                number = event.event_type.split(":")[1]
                query = f"?applicationId={item.id}&round={number}"
                if role == MembershipRole.HR:
                    return event, f"/recruitment{query}#score", job
                if role == MembershipRole.REVIEWER:
                    return event, f"/jobs/{job.id}/applications{query}#technical-score", job
                return event, None, job
            if role is None:
                if (
                    item.consent_version == TEAM_CONSENT
                    and await member_role(self.session, job, user) == MembershipRole.HR
                ):
                    # Non-owners can follow the team progress row, never a report URL.
                    queued = item.assigned_hr_id is None and event.event_type.startswith("team_")
                    section = "#schedule" if queued else ""
                    if event.event_type.startswith(("team_decision:", "team_feedback:")):
                        section = "#feedback"
                    return event, f"/recruitment?applicationId={item.id}{section}", job
                if event.event_type == "submitted" and item.assigned_reviewer_id is None:
                    # _recipient_scope limits this to the department's shared queue.
                    return event, "/", job
                return event, None, job
            stage = await self.session.scalar(
                select(recruitment_stage(datetime.now(UTC)))
                .select_from(Application)
                .join(Job, Application.job_id == Job.id)
                .where(Application.id == item.id)
            )
            if role == MembershipRole.HR:
                root = f"/recruitment?applicationId={item.id}"
                # A new submission opens its authorized record. Meeting and
                # handoff notices open the corresponding work on this candidate.
                if event.event_type == "submitted":
                    return event, root, job
                section = {
                    "arrange": "#schedule", "interview": "#schedule",
                    "rate": "#score", "feedback": "#feedback", "archived": "#archive",
                }.get(stage, "")
                return event, root + section, job
            root = f"/jobs/{job.id}/applications"
            if event.event_type.startswith("team_"):
                section = {
                    "arrange": "technical-handoff", "interview": "technical-handoff",
                    "rate": "technical-score", "feedback": "technical-history",
                    "archived": "technical-history",
                }.get(stage)
                if stage == "feedback" and (
                    (item.consent_version == TEAM_CONSENT and not item.review_decision)
                    or event.event_type.startswith((
                        "team_cancelled:", "team_decline:", "team_no_show:",
                    ))
                ):
                    # A first cancellation has no score history. After two
                    # submissions a reviewer still needs to send their decision.
                    section = "technical-handoff"
                if section:
                    return event, f"{root}?applicationId={item.id}#{section}", job
            return event, f"{root}#application-{item.id}", job
        return event, None, job

    async def count(self, user):
        return await self.session.scalar(
            select(func.count())
            .select_from(Notification)
            .where(*self._recipient_scope(user), Notification.read_at.is_(None))
        )

    async def _accessible_job_contexts(self, user, application_ids):
        if not application_ids:
            return {}
        query = (
            select(Application.id, Application.report_snapshot, Job.id, Job.title, Job.company_name)
            .join(Job, Job.id == Application.job_id)
            .where(Application.id.in_(application_ids), Application.consent_at.is_not(None))
        )
        if user.role == UserRole.STUDENT:
            query = query.join(StudentProfile, StudentProfile.id == Application.student_id).where(
                StudentProfile.user_id == user.id, Job.id.not_in(fixture_job_ids())
            )
        elif user.role == UserRole.ENTERPRISE:
            query = query.join(Enterprise, Enterprise.id == Job.enterprise_id).where(
                Application.status != "withdrawn",
                or_(
                    visible_applications(user.id),
                    and_(Job.enterprise_id.in_(memberships(user.id, MembershipRole.HR)),
                         Application.consent_version == TEAM_CONSENT),
                    and_(department_jobs(user.id), Application.assigned_reviewer_id.is_(None)),
                    and_(Job.enterprise_id.in_(memberships(user.id, MembershipRole.HR)),
                         Application.id.in_(select(SchedulingRequest.application_id).where(
                             SchedulingRequest.assignee_hr_id.is_(None),
                             SchedulingRequest.status.in_((*OPEN, "completed")),
                             SchedulingRequest.enterprise_id == Job.enterprise_id,
                         ).correlate(Job))),
                ),
            )
        else:
            return {}

        # Load each snapshot once and check its truthiness just as _target does.
        rows = await self.session.execute(query)
        return {
            application_id: {"jobId": str(job_id), "jobTitle": title, "companyName": company_name}
            for application_id, snapshot, job_id, title, company_name in rows
            if snapshot
        }

    async def list(self, user, page, page_size, unread_only):
        conditions = self._recipient_scope(user)
        if unread_only:
            conditions.append(Notification.read_at.is_(None))
        total = await self.session.scalar(
            select(func.count()).select_from(Notification).where(*conditions)
        )
        page = min(page, max(1, (total + page_size - 1) // page_size))
        items = []
        response = {
            "items": items,
            "total": total,
            "page": page,
            "pageSize": page_size,
            "unreadCount": total,
        }
        if total == 0:
            return response

        result = await self.session.execute(
            select(Notification, ApplicationEvent.event_type, ApplicationEvent.application_id)
            .join(ApplicationEvent, ApplicationEvent.id == Notification.event_id)
            .where(*conditions)
            .order_by(Notification.created_at.desc(), Notification.id.desc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
        rows = result.all()
        job_contexts = await self._accessible_job_contexts(
            user, {application_id for _, _, application_id in rows}
        )
        for row, event_type, application_id in rows:
            job_context = job_contexts.get(application_id)
            # Never store or expose candidate identity, evidence or reply text in a notice.
            title = MESSAGES.get(event_type.split(":")[0], "投递状态已更新")
            if user.role == UserRole.ENTERPRISE and event_type == "submitted":
                title = "新投递"
            if job_context is None:
                title = "投递授权已撤回或当前已无访问权限"
            items.append(
                {
                    "id": str(row.id),
                    "type": event_type,
                    "title": title,
                    "createdAt": row.created_at.isoformat(),
                    "readAt": row.read_at.isoformat() if row.read_at else None,
                    "accessible": job_context is not None,
                    **(job_context or {}),
                }
            )
        if not unread_only:
            response["unreadCount"] = await self.count(user)
        return response

    async def read(self, notification_id, user):
        await self._owned(notification_id, user)
        await self.session.execute(
            update(Notification)
            .where(
                Notification.id == notification_id,
                *self._recipient_scope(user),
                Notification.read_at.is_(None),
            )
            .values(read_at=datetime.now(UTC))
        )
        await self.session.commit()
        return {"unreadCount": await self.count(user)}

    async def read_all(self, user):
        await self.session.execute(
            update(Notification)
            .where(*self._recipient_scope(user), Notification.read_at.is_(None))
            .values(read_at=datetime.now(UTC))
        )
        await self.session.commit()
        return {"unreadCount": await self.count(user)}

    async def target(self, notification_id, user):
        row = await self._owned(notification_id, user)
        _event, href, _job = await self._target(row, user)
        if href is None:
            raise AppError("投递已撤回或当前无访问权限，请刷新通知", status_code=404, code=4049)
        return {"href": href}
