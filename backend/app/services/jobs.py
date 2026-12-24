from __future__ import annotations

from uuid import UUID

from sqlalchemy import and_, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.exceptions import AppError
from app.models.audit import AuditLog
from app.models.enums import MembershipRole, UserRole
from app.models.identity import EnterpriseDepartment, User
from app.models.recruitment import Application, Job, JobRequirement
from app.repositories.jobs import JobRepository
from app.schemas.common import PaginatedData
from app.schemas.jobs import (
    JobCreate,
    JobRequirementView,
    JobSummary,
    JobUpdate,
    JobView,
)
from app.services.application_scope import hr_roster_scope, visible_applications
from app.services.staffing import job_staffing, staffing_status
from app.services.workspace import lock_enterprise, require_workspace
from app.tools.fixture_provenance import is_fixture_job
from app.tools.technical_careers import TAXONOMY, classify_title


class JobService:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session
        self.jobs = JobRepository(session)

    async def list(
        self,
        page: int,
        page_size: int,
        *,
        current_user: User | None = None,
        mine: bool = False,
        **filters,
    ) -> PaginatedData[JobSummary]:
        if mine and (
            current_user is None or current_user.role not in {UserRole.ENTERPRISE, UserRole.ADMIN}
        ):
            raise AppError("只有企业用户可以管理岗位", code=4033, status_code=403)
        admin = bool(mine and current_user and current_user.role == UserRole.ADMIN)
        rows, total, page = await self.jobs.list(
            page=page,
            page_size=page_size,
            manager_id=current_user.id if mine and not admin else None,
            include_all=admin,
            **filters,
        )
        # All counts are scoped to this page. Progress never grants material access.
        application_counts = {}
        team_counts = {}
        if mine and rows:
            job_ids = [job.id for job, _ in rows]
            counts = await self.session.execute(
                select(
                    Application.job_id,
                    func.count(),
                    func.count().filter(
                        Application.status.in_(("submitted", "viewed", "downloaded")),
                        Application.hr_archived_at.is_(None),
                    ),
                )
                .where(
                    Application.job_id.in_(job_ids),
                    Application.consent_at.is_not(None),
                    Application.status != "withdrawn",
                    True if admin else visible_applications(current_user.id),
                )
                .group_by(Application.job_id)
            )
            application_counts = {job_id: (count, pending) for job_id, count, pending in counts}
            if not admin:
                team = await self.session.execute(
                    select(
                        Job.id, func.count(Application.id),
                        func.count(Application.id).filter(Application.hr_archived_at.is_(None)),
                    )
                    .outerjoin(Application, and_(
                        Application.job_id == Job.id, hr_roster_scope(current_user.id)
                    ))
                    .where(
                        Job.id.in_(job_ids),
                        Job.enterprise_id.in_(self.jobs.managed_enterprise_ids(current_user.id)),
                    )
                    .group_by(Job.id)
                )
                team_counts = {jid: (count, active) for jid, count, active in team}
        skills_by_job: dict[UUID, list[str]] = {}
        staffing = {}
        if rows:
            staffing = dict((await self.session.execute(
                select(Job.id, staffing_status()).where(Job.id.in_([job.id for job, _ in rows]))
            )).all())
            skills = await self.session.execute(select(
                JobRequirement.job_id, JobRequirement.skill_name,
            ).where(JobRequirement.job_id.in_([job.id for job, _ in rows])))
            for job_id, skill in skills:
                skills_by_job.setdefault(job_id, []).append(skill)
        known_tags = {
            term.lower()
            for group in [*TAXONOMY["languages"], *[
                specialty for direction in TAXONOMY["directions"]
                for specialty in direction["specialties"]
            ]]
            for term in group["terms"]
        }
        return PaginatedData(
            items=[
                JobSummary(
                    id=job.id,
                    title=job.title,
                    company_name=job.company_name,
                    description=job.description,
                    status=job.status,
                    staffing_status=staffing[job.id],
                    category=job.category,
                    city=job.city,
                    employment_type=job.employment_type,
                    requirement_count=requirement_count,
                    created_at=job.created_at,
                    is_demo=job.is_demo,
                    discovery_visible=job.discovery_visible,
                    team_application_count=team_counts.get(job.id, (None, None))[0],
                    team_in_progress_count=team_counts.get(job.id, (None, None))[1],
                    application_count=application_counts.get(job.id, (0, 0))[0] if mine else None,
                    pending_application_count=(
                        application_counts.get(job.id, (0, 0))[1] if mine else None
                    ),
                    career_direction=classify_title(
                        job.title, job.category, skills_by_job.get(job.id, []),
                    ),
                    technical_tags=sorted({
                        skill for skill in skills_by_job.get(job.id, [])
                        if skill.lower() in known_tags
                    }, key=str.casefold)[:8],
                )
                for job, requirement_count in rows
            ],
            total=total,
            page=page,
            page_size=page_size,
        )

    async def get(self, job_id: UUID, current_user: User | None = None) -> JobView:
        job = await self.jobs.get(job_id)
        if not job:
            raise AppError("岗位不存在", code=4040, status_code=404)
        if job.status != "published" and not await self.can_manage(job, current_user):
            raise AppError("岗位不存在或尚未公开", code=4040, status_code=404)
        requirements = await self.jobs.requirements(job_id)
        return await self._view(job, requirements)

    async def _publishing_enterprise(self, user: User) -> UUID:
        eid, role = await require_workspace(self.session, user)
        await lock_enterprise(self.session, eid)
        if role != MembershipRole.HR or await require_workspace(self.session, user) != (eid, role):
            raise AppError("请切换到当前企业的 HR 身份", status_code=403, code=4033)
        return eid

    async def _initial_assignment(self, job, user, eid, department_id):
        if job.enterprise_id != eid or not await self.session.scalar(
            select(EnterpriseDepartment.id).where(
                EnterpriseDepartment.id == department_id, EnterpriseDepartment.enterprise_id == eid
            )
        ):
            raise AppError("请选择本企业的部门", status_code=409, code=4098)
        if job.department_id is not None:
            raise AppError("岗位分工已更新，请刷新确认", status_code=409, code=4098)
        job.department_id = department_id
        self.session.add(AuditLog(
            actor_id=user.id, action="workspace.assign", resource_type="job",
            resource_id=str(job.id),
            details={"department": str(department_id), "hr": str(job.hr_id or "")},
        ))

    async def create(self, request: JobCreate, current_user: User) -> JobView:
        if current_user.role not in {UserRole.ENTERPRISE, UserRole.ADMIN}:
            raise AppError("只有企业用户可以发布岗位", code=4033, status_code=403)
        if request.department_id:
            if request.status != "published":
                raise AppError("仅发布岗位时可指定部门", status_code=422, code=4221)
            eid = await self._publishing_enterprise(current_user)
        enterprise = await self.jobs.managed_enterprise(request.enterprise_id, current_user.id)
        if enterprise is None:
            raise AppError("请切换到有发布权限的企业 HR 身份", code=4034, status_code=403)
        self._validate_requirement_sources(request.description, request.requirements)
        await self._validate_skills(request.requirements)
        job = Job(
            enterprise_id=request.enterprise_id,
            created_by=current_user.id,
            title=request.title,
            company_name=enterprise.name,
            description=request.description,
            status=request.status,
            category=request.category,
            city=request.city,
            employment_type=request.employment_type,
        )
        self.jobs.add_job(job)
        await self.session.flush()
        if request.department_id:
            await self._initial_assignment(job, current_user, eid, request.department_id)
        requirements = self._requirements(job.id, request.requirements)
        self.jobs.add_requirements(requirements)
        await self.session.commit()
        return await self._view(job, requirements)

    async def can_manage(self, job: Job, user: User | None) -> bool:
        if user is None:
            return False
        if user.role == UserRole.ADMIN:
            return True
        if user.role != UserRole.ENTERPRISE:
            return False
        return await self.jobs.managed_enterprise(job.enterprise_id, user.id) is not None

    async def update(self, job_id: UUID, request: JobUpdate, current_user: User) -> JobView:
        if request.department_id:
            eid = await self._publishing_enterprise(current_user)
        # Matching task creation takes the same row lock before saving requirement IDs.
        job = await self.jobs.get(job_id, lock=True)
        if job is None or not await self.can_manage(job, current_user):
            raise AppError("岗位不存在或无管理权限", code=4040, status_code=404)
        values = request.model_dump(exclude_unset=True)
        if any(value is None for value in values.values()):
            raise AppError("岗位字段不能设为空值", code=4221, status_code=422)
        if values.pop("department_id", None):
            if request.status != "published" or job.status == "published":
                raise AppError("请通过岗位分工调整部门", status_code=409, code=4098)
            await self._initial_assignment(job, current_user, eid, request.department_id)
        requirements = await self.jobs.requirements(job.id)
        effective_description = values.get("description", job.description)
        self._validate_requirement_sources(
            effective_description,
            request.requirements if request.requirements is not None else requirements,
        )
        if "requirements" in values:
            old = [
                {
                    key: getattr(item, key)
                    for key in (
                        "raw_text", "skill_name", "skill_id", "weight", "is_required",
                        "source_quote", "source_start", "source_end",
                    )
                }
                for item in requirements
            ]
            values.pop("requirements")
            new = [item.model_dump() for item in request.requirements]
            if old != new:
                if await self.jobs.has_matching_history(job.id):
                    raise AppError(
                        "岗位已有匹配任务或报告，要求已锁定；请新建岗位以调整要求",
                        code=4095,
                        status_code=409,
                    )
                await self._validate_skills(request.requirements)
                await self.jobs.delete_requirements(job.id)
                requirements = self._requirements(job.id, request.requirements)
                self.jobs.add_requirements(requirements)
        for field, value in values.items():
            setattr(job, field, value)
        job.version += 1
        await self.session.commit()
        return await self._view(job, requirements)

    async def _validate_skills(self, requirements) -> None:
        skill_ids = {item.skill_id for item in requirements if item.skill_id is not None}
        if not await self.jobs.skill_ids_exist(skill_ids):
            raise AppError("技能ID不存在，请使用技能名称或有效ID", code=4222, status_code=422)

    @staticmethod
    def _validate_requirement_sources(description: str, requirements) -> None:
        for item in requirements:
            quote = item.source_quote
            start = item.source_start
            end = item.source_end
            if quote is None and start is None and end is None:
                continue
            if (
                quote is None or start is None or end is None or start >= end
                or description[start:end] != quote
            ):
                raise AppError(
                    "AI要求的原文定位已失效，请重新拆解或清除该条来源后手动确认",
                    code=4226,
                    status_code=422,
                )

    @staticmethod
    def _requirements(job_id: UUID, items) -> list[JobRequirement]:
        return [
            JobRequirement(
                job_id=job_id,
                skill_id=item.skill_id,
                raw_text=item.raw_text,
                skill_name=item.skill_name,
                weight=item.weight,
                is_required=item.is_required,
                normalized_status="normalized" if item.skill_id else "pending",
                source_quote=item.source_quote,
                source_start=item.source_start,
                source_end=item.source_end,
            )
            for item in items
        ]

    async def _view(self, job: Job, requirements: list[JobRequirement]) -> JobView:
        return JobView(
            id=job.id,
            enterprise_id=job.enterprise_id,
            created_by=job.created_by,
            title=job.title,
            company_name=job.company_name,
            description=job.description,
            status=job.status,
            staffing_status=await job_staffing(self.session, job.id),
            category=job.category,
            city=job.city,
            employment_type=job.employment_type,
            created_at=job.created_at,
            is_demo=job.is_demo,
            discovery_visible=job.discovery_visible,
            record_provenance="test_fixture" if is_fixture_job(job) else None,
            requirements=[JobRequirementView.model_validate(item) for item in requirements],
        )
