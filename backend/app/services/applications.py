"""Read only the submitted report snapshot; never impersonate its student owner."""

import asyncio
import hashlib
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import UUID

from sqlalchemy import JSON, case, func, or_, select, type_coerce
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.provider import redact_external_text
from app.core.config import settings
from app.core.exceptions import AppError
from app.models.analysis import MatchReport
from app.models.audit import AuditLog
from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseMembership, StudentProfile, User
from app.models.notification import Notification
from app.models.portfolio import Resume, ResumeVersion
from app.models.recruitment import Application, ApplicationEvent, HiringRound, Job, JobRequirement
from app.schemas.applications import ApplicationCreate, ApplicationReply, ResumeSubmission
from app.schemas.common import PaginatedData
from app.services.analysis import AnalysisService
from app.services.application_evidence_counts import application_evidence_counts
from app.services.application_materials import (
    freeze_report,
    shared_ids,
    shared_resume,
    verify_manifest,
)
from app.services.application_reply import read_reply_references, validate_reply_references
from app.services.application_report import fixed_requirements, project_application_report
from app.services.application_scope import (
    TEAM_CONSENT,
    access_role,
    appointment_map,
    full_report,
    full_report_clause,
    granted_to_hr,
    iso_utc,
    member_role,
    revoke_handoff,
    visible_applications,
)
from app.services.interview_assessments import both_submitted, rating_view, technical_axes
from app.services.jobs import JobService
from app.services.meeting_ops import revoke_requests
from app.services.notifications import notify_application_event
from app.services.recruitment_result import (
    FINAL_RESULT_EVENT,
    final_result_view,
    has_final_result,
)
from app.services.resume_screening import analysis_state, expire_screening, freeze_submission
from app.services.staffing import active_members, job_staffing, staffing_status
from app.services.workspace import lock_enterprise
from app.tools.fixture_provenance import fixture_job_ids, is_fixture_job
from app.tools.requirement_versions import compare_requirements
from app.tools.storage import LocalStorage


def _read_resume_bytes(path: Path) -> bytes:
    return path.read_bytes()


class ApplicationService:
    def __init__(self, session: AsyncSession):
        self.session = session

    async def _student(self, user):
        if user.role != UserRole.STUDENT:
            raise AppError("请使用学生账号", status_code=403, code=4037)
        student = await self.session.scalar(
            select(StudentProfile).where(StudentProfile.user_id == user.id)
        )
        if not student:
            raise AppError("学生资料不存在", status_code=404, code=4044)
        return student

    async def _access(self, application_id, user, *, enterprise=False, lock=False):
        query = select(Application).where(Application.id == application_id)
        if lock:
            # A locked read must observe the row as of the lock, not a copy left in this
            # session's identity map by an earlier transaction (e.g. a download recheck).
            query = query.with_for_update().execution_options(populate_existing=True)
        item = await self.session.scalar(query)
        if not item or not item.consent_at or not item.report_snapshot:
            raise AppError("投递不存在或无权访问", status_code=404, code=4049)
        job = await self.session.get(Job, item.job_id)
        if enterprise:
            if (
                user.role != UserRole.ENTERPRISE
                or item.status == "withdrawn"
                or (job is not None and is_fixture_job(job))
                or not await access_role(self.session, item, job, user)
            ):
                raise AppError("投递不存在或无权访问", status_code=404, code=4049)
        else:
            student = await self._student(user)
            if item.student_id != student.id:
                raise AppError("投递不存在或无权访问", status_code=404, code=4049)
        return item, job

    async def _event(self, item, user, event_type, detail):
        existing = await self.session.scalar(
            select(ApplicationEvent.id).where(
                ApplicationEvent.application_id == item.id,
                ApplicationEvent.event_type == event_type,
            )
        )
        if existing:
            return
        event = ApplicationEvent(
            application_id=item.id, actor_id=user.id, event_type=event_type, detail=detail
        )
        self.session.add(event)
        await self.session.flush()
        await notify_application_event(self.session, item, event)
        self.session.add(
            AuditLog(
                actor_id=user.id,
                action=f"application.{event_type}",
                resource_type="application",
                resource_id=str(item.id),
                details={"reportId": str(item.report_id) if item.report_id else None},
            )
        )
        item.version += 1

    async def create(self, request: ApplicationCreate | ResumeSubmission, user):
        student = await self._student(user)
        # Ownership and all evidence are read under the shared report lock. Keep
        # the lock through snapshot commit; review writes use the exclusive lock.
        direct = isinstance(request, ResumeSubmission)
        if direct:
            job_id = request.job_id
            report_id = None
        else:
            report_view = await AnalysisService(self.session).get_report(request.report_id, user)
            report = await self.session.get(MatchReport, request.report_id)
            job_id, report_id = report.job_id, report.id
        # Join, reassignment and suspension lock the enterprise before the job.
        eid = await self.session.scalar(select(Job.enterprise_id).where(Job.id == job_id))
        if eid is not None:
            await lock_enterprise(self.session, eid)
        # Serialize submissions and job closure against the same job row lock.
        job = await self.session.scalar(
            select(Job).where(Job.id == job_id).with_for_update()
            .execution_options(populate_existing=True)
        )
        if not job or (direct and is_fixture_job(job)):
            raise AppError("岗位不存在", status_code=404, code=4049)
        existing = await self.session.scalar(
            select(Application).where(
                Application.job_id == job.id, Application.student_id == student.id,
                Application.status != "withdrawn",
            ).execution_options(populate_existing=True)
        )
        if existing:
            if not direct and existing.report_id == report_id:
                if existing.consent_version != TEAM_CONSENT or not full_report(existing):
                    raise AppError(
                        "投递的查看范围已不同，请先撤回原授权", status_code=409, code=4098
                    )
                # Idempotent retry returns the already-consented snapshot, even
                # after a later review; it never refreshes or replaces consent.
                verify_manifest(existing.report_snapshot, request.confirmed_material_ids)
                return await self.view(existing, job)
            raise AppError("该岗位已有有效投递，更换材料前请先撤回原授权",
                           status_code=409, code=4098)
        if job.status != "published":
            raise AppError("岗位已关闭，不能投递", status_code=409, code=4098)
        if await job_staffing(self.session, job.id) != "ready":
            raise AppError(
                "企业正在安排招聘人员，暂不接收新投递，请稍后再试。",
                status_code=409, code=4097,
            )
        if not direct and request.expected_review_revision != report_view.review_revision:
            raise AppError(
                "报告已更新，请重新读取并核对最新版本后再授权投递", status_code=409, code=4098
            )
        # Lock the student's row so concurrent submissions to distinct jobs share one limit.
        await self.session.scalar(
            select(StudentProfile).where(StudentProfile.id == student.id).with_for_update()
        )
        count = await self.session.scalar(
            select(func.count())
            .select_from(Application)
            .where(
                Application.student_id == student.id,
                Application.created_at >= datetime.now(UTC) - timedelta(days=1),
            )
        )
        if count >= 20:
            raise AppError("24小时内最多投递20次（含撤回后重新投递），请稍后再试",
                           status_code=429, code=4298)
        reviewers = list(await self.session.scalars(
            active_members(job.enterprise_id, MembershipRole.REVIEWER, job.department_id)
            .with_only_columns(EnterpriseMembership.user_id).distinct().limit(2)
        ))
        reviewer = reviewers[0] if len(reviewers) == 1 else None
        if direct:
            snapshot = await freeze_submission(self.session, job, user, request)
        else:
            snapshot = freeze_report(report_view, report.job_snapshot.get("requirements"))
        verify_manifest(snapshot, request.confirmed_material_ids)
        snapshot["screening"] = "pending"
        item = Application(
            job_id=job.id,
            student_id=student.id,
            report_id=report_id,
            assigned_reviewer_id=reviewer,
            report_snapshot=snapshot,
            status="submitted",
            consent_at=datetime.now(UTC),
            consent_version=TEAM_CONSENT,
        )
        self.session.add(item)
        try:
            await self.session.flush()
            await self._event(
                item,
                user,
                "submitted",
                "已授权负责初筛的部门成员及通过后负责约面的 HR 查看本次材料并下载简历"
                if direct
                else "已授权负责初筛的部门成员和通过后负责约面的 HR 查看本次完整报告及全部引用片段"
                + ("并获取本次简历文件" if shared_resume(snapshot) else ""),
            )
            await self.session.commit()
        except IntegrityError as exc:
            await self.session.rollback()
            raise AppError("投递已存在，请刷新查看", status_code=409, code=4098) from exc
        return await self.view(item, job)

    async def view(self, item, job, include_report=False, *, viewer=None):
        # Compare only this application's frozen facts, never a mutable report
        # projection or the student's latest material/report.
        current_requirements = list(await self.session.scalars(
            select(JobRequirement).where(JobRequirement.job_id == job.id)
        ))
        student = await self.session.get(StudentProfile, item.student_id)
        user = await self.session.get(User, student.user_id)
        events = list(await self.session.scalars(
            select(ApplicationEvent)
            .where(ApplicationEvent.application_id == item.id)
            .order_by(ApplicationEvent.created_at, ApplicationEvent.id)
        ))
        appointments = await appointment_map(self.session, [item.id])
        staffing = await job_staffing(self.session, job.id)
        role = None
        if viewer is not None and viewer.role == UserRole.ENTERPRISE:
            # A member can lose access while the related records are being read.
            role = await access_role(self.session, item, job, viewer)
            if role is None:
                raise AppError("投递不存在或无权访问", status_code=404, code=4049)
        result = self._render(
            item,
            job,
            current_requirements,
            student,
            user,
            events,
            staffing=staffing,
            include_report=include_report,
            appointments=appointments.get(item.id, []),
            department=role == MembershipRole.REVIEWER,
            hr=role == MembershipRole.HR,
        )
        if include_report and role and result.get("directResume"):
            rounds = await self.session.scalars(
                select(HiringRound)
                .where(
                    HiringRound.application_id == item.id,
                    HiringRound.enterprise_id == job.enterprise_id,
                    HiringRound.status == "submitted",
                )
                .order_by(HiringRound.round_number)
            )
            result["interviewRounds"] = [
                {"number": r.round_number, "ratings": rating_view(item, r, viewer.id)}
                for r in rounds if both_submitted(r.assessments or {}) and rating_view(item, r)
            ]
        return result

    def _render(
        self, item, job, current_requirements, student, user, events, *, staffing,
        include_report: bool = False, appointments=None, department=False, hr=False,
    ) -> dict:
        """Pure projection shared by the single and the paged view.

        Both callers must return byte-identical dictionaries, so requirement
        comparison and field order live here only.
        """
        saved_requirements = fixed_requirements(item.report_snapshot)
        requirement_comparison = compare_requirements(
            saved_requirements,
            [{"id": str(r.id), "title": r.raw_text, "skill": r.skill_name,
              "weight": r.weight, "isRequired": r.is_required} for r in current_requirements],
        )
        consent_at = item.consent_at
        # SQLite omits timezone information when it reloads this UTC timestamp.
        if consent_at is not None and consent_at.tzinfo is None:
            consent_at = consent_at.replace(tzinfo=UTC)
        result = {
            "id": str(item.id),
            "requirementComparison": requirement_comparison,
            "jobId": str(job.id),
            "jobTitle": job.title,
            "companyName": job.company_name,
            "jobAcceptingApplications": job.status == "published" and staffing == "ready",
            "candidateId": str(user.id),
            "candidateName": user.display_name,
            "reportId": str(item.report_id or item.id),
            "status": item.status,
            "workflowVersion": item.version,
            "canTransfer": bool(department and item.status != "withdrawn"),
            "transferredToHr": bool(
                (department or hr) and item.status != "withdrawn" and item.hr_enterprise_id
                and item.hr_enterprise_id == job.enterprise_id
            ),
            "appointments": appointments or [],
            "createdAt": iso_utc(item.created_at),
            "consentAt": consent_at.isoformat() if consent_at else None,
            "consentVersion": item.consent_version,
            "sharedMaterialIds": shared_ids(item.report_snapshot),
            "canDownloadResume": (
                item.status != "withdrawn" and shared_resume(item.report_snapshot) is not None
            ),
            "finalResult": final_result_view(events, item.result_message),
            "replyKind": item.reply_kind,
            "replyText": item.reply_text,
            "replyReferences": read_reply_references(item),
            "overallScore": item.report_snapshot.get("overallScore"),
            "events": [
                {"type": e.event_type, "at": iso_utc(e.created_at), "detail": e.detail}
                for e in events if e.event_type != FINAL_RESULT_EVENT
                and not e.event_type.startswith("team_")
                and (department or e.event_type.split(":")[0] not in {"handoff", "revoked"})
            ],
        }
        if department and item.consent_version == TEAM_CONSENT:
            result["reviewDecision"] = item.review_decision
            result["canRecommend"] = not (
                item.review_decision or result["finalResult"] or item.hr_archived_at
            )
        snapshot = item.report_snapshot
        if snapshot.get("screening") and (department or hr):
            result["screening"] = snapshot["screening"]
        if snapshot.get("directResume"):
            result["directResume"] = True
            if not (department or hr):
                snapshot = {"requirementBasis": saved_requirements}
                result["overallScore"] = None
        elif "screening" in snapshot:
            snapshot = {k: v for k, v in snapshot.items() if k != "screening"}
        result.update(project_application_report(snapshot))
        if include_report:
            result["report"] = snapshot
            if snapshot.get("directResume"):
                # Direct receipts use the application ID for their frozen enterprise view.
                result["report"] = {**snapshot, "id": str(item.id),
                                    "analysisState": analysis_state(snapshot)}
                result["technicalAxes"] = technical_axes(snapshot)
            if department and item.consent_version == TEAM_CONSENT:
                result["technicalAxes"] = technical_axes(item.report_snapshot)
        return result

    async def _list_summaries(
        self, conditions, page: int, page_size: int, *, job: Job | None = None,
        department=False, hr=False,
        order_by=(),
    ) -> PaginatedData[dict]:
        # Count and page use the same caller-scoped filters. Full reports are
        # available only through the separate audited opening path.
        total = await self.session.scalar(
            select(func.count()).select_from(Application).where(*conditions)
        )
        page = min(page, max(1, (total + page_size - 1) // page_size))
        rows = []
        jobs = {}
        staffing = {}
        if total != 0:
            page_query = (
                select(Application, staffing_status())
                if job is not None else select(Application, staffing_status(), Job)
            ).join_from(Application, Job, Job.id == Application.job_id)
            page_rows = await self.session.execute(
                page_query
                .where(*conditions)
                .order_by(*order_by, Application.created_at.desc(), Application.id.desc())
                .offset((page - 1) * page_size)
                .limit(page_size)
            )
            for record in page_rows:
                rows.append(record[0])
                staffing[record[0].job_id] = record[1]
                jobs[record[0].job_id] = job if job is not None else record[2]
        if not rows:
            return PaginatedData(items=[], total=total, page=page, page_size=page_size)
        # One prefetch per related table: the enterprise candidate list used to
        # issue four queries per row. Ordering inside each batch matches the
        # single-application view so rendered dictionaries stay identical.
        job_ids = {row.job_id for row in rows}
        requirements_by_job: dict[UUID, list[JobRequirement]] = {}
        for requirement in await self.session.scalars(
            select(JobRequirement).where(JobRequirement.job_id.in_(job_ids))
        ):
            requirements_by_job.setdefault(requirement.job_id, []).append(requirement)
        people = {
            profile.id: (profile, user)
            for profile, user in await self.session.execute(
                select(StudentProfile, User)
                .join(User, User.id == StudentProfile.user_id)
                .where(StudentProfile.id.in_({row.student_id for row in rows}))
            )
        }
        events_by_application: dict[UUID, list[ApplicationEvent]] = {}
        for event in await self.session.scalars(
            select(ApplicationEvent)
            .where(ApplicationEvent.application_id.in_({row.id for row in rows}))
            .order_by(ApplicationEvent.created_at, ApplicationEvent.id)
        ):
            events_by_application.setdefault(event.application_id, []).append(event)
        appointments = await appointment_map(self.session, [row.id for row in rows])
        items = []
        for row in rows:
            student, user = people[row.student_id]
            items.append(self._render(
                row,
                jobs[row.job_id],
                requirements_by_job.get(row.job_id, []),
                student,
                user,
                events_by_application.get(row.id, []),
                staffing=staffing[row.job_id],
                appointments=appointments.get(row.id, []), department=department, hr=hr,
            ))
        return PaginatedData(items=items, total=total, page=page, page_size=page_size)

    async def mine(
        self, user, page: int = 1, page_size: int = 20, job_id=None,
        *, q: str | None = None, view: str = "all", product: bool = False,
    ):
        student = await self._student(user)
        conditions = [
            Application.student_id == student.id,
            Application.consent_at.is_not(None),
        ]
        if product:
            conditions.append(Application.job_id.not_in(fixture_job_ids()))
        if job_id is not None:
            conditions.append(Application.job_id == job_id)
        final = select(ApplicationEvent.id).where(
            ApplicationEvent.application_id == Application.id,
            ApplicationEvent.event_type == FINAL_RESULT_EVENT,
        ).correlate(Application).exists()
        order_by = ()
        if view in ("priority", "action", "waiting"):
            # Rank before pagination. A future invitation on an older application must not
            # disappear behind a page of recent submissions. Do not expose score state.
            upcoming = (
                select(func.min(HiringRound.starts_at))
                .join(Job, Job.enterprise_id == HiringRound.enterprise_id)
                .where(
                    HiringRound.application_id == Application.id,
                    Job.id == Application.job_id,
                    HiringRound.status.in_(("pending", "draft")),
                    HiringRound.starts_at >= datetime.now(UTC),
                )
                .correlate(Application)
                .scalar_subquery()
            )
        if view == "active":
            conditions.append(Application.status != "withdrawn")
        elif view == "waiting":
            conditions.extend([
                Application.status.in_(("submitted", "viewed", "downloaded")), ~final,
                upcoming.is_(None),
            ])
        elif view in ("priority", "action"):
            conditions.extend([
                Application.status != "withdrawn",
                or_(Application.status == "replied", final, upcoming.is_not(None)),
            ])
            if view == "priority":
                # A read earlier reply must never hide a newer, unread decision.
                # Keep the full history in the applications view.
                closing_event = case(
                    (final, FINAL_RESULT_EVENT),
                    (or_(Application.reply_kind == "declined",
                         Application.hr_archived_at.is_not(None)), "replied"),
                )
                read_result = (
                    select(Notification.id)
                    .join(ApplicationEvent, ApplicationEvent.id == Notification.event_id)
                    .where(
                        ApplicationEvent.application_id == Application.id,
                        ApplicationEvent.event_type == closing_event,
                        Notification.recipient_id == user.id,
                        Notification.read_at.is_not(None),
                    )
                    .correlate(Application)
                    .exists()
                )
                conditions.append(or_(upcoming.is_not(None), ~read_result))
                newest = select(func.max(ApplicationEvent.created_at)).where(
                    ApplicationEvent.application_id == Application.id,
                    ApplicationEvent.event_type.in_(("replied", FINAL_RESULT_EVENT)),
                ).correlate(Application).scalar_subquery()
                order_by = (case((upcoming.is_not(None), 0), else_=1), upcoming, newest.desc())
        elif view == "withdrawn":
            conditions.append(Application.status == "withdrawn")
        if q and q.strip():
            conditions.append(Application.job_id.in_(select(Job.id).where(or_(
                Job.title.icontains(q.strip(), autoescape=True),
                Job.company_name.icontains(q.strip(), autoescape=True),
            ))))
        return await self._list_summaries(conditions, page, page_size, order_by=order_by)

    async def candidates(
        self, job_id, user, page: int = 1, page_size: int = 20,
        *, q: str | None = None, status: str | None = None,
        requirement_id: UUID | None = None, verdict: str | None = None,
    ):
        job, conditions, role = await self._candidate_scope(
            job_id, user, q, status, requirement_id, verdict
        )
        return await self._list_summaries(
            conditions, page, page_size, job=job, department=role == MembershipRole.REVIEWER,
            hr=role == MembershipRole.HR,
        )

    async def candidate_access(self, job_id, user, application_id=None):
        """A single open report only needs its own access version."""
        _, conditions, role = await self._candidate_scope(job_id, user, None, None, None, None)
        query = select(Application.id, Application.version).where(
            *conditions, visible_applications(user.id)
        )
        if application_id is not None:
            query = query.where(Application.id == application_id)
        rows = await self.session.execute(query)
        return {
            "versions": {str(aid): version for aid, version in rows},
            "canTransfer": role == MembershipRole.REVIEWER,
        }

    async def candidate_evidence_counts(self, job_id, user, *, q, status, requirement_id, verdict):
        job, conditions, _ = await self._candidate_scope(
            job_id, user, q, status, requirement_id, verdict
        )
        requirements = await JobService(self.session).jobs.requirements(job.id)
        current = [{"id": str(r.id), "title": r.raw_text, "skill": r.skill_name,
                    "weight": r.weight, "isRequired": r.is_required} for r in requirements]
        snapshot = Application.report_snapshot
        result = await self.session.stream(
            select(
                Application.id, User.id, User.display_name,
                Application.report_id, Application.status,
                snapshot["requirementBasis"], snapshot["items"],
                snapshot["summary"].as_string().is_not(None),
            )
            .join(StudentProfile, StudentProfile.id == Application.student_id)
            .join(User, User.id == StudentProfile.user_id)
            .where(*conditions).order_by(Application.created_at.desc(), Application.id.desc())
            .execution_options(yield_per=100)
        )
        try:
            return await application_evidence_counts(current, result)
        finally:
            await result.close()

    async def _candidate_scope(
        self, job_id, user, q: str | None, status: str | None,
        requirement_id: UUID | None, verdict: str | None,
    ):
        job = await self.session.get(Job, job_id)
        role = await member_role(self.session, job, user)
        if not job or is_fixture_job(job) or role not in (
            MembershipRole.REVIEWER, MembershipRole.HR
        ):
            raise AppError("岗位不存在或无管理权限", status_code=404, code=4040)
        conditions = [
            Application.job_id == job.id,
            full_report_clause(),
            Application.consent_at.is_not(None),
            Application.status != "withdrawn",
        ]
        if role == MembershipRole.HR:
            conditions.append(granted_to_hr(job.enterprise_id, user.id))
        else:
            conditions.append(Application.assigned_reviewer_id == user.id)
        if status:
            conditions.append(Application.status == status)
        if (q and q.strip()) or requirement_id is not None or verdict:
            if self.session.get_bind().dialect.name == "postgresql":
                entries = func.json_array_elements(
                    Application.report_snapshot["items"],
                ).table_valued("value").alias("saved_requirement")
            else:
                entries = func.json_each(
                    Application.report_snapshot, "$.items",
                ).table_valued("key", "value").alias("saved_requirement")
            saved = type_coerce(entries.c.value, JSON)
        if q and q.strip():
            keyword = q.strip()
            names = (select(StudentProfile.id)
                     .join(User, User.id == StudentProfile.user_id)
                     .where(User.display_name.icontains(keyword, autoescape=True)))
            conditions.append(or_(
                Application.student_id.in_(names),
                Application.report_snapshot["summary"].as_string().icontains(
                    keyword, autoescape=True,
                ),
                select(1).select_from(entries).where(or_(*(
                    saved[field].as_string().icontains(keyword, autoescape=True)
                    for field in (
                        "requirementTitle", "skill", "explanation", "aiExplanation",
                    )
                ))).exists(),
            ))
        if requirement_id is not None or verdict:
            # A focused requirement and verdict must belong to the same saved
            # item. Do not page first or combine two different requirements.
            item_conditions = []
            if requirement_id is not None:
                item_conditions.append(saved["requirementId"].as_string() == str(requirement_id))
            if verdict:
                accepted = {
                    "supported": ("supported", "partial", "verified"),
                    "supported_only": ("supported", "verified"),
                    "needs_material": ("partial", "gap"),
                }.get(verdict, (verdict,))
                item_conditions.append(saved["verdict"].as_string().in_(accepted))
                if verdict in {"supported_only", "needs_material"}:
                    item_conditions.append(
                        func.coalesce(saved["confirmationStatus"].as_string(), "")
                        .not_in(("rejected", "corrected"))
                    )
            conditions.append(select(1).select_from(entries).where(*item_conditions).exists())
        return job, conditions, role

    async def detail(self, application_id, user, *, product=False):
        # A notification may reference an application older than the recent list.
        # Serialize the enterprise projection with withdrawal and reviewer transfer.
        enterprise = user.role == UserRole.ENTERPRISE
        item, job = await self._access(
            application_id, user, enterprise=enterprise, lock=enterprise
        )
        if product and is_fixture_job(job):
            raise AppError("投递不存在或无权访问", status_code=404, code=4049)
        return await self.view(item, job, viewer=user)

    async def retry_screening(self, application_id, user):
        item, _ = await self._access(application_id, user, enterprise=True, lock=True)
        await expire_screening(self.session, item)
        snapshot = item.report_snapshot
        if (not snapshot.get("directResume") or analysis_state(snapshot) != "failed"
                or item.review_decision or item.hr_archived_at
                or await has_final_result(self.session, item.id)):
            raise AppError("当前无法重新分析，请刷新后核对", status_code=409, code=4098)
        item.report_snapshot = {**snapshot, "taskId": None, "analysisState": "pending",
                                "analysisAt": datetime.now(UTC).isoformat()}
        self.session.add(
            AuditLog(
                actor_id=user.id,
                action="screening.retry",
                resource_type="application",
                resource_id=str(item.id),
                details={},
            )
        )
        await self.session.commit()

    async def open(self, application_id, user):
        item, job = await self._access(application_id, user, enterprise=True, lock=True)
        if item.consent_version == TEAM_CONSENT and item.assigned_reviewer_id == user.id:
            # The public viewed event is shared. Only a reviewer's own read permits a request.
            self.session.add(AuditLog(
                actor_id=user.id, action="review.open", resource_type="application",
                resource_id=str(item.id), details={"version": item.version},
            ))
        await self._event(item, user, "viewed", "企业已查看授权材料" if item.report_id is None
                          else "企业请求查看已授权报告；不代表进入面试或录用")
        if item.status == "submitted":
            item.status = "viewed"
        await expire_screening(self.session, item)
        # Assemble the fixed report while the application lock still serializes
        # withdrawals and handoff revocations. Never project a post-commit copy.
        result = await self.view(item, job, include_report=True, viewer=user)
        await self.session.commit()
        return result

    async def reply(self, application_id, request: ApplicationReply, user):
        item, job = await self._access(application_id, user, enterprise=True, lock=True)
        if request.kind == "interview":
            raise AppError("请通过约面请求，由 HR 发送正式邀请", status_code=409, code=4098)
        if item.consent_version == TEAM_CONSENT and request.kind == "declined":
            raise AppError("请由负责 HR 在结果与反馈中发送正式结果。", status_code=409, code=4098)
        if await has_final_result(self.session, item.id):
            raise AppError("招聘结果已确认，不能追加站内回复", status_code=409, code=4098)
        if item.status not in {"viewed", "downloaded"}:
            raise AppError("请先查看报告；已发送的回复本期不可覆盖", status_code=409, code=4098)
        reply_text = redact_external_text(request.text)
        try:
            references = validate_reply_references(
                item.report_snapshot,
                reply_text,
                [
                    reference.model_dump(mode="json", by_alias=True)
                    for reference in request.references
                ],
            )
        except (KeyError, TypeError, ValueError) as exc:
            raise AppError(
                "回复引用必须对应本次投递固定报告中的要求与片段",
                status_code=422,
                code=4224,
            ) from exc
        item.reply_kind, item.reply_text, item.reply_references = (
            request.kind, reply_text, references
        )
        item.status = "replied"
        await self._event(item, user, "replied", f"企业已回复：{request.kind}；以回复正文为准")
        result = await self.view(item, job, viewer=user)
        await self.session.commit()
        return result

    async def withdraw(self, application_id, user):
        item, job = await self._access(application_id, user, lock=True)
        if item.status != "withdrawn":
            await revoke_requests(self.session, item, user)
            await revoke_handoff(self.session, item)
            item.status = "withdrawn"
            await self._event(
                item, user, "withdrawn", "学生撤回授权；企业后续访问被拒绝，已下载副本无法追回"
            )
            await self.session.commit()
        return await self.view(item, job)

    async def _resume_version(self, item: Application) -> ResumeVersion:
        material = shared_resume(item.report_snapshot)
        if not material:
            raise AppError("本次报告没有简历文件", status_code=404, code=4045)
        version = await self.session.scalar(
            select(ResumeVersion)
            .join(Resume)
            .where(ResumeVersion.id == UUID(material["id"]), Resume.student_id == item.student_id)
        )
        if not version or version.content_hash != material.get("contentHash"):
            raise AppError("简历版本校验失败", status_code=409, code=4096)
        return version

    async def download(self, application_id, user):
        # Phase 1 holds the row lock only for authorization and version validation; it
        # must not span the file read, or a slow disk keeps a student withdraw waiting.
        item, _job = await self._access(application_id, user, enterprise=True, lock=True)
        if item.status == "submitted":
            raise AppError("请先查看报告再下载简历", status_code=409, code=4098)
        version = await self._resume_version(item)
        storage_key, expected_hash = version.storage_key, version.content_hash
        mime, filename = version.mime_type, version.original_filename or "resume.txt"
        # Nothing is written yet; committing releases the row lock before any file I/O.
        await self.session.commit()
        # Phase 2 reads in a worker thread: neither the event loop nor any row lock waits.
        try:
            storage = LocalStorage(settings.storage_base_dir).resolve(storage_key)
            content = await asyncio.to_thread(_read_resume_bytes, storage)
        except (OSError, ValueError) as exc:
            raise AppError("简历文件暂不可用", status_code=404, code=4046) from exc
        # Phase 3 re-locks: a withdrawal during the read must deny the file and leave no
        # downloaded event, no status change and no version bump behind.
        item, _job = await self._access(application_id, user, enterprise=True, lock=True)
        version = await self._resume_version(item)
        if (version.storage_key, version.content_hash) != (storage_key, expected_hash):
            raise AppError("简历版本校验失败", status_code=409, code=4096)
        if hashlib.sha256(content).hexdigest() != version.content_hash:
            raise AppError("简历文件内容校验失败", status_code=409, code=4096)
        await self._event(
            item, user, "downloaded", "平台已向企业交付授权简历下载响应；不证明对方保存、阅读或录用"
        )
        if item.status == "viewed":
            item.status = "downloaded"
        await self.session.commit()
        return content, mime, filename
