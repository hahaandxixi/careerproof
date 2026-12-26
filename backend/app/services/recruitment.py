"""Company-scoped handoff, scheduled interviews and archived assessments."""

import csv
import io
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from sqlalchemy import and_, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import aliased

from app.agents.provider import redact_external_text
from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import MembershipRole, UserRole
from app.models.identity import (
    Enterprise,
    EnterpriseDepartment,
    EnterpriseMembership,
    StudentProfile,
    User,
)
from app.models.notification import Notification
from app.models.recruitment import Application, ApplicationEvent, HiringRound, Job
from app.models.scheduling import SchedulingRequest
from app.services.application_scope import (
    TEAM_CONSENT,
    granted_to_hr,
    hr_roster_scope,
    iso_utc,
    masked_candidate,
    member_role,
    memberships,
    revoke_handoff,
)
from app.services.applications import ApplicationService
from app.services.interview_assessments import HR_AXES, rating_view
from app.services.meeting_read import OPEN, active_hr_ids
from app.services.recruitment_feedback import assign_feedback, claim_feedback, opened_by_reviewer
from app.services.recruitment_result import (
    FINAL_RESULT_EVENT,
    INTERVIEW_RESULTS,
    confirmed_result_kind,
    final_result_view,
    has_final_result,
    result_options,
    submitted_rounds_started,
)
from app.services.recruitment_stage import RecruitmentStage, recruitment_stage
from app.services.workspace import current_workspace, lock_enterprise


def _require(condition, message):
    if not condition:
        raise AppError(message, code=4098, status_code=409)


def _now():
    return datetime.now(UTC)


def _csv_text(value):
    # Keep names and titles as text, even when opened by a spreadsheet.
    value = " ".join((value or "").split()).lstrip("\ufeff").lstrip()
    return "'" + value if value.startswith(("=", "+", "-", "@", "＝", "＋", "－", "＠")) else value


def _summary(item, job, candidate, rounds, result_event=None, *, viewer_id=None):
    return {
        "applicationId": str(item.id),
        "jobId": str(job.id),
        "candidateId": str(candidate.id),
        "name": candidate.display_name,
        "jobTitle": job.title,
        "version": item.version,
        "archived": item.hr_archived_at is not None,
        "teamReview": item.consent_version == TEAM_CONSENT,
        **({"directResume": True} if (item.report_snapshot or {}).get("directResume") else {}),
        "awaitingInterviewStart": not submitted_rounds_started(
            (row for row in rounds if row.enterprise_id == job.enterprise_id), _now()
        ),
        "finalResult": final_result_view([result_event], item.result_message)
        if result_event else None,
        "reviewDecision": item.review_decision,
        "replyKind": item.reply_kind,
        "replyText": item.reply_text,
        "reviewed": item.status in {"viewed", "downloaded", "replied"},
        "rounds": [
            {
                "roundNumber": r.round_number,
                "startsAt": "" if r.status == "cancelled" else iso_utc(r.starts_at),
                "location": r.location if r.status != "cancelled" else "",
                "status": r.status,
                "ratings": rating_view(item, r, viewer_id) if r.assessments else None,
                **({"interviewReport": r.assessments["roundReport"]} if (
                    r.status == "submitted" and (r.assessments or {}).get("roundReport")
                ) else {}),
                **({"hrReview": r.assessments["hrOnly"]} if (
                    r.assessments and "hrOnly" in r.assessments
                    and item.consent_version != TEAM_CONSENT and r.status != "cancelled"
                ) else {}),
                "scores": r.scores if (
                    r.status == "submitted"
                    or r.status == "draft" and item.consent_version != TEAM_CONSENT
                ) else None,
            }
            for r in rounds
            if r.enterprise_id == job.enterprise_id
        ],
    }


def _team_progress(item, job, candidate, stage, owner_name):
    # Explicit allowlist: adding fields to _summary must never expand team access.
    return {
        "applicationId": str(item.id),
        "jobId": str(job.id),
        "jobTitle": job.title,
        "version": item.version,
        "stage": stage,
        "archived": item.hr_archived_at is not None,
        "teamReview": item.consent_version == TEAM_CONSENT,
        "managedByAnotherHr": True,
        "assignedHrName": owner_name or "待认领",
        "awaitingHrClaim": item.assigned_hr_id is None,
        "name": masked_candidate(candidate.display_name),
        "candidateId": "",
        "rounds": [],
        "reviewed": False,
        "replyKind": None,
        "replyText": None,
    }


class RecruitmentService:
    def __init__(self, session):
        self.session = session
        self.applications = ApplicationService(session)

    async def _locked(self, application_id, actor, payload, role, *, export=False, archive=False):
        scope = current_workspace(actor.id)
        if scope:
            await lock_enterprise(self.session, scope[0])
        item, job = await self.applications._access(
            application_id, actor, enterprise=True, lock=True
        )
        if await member_role(self.session, job, actor) != role:
            raise AppError("投递不存在或无权访问", status_code=404, code=4049)
        _require(item.version == payload.version, "投递已更新，请刷新后再试")
        if role == MembershipRole.HR and not export:
            _require(not item.hr_archived_at, "已归档的面试记录不可修改")
            if not archive:
                _require(
                    not await has_final_result(self.session, item.id),
                    "招聘结果已确认，无法再次确认或修改面试记录",
                )
        if role == MembershipRole.HR:
            # A foreign round must not occupy a local sequence number, qualify
            # for archiving, or be silently overwritten during a reschedule.
            foreign_round = await self.session.scalar(
                select(HiringRound.id).where(
                    HiringRound.application_id == item.id,
                    HiringRound.enterprise_id != job.enterprise_id,
                ).limit(1)
            )
            _require(not foreign_round, "面试记录归属不一致，请联系管理员核对")
        return item, job

    async def _record(
        self, item, actor, action, *, number=None, notice=None, previous=None, notify_hrs=None,
    ):
        item.version += 1
        details = {"round": number, "version": item.version, "previousStart": previous}
        if action == FINAL_RESULT_EVENT:
            details = {"kind": notice, "version": item.version}
        elif action == "team_decision":
            details = {"kind": item.review_decision, "version": item.version}
        self.session.add(
            AuditLog(
                actor_id=actor.id,
                action="recruitment." + action,
                resource_type="application",
                resource_id=str(item.id),
                details=details,
            )
        )
        if notice:
            # Only a final result uses the single, unique event key across all versions.
            event = ApplicationEvent(
                id=uuid4(),
                application_id=item.id,
                actor_id=actor.id,
                event_type=action if action == FINAL_RESULT_EVENT else f"{action}:{item.version}",
                detail=notice,
            )
            self.session.add(event)
            await self.session.flush()
            recipients = set(notify_hrs or [])
            if action not in {"handoff", "revoked", "team_decision"}:
                student = await self.session.get(StudentProfile, item.student_id)
                recipients.add(student.user_id)
            if action == "handoff":
                members = await self.session.scalars(
                    select(EnterpriseMembership.user_id).where(
                        EnterpriseMembership.enterprise_id == item.hr_enterprise_id,
                        EnterpriseMembership.is_active.is_(True),
                        EnterpriseMembership.role == MembershipRole.HR,
                    )
                )
                recipients.update(members)
            for recipient in recipients:
                self.session.add(Notification(event_id=event.id, recipient_id=recipient))
        await self.session.flush()

    async def _check_request(self, item, *, legacy=False):
        if legacy:
            _require(item.consent_version != TEAM_CONSENT, "请由用人部门先发起约面，HR 再发送邀请")
        query = select(SchedulingRequest.id).where(SchedulingRequest.application_id == item.id)
        if not legacy:
            query = query.where(SchedulingRequest.status.in_(OPEN))
        _require(not await self.session.scalar(query.limit(1)), "请先在约面请求中处理本次面试")

    async def handoff(self, application_id, actor, payload):
        item, job = await self._locked(application_id, actor, payload, MembershipRole.REVIEWER)
        await self._check_request(item)
        _require(item.consent_version != TEAM_CONSENT, "请通过发起约面将初筛通过的投递交给 HR")
        active = item.hr_enterprise_id == job.enterprise_id
        if payload.transferred != active:
            if payload.transferred:
                _require(item.status in {"viewed", "downloaded", "replied"}, "请先核对本次授权报告")
                active_hrs = await active_hr_ids(self.session, job.enterprise_id)
                _require(active_hrs, "请联系管理员先配置 HR")
                # Only a legacy handoff can be reinstated here. Restore an
                # existing signed review to its active author, never the team.
                previous = await self.session.scalar(
                    select(HiringRound.assessed_by)
                    .where(
                        HiringRound.application_id == item.id,
                        HiringRound.enterprise_id == job.enterprise_id,
                        HiringRound.status == "submitted",
                    )
                    .order_by(HiringRound.round_number.desc()).limit(1)
                )
                item.assigned_hr_id = previous if previous in active_hrs else None
                item.hr_enterprise_id = job.enterprise_id
                action, text = "handoff", "用人部门已将本次投递转交 HR"
            else:
                await revoke_handoff(self.session, item)
                action, text = "revoked", "用人部门已撤回转交，未完成的面试安排已取消"
            await self._record(item, actor, action, notice=text)
        result = await self.applications.view(item, job, viewer=actor)
        await self.session.commit()
        return result

    async def _rounds(self, ids):
        by_id = {}
        if ids:
            rows = await self.session.scalars(
                select(HiringRound)
                .join(Application, Application.id == HiringRound.application_id)
                .join(Job, Job.id == Application.job_id)
                .where(
                    HiringRound.application_id.in_(ids),
                    HiringRound.enterprise_id == Job.enterprise_id,
                )
                .order_by(HiringRound.round_number)
            )
            for row in rows:
                by_id.setdefault(row.application_id, []).append(row)
        return by_id

    async def roster(
        self, actor, *, access_only=False, page=None, page_size=25, q=None, job_id=None,
        application_id=None, stage: RecruitmentStage | None = None, mine=False,
    ):
        allowed = memberships(actor.id, MembershipRole.HR)
        if (
            actor.role != UserRole.ENTERPRISE
            or not actor.is_active
            or not await self.session.scalar(allowed.limit(1))
        ):
            raise AppError("需要有效的 HR 成员身份", code=4033, status_code=403)
        authorized = (Job.enterprise_id.in_(allowed), hr_roster_scope(actor.id))
        detailed = granted_to_hr(Job.enterprise_id, actor.id)
        owner = aliased(User)
        filters = list(authorized)
        if mine:
            filters.append(Application.assigned_hr_id == actor.id)
        keyword = (q or "").strip()
        if keyword:
            filters.append(
                or_(
                    and_(detailed, User.display_name.icontains(keyword, autoescape=True)),
                    Job.title.icontains(keyword, autoescape=True),
                )
            )
        if job_id is not None:
            filters.append(Application.job_id == job_id)
        if application_id is not None:
            filters.append(Application.id == application_id)
        stage_value = recruitment_stage(_now())
        if stage:
            filters.append(stage_value == stage)

        def scoped(statement, conditions, *, events=False):
            statement = (
                statement
                .select_from(Application)
                .join(Job, Job.id == Application.job_id)
                .join(StudentProfile, StudentProfile.id == Application.student_id)
                .join(User, User.id == StudentProfile.user_id)
            )
            if events:
                statement = statement.outerjoin(
                    owner, owner.id == Application.assigned_hr_id
                ).outerjoin(
                    ApplicationEvent,
                    and_(
                        ApplicationEvent.application_id == Application.id,
                        ApplicationEvent.event_type == FINAL_RESULT_EVENT,
                    ),
                )
            return statement.where(*conditions)

        paged = page is not None
        total = None
        offset = 0
        if paged:
            counts = select(func.count(Application.id))
            if not access_only:
                counts = counts.add_columns(func.count(Application.id).filter(detailed))
            totals = (await self.session.execute(scoped(counts, filters))).one()
            total = totals[0]
            offset = min((page - 1) * page_size, 1 << 62)
        if access_only:
            # No identity, material, appointment or score payload on a periodic check.
            statement = (
                scoped(select(Application.id, Application.version), filters)
                .order_by(Application.created_at.desc(), Application.id.asc())
            )
            if paged:
                statement = statement.limit(page_size).offset(offset)
            visible = await self.session.execute(statement)
            versions = {str(aid): version for aid, version in visible}
            if paged:
                return {
                    "versions": versions,
                    "total": total,
                    "page": page,
                    "page_size": page_size,
                }
            return {"versions": versions}
        department = (
            select(EnterpriseDepartment.name)
            .where(
                EnterpriseDepartment.id == Job.department_id,
                EnterpriseDepartment.enterprise_id == Job.enterprise_id,
            )
            .correlate(Job)
            .scalar_subquery()
        )
        statement = (
            scoped(
                select(Application, Job, User, ApplicationEvent, stage_value, department,
                       detailed, owner.display_name), filters, events=True
            )
            .order_by(Application.created_at.desc(), Application.id.asc())
        )
        if paged:
            statement = statement.limit(page_size).offset(offset)
        rows = (await self.session.execute(statement)).all()
        grouped = await self._rounds(
            [item.id for item, *_, can_read, _name in rows if can_read]
        )
        items = [
            dict(
                {
                    **_summary(
                        item, job, user, grouped.get(item.id, []), event, viewer_id=actor.id
                    ),
                    "stage": current,
                }
                if can_read
                else _team_progress(item, job, user, current, owner_name),
                departmentName=department_name,
            )
            for item, job, user, event, current, department_name, can_read, owner_name in rows
        ]
        if paged:
            options = (
                await self.session.execute(
                    scoped(select(Job.id, Job.title), authorized)
                    .distinct()
                    .order_by(Job.title, Job.id)
                )
            ).all()
            return {
                "items": items,
                "visibleMaterialCount": totals[1],
                "jobs": [
                    {"id": str(option_id), "title": title}
                    for option_id, title in options
                ],
                "total": total,
                "page": page,
                "page_size": page_size,
            }
        return {"items": items}

    async def _result_event(self, application_id):
        return await self.session.scalar(
            select(ApplicationEvent).where(
                ApplicationEvent.application_id == application_id,
                ApplicationEvent.event_type == FINAL_RESULT_EVENT,
            )
        )

    async def _finish(self, item, job):
        student = await self.session.get(StudentProfile, item.student_id)
        candidate = await self.session.get(User, student.user_id)
        rounds = (await self._rounds([item.id])).get(item.id, [])
        await self.session.flush()
        result = _summary(item, job, candidate, rounds, await self._result_event(item.id))
        result["departmentName"] = (
            await self.session.scalar(
                select(EnterpriseDepartment.name).where(
                    EnterpriseDepartment.id == job.department_id,
                    EnterpriseDepartment.enterprise_id == job.enterprise_id,
                )
            )
            if job.department_id
            else None
        )
        result["stage"] = await self.session.scalar(
            select(recruitment_stage(_now()))
            .select_from(Application)
            .join(Job, Application.job_id == Job.id)
            .where(Application.id == item.id)
        )
        await self.session.commit()
        return result

    async def schedule(self, application_id, number, actor, payload):
        item, job = await self._locked(application_id, actor, payload, MembershipRole.HR)
        await self._check_request(item, legacy=True)
        start = payload.starts_at.astimezone(UTC)
        _require(start > _now(), "预约时间必须晚于当前时间")
        # Serialize room checks within one organization, including different applications.
        await self.session.scalar(
            select(Enterprise.id).where(Enterprise.id == job.enterprise_id).with_for_update()
        )
        # An applicant may interview with multiple companies. Share only availability.
        await self.session.scalar(
            select(StudentProfile.id).where(StudentProfile.id == item.student_id).with_for_update()
        )
        rounds = (await self._rounds([item.id])).get(item.id, [])
        current = next((r for r in rounds if r.round_number == number), None)
        if number < 1 or number > len(rounds) + 1:
            raise AppError("请按顺序创建面试轮次", code=4098, status_code=409)
        if current:
            _require(current.status != "submitted", "已提交的面试轮次不可改约")
        if number > 1:
            last = rounds[number - 2]
            _require(last.status == "submitted", "请先提交上一轮评分")
            _require(
                start >= datetime.fromisoformat(iso_utc(last.starts_at)) + timedelta(hours=1),
                "新一轮需在上一轮结束之后",
            )
        if current and current.status == "cancelled":
            _require(number == len(rounds), "只能重新安排最后一个已取消的轮次")
        hour = timedelta(hours=1)
        overlaps = [
            HiringRound.status != "cancelled",
            Application.status != "withdrawn",
            HiringRound.enterprise_id == Job.enterprise_id,
            HiringRound.starts_at > start - hour,
            HiringRound.starts_at < start + hour,
        ]
        if current:
            overlaps.append(HiringRound.id != current.id)
        occupied = await self.session.scalar(
            select(HiringRound.id)
            .join(Application, Application.id == HiringRound.application_id)
            .join(Job, Job.id == Application.job_id)
            .where(*overlaps, Application.student_id == item.student_id)
            .limit(1)
        )
        _require(not occupied, "当前时段不可预约，请选择其他时间")
        rooms = await self.session.scalars(
            select(HiringRound.location)
            .join(Application, Application.id == HiringRound.application_id)
            .join(Job, Job.id == Application.job_id)
            .where(*overlaps, HiringRound.enterprise_id == job.enterprise_id)
        )
        location = " ".join(payload.location.split())
        for room in rooms:
            _require(room.casefold() != location.casefold(), "该场地在此时段已有面试")
        previous = iso_utc(current.starts_at) if current else None
        if current is None:
            current = HiringRound(
                application_id=item.id,
                enterprise_id=job.enterprise_id,
                round_number=number,
                status="pending",
            )
            self.session.add(current)
        if current.status == "cancelled":
            current.status = "pending"
        # Legacy scheduling does not have a separate queue claim.
        item.assigned_hr_id = actor.id
        current.starts_at, current.location = start, location
        await self._record(
            item,
            actor,
            "scheduled",
            number=number,
            previous=previous,
            notice=f"第 {number} 轮面试安排已更新，请在投递记录中查看",
        )
        return await self._finish(item, job)

    async def score(self, application_id, number, actor, payload):
        item, job = await self._locked(application_id, actor, payload, MembershipRole.HR)
        await self._check_request(item, legacy=True)
        current = await self.session.scalar(
            select(HiringRound).where(
                HiringRound.application_id == item.id,
                HiringRound.round_number == number,
                HiringRound.enterprise_id == job.enterprise_id,
            )
        )
        _require(current and current.status in {"pending", "draft"}, "该轮尚未预约或已结束")
        if payload.levels is not None:
            # Legacy applications have no technical card. Never count a lone HR
            # evaluation as a completed two-party interview.
            current.assessments = {
                "hrOnly": {"levels": payload.levels, "note": payload.rating_note}
            }
        else:
            _require(not current.assessments, "请刷新后选择 HR 评价档位")
        current.status = "submitted" if payload.submit else "draft"
        current.scores = payload.scores
        current.assessed_by = actor.id
        await self._record(item, actor, current.status, number=number)
        return await self._finish(item, job)

    async def review_decision(self, application_id, actor, payload):
        item, job = await self._locked(application_id, actor, payload, MembershipRole.REVIEWER)
        _require(item.consent_version == TEAM_CONSENT, "该投递请沿用原先的转交流程。")
        _require(not item.hr_archived_at and not await has_final_result(self.session, item.id),
                 "本次招聘已结束。")
        _require(not item.review_decision, "已向 HR 提交意见，请刷新查看。")
        _require(await opened_by_reviewer(self.session, item), "请先打开授权报告，核对材料。")
        await self._check_request(item)
        rounds = (await self._rounds([item.id])).get(item.id, [])
        _require(
            payload.kind in result_options(rounds) and submitted_rounds_started(rounds, _now()),
            "请核对面试进度。面试后需等双方交齐评分，才能提交通过或未通过建议。",
        )
        if item.report_snapshot.get("screening") == "pending":
            _require(payload.kind == "closed_without_interview", "请先完成部门初筛。")
            item.report_snapshot = {**item.report_snapshot, "screening": "declined"}
            item.review_decision = payload.kind
            item.result_message = "本次申请未通过部门初筛，感谢你的投递。"
            await self._record(item, actor, FINAL_RESULT_EVENT, notice=payload.kind)
            result = await self.applications.view(item, job, viewer=actor)
            await self.session.commit()
            return result
        recipients = await assign_feedback(self.session, item, job)
        item.review_decision = payload.kind
        await self._record(item, actor, "team_decision", notice="请核对招聘结果",
                           notify_hrs=recipients)
        result = await self.applications.view(item, job, viewer=actor)
        await self.session.commit()
        return result

    async def claim_feedback(self, application_id, actor, payload):
        item, job = await claim_feedback(self.session, application_id, actor, payload.version)
        await self._record(item, actor, "claim_feedback")
        result = await self._finish(item, job)
        return {**result, "managedByAnotherHr": False, "awaitingHrClaim": False}

    async def confirm_result(self, application_id, actor, payload):
        item, job = await self._locked(application_id, actor, payload, MembershipRole.HR)
        await self._check_request(item)
        # Serialize this irreversible decision with membership deactivation.
        membership = await self.session.scalar(
            select(EnterpriseMembership.id)
            .join(User, User.id == EnterpriseMembership.user_id)
            .where(
                EnterpriseMembership.enterprise_id == job.enterprise_id,
                EnterpriseMembership.user_id == actor.id,
                EnterpriseMembership.role == MembershipRole.HR,
                EnterpriseMembership.is_active.is_(True),
                User.is_active.is_(True),
                User.role == UserRole.ENTERPRISE,
            )
            .with_for_update(of=EnterpriseMembership)
        )
        if not membership:
            raise AppError("投递不存在或无权访问", status_code=404, code=4049)
        rounds = (await self._rounds([item.id])).get(item.id, [])
        try:
            kind = confirmed_result_kind(rounds, payload.kind, payload.confirmed)
        except ValueError as exc:
            raise AppError(str(exc), code=4098, status_code=409) from exc
        _require(
            submitted_rounds_started(rounds, _now()),
            "尚有已评分的面试未到开始时间，暂不能确认招聘结果",
        )
        if item.consent_version == TEAM_CONSENT:
            if kind == "closed_without_interview" and not item.review_decision:
                cancelled = await self.session.scalar(
                    select(SchedulingRequest.id).where(
                        SchedulingRequest.application_id == item.id,
                        SchedulingRequest.enterprise_id == job.enterprise_id,
                        SchedulingRequest.status == "cancelled",
                    ).limit(1)
                )
                _require(cancelled, "请先等用人部门完成核验并提交意见。")
            else:
                _require(item.review_decision, "请等用人部门提交本轮意见。")
                if item.review_decision != kind:
                    _require(
                        kind in ("passed", "declined")
                        and item.review_decision in ("passed", "declined"),
                        "请核对面试进度。",
                    )
        if item.consent_version == TEAM_CONSENT or (item.report_snapshot or {}).get("directResume"):
            _require(all((r.assessments or {}).get("roundReport", {}).get("confirmedAt")
                         for r in rounds if r.status == "submitted"),
                     "请先核对并确认各轮面试报告。")
        message = payload.message.strip()
        _require(redact_external_text(message) == message,
                 "留言中有联系方式或个人信息，请删去后再确认。")
        item.result_message = message or None
        try:
            # A legacy rejection may have no interview to establish ownership.
            item.assigned_hr_id = actor.id
            await self._record(item, actor, FINAL_RESULT_EVENT, notice=kind)
        except IntegrityError:
            # SQLite has no row locks. The unique application event guards a concurrent retry.
            await self.session.rollback()
            if await has_final_result(self.session, application_id):
                raise AppError("招聘结果已确认，请刷新后核对", code=4098, status_code=409) from None
            raise
        return await self._finish(item, job)

    async def archive(self, application_id, actor, payload):
        item, job = await self._locked(
            application_id, actor, payload, MembershipRole.HR, archive=True
        )
        rounds = (await self._rounds([item.id])).get(item.id, [])
        event = await self._result_event(item.id)
        options = result_options(rounds)
        # Preserve the earlier interview + one-time reply route without inferring an outcome.
        _require(
            event.detail in options if event else (
                item.consent_version != TEAM_CONSENT and item.reply_kind
                and options == INTERVIEW_RESULTS
            ),
            "请先处理未完成的面试，并核对站内回复或最终结果",
        )
        item.hr_archived_at = _now()
        await self._record(item, actor, "archived")
        return await self._finish(item, job)

    async def export_archive(self, application_id, actor, payload):
        item, job = await self._locked(
            application_id, actor, payload, MembershipRole.HR, export=True
        )
        _require(item.hr_archived_at, "请先完成归档")
        student = await self.session.get(StudentProfile, item.student_id)
        candidate = await self.session.get(User, student.user_id)
        rounds = (await self._rounds([item.id])).get(item.id, [])
        _require(any(r.status == "submitted" for r in rounds), "没有可导出的正式面试评分")
        output = io.StringIO(newline="")
        writer = csv.writer(output, quoting=csv.QUOTE_ALL)
        dual = any(r.assessments and r.status == "submitted" for r in rounds)
        legacy_columns = ["底层软素质", "心理成熟度与稳定性", "学习与适应潜力", "成果与价值契合"]
        with_levels = any(
            r.status == "submitted" and r.assessments
            and ("hrOnly" in r.assessments or "levels" in r.assessments.get("hr", {}))
            for r in rounds
        )
        columns = ["评分方", "评分项", "材料参考分", "面试分"] if dual else legacy_columns
        if with_levels:
            columns.append("HR 评价")
        writer.writerow(["姓名", "岗位", "轮次", *columns, "归档时间（UTC）"])
        for entry in rounds:
            if entry.enterprise_id != job.enterprise_id or entry.status != "submitted":
                continue
            prefix = [_csv_text(candidate.display_name), _csv_text(job.title), entry.round_number]
            archived = iso_utc(item.hr_archived_at)
            if entry.assessments and "hrOnly" in entry.assessments:
                levels = entry.assessments["hrOnly"]["levels"]
                for label, level in zip(HR_AXES, levels, strict=True):
                    writer.writerow([*prefix, "HR", label, "", "", level, archived])
            elif entry.assessments:
                for role, name in (("technical", "用人部门"), ("hr", "HR")):
                    card = entry.assessments[role]
                    for index, axis in enumerate(card["axes"]):
                        score = card["scores"][index] if "scores" in card else None
                        level = card["levels"][index] if "levels" in card else None
                        writer.writerow([
                            *prefix, name, _csv_text(axis["label"]),
                            axis["base"] if role == "technical" else None, score,
                            *([level] if with_levels else []), archived,
                        ])
            elif dual:
                for label, score in zip(legacy_columns, entry.scores, strict=True):
                    writer.writerow([*prefix, "历史评分", label, "", score,
                                     *([""] if with_levels else []), archived])
            else:
                writer.writerow([*prefix, *entry.scores, archived])
        self.session.add(
            AuditLog(
                actor_id=actor.id,
                action="recruitment.export",
                resource_type="application",
                resource_id=str(item.id),
                details={"version": item.version},
            )
        )
        await self.session.commit()
        return output.getvalue().encode("utf-8-sig")
