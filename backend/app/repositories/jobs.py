from __future__ import annotations

from uuid import UUID

from sqlalchemy import and_, case, delete, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.analysis import AnalysisTask, MatchReport
from app.models.enums import MembershipRole
from app.models.identity import Enterprise
from app.models.recruitment import Job, JobRequirement, Skill
from app.services.application_scope import department_jobs, memberships
from app.services.staffing import staffing_status
from app.tools.fixture_provenance import fixture_job_ids, retired_demo_job_ids
from app.tools.technical_careers import discovery_conditions, job_text_condition, keyword_condition


def open_job_conditions():
    return (
        Job.status == "published",
        staffing_status() == "ready",
        Job.discovery_visible.is_(True),
        Job.id.not_in(fixture_job_ids()),
        Job.id.not_in(retired_demo_job_ids()),
    )


class JobRepository:
    def __init__(self, session: AsyncSession) -> None:
        self.session = session

    async def list(
        self,
        *,
        page: int,
        page_size: int,
        q: str | None = None,
        category: str | None = None,
        city: str | None = None,
        employment_type: str | None = None,
        direction: str | None = None,
        specialty: str | None = None,
        language: str | None = None,
        manager_id: UUID | None = None,
        department_id: UUID | None = None,
        include_all: bool = False,
    ) -> tuple[list[tuple[Job, int]], int, int]:
        conditions = []
        if manager_id is not None:
            conditions.append(or_(
                Job.enterprise_id.in_(self.managed_enterprise_ids(manager_id)),
                department_jobs(manager_id),
            ))
            conditions.append(Job.id.not_in(fixture_job_ids()))
            conditions.append(Job.id.not_in(retired_demo_job_ids()))
        elif not include_all:
            # Discovery (and only discovery): published, and explicitly visible. Count and
            # slice share these conditions, so a hidden posting is neither counted nor
            # paged into a gap.
            conditions.extend(open_job_conditions())
        if department_id is not None:
            # The membership/department scope above always applies before paging.
            conditions.extend((manager_id is not None, Job.department_id == department_id,
                               Job.status == "published", staffing_status() == "ready"))
        direct = []
        for term in dict.fromkeys((q or "").split()):
            explicit = keyword_condition(term)
            direct.append(explicit)
            conditions.append(or_(explicit, job_text_condition(term)))
        priority = [case((and_(*direct), 0), else_=1)] if direct else []
        if category:
            conditions.append(Job.category == category)
        if city:
            name = city.strip().removesuffix("市")
            conditions.append(func.trim(Job.city).in_([name, name + "市"]))
        if employment_type:
            conditions.append(Job.employment_type == employment_type)
        conditions.extend(discovery_conditions(direction, specialty, language))
        total = await self.session.scalar(
            select(func.count()).select_from(Job).where(*conditions)
        )
        page = min(page, max(1, (total + page_size - 1) // page_size))
        if total == 0:
            return [], total, page
        query = (
            select(Job, func.count(JobRequirement.id))
            .outerjoin(JobRequirement, JobRequirement.job_id == Job.id)
            .where(*conditions)
            .group_by(Job.id)
            .order_by(*priority, Job.created_at.desc(), Job.id.desc())
            .offset((page - 1) * page_size)
            .limit(page_size)
        )
        rows = list((await self.session.execute(query)).all())
        return rows, total, page

    async def recommendation_candidates(self, limit: int | None = None) -> list[Job]:
        """Published jobs that may be recommended — the same visibility predicate as discovery."""
        return list(
            await self.session.scalars(
                select(Job)
                .where(*open_job_conditions())
                .order_by(Job.created_at.desc(), Job.id.desc())
                .limit(limit)
            )
        )

    async def open_ids(self, ids: list[UUID]) -> list[UUID]:
        return list(await self.session.scalars(
            select(Job.id).where(Job.id.in_(ids), *open_job_conditions())
        ))

    async def current_recommendation_ids(self, jobs: list[Job]) -> set[UUID]:
        """Recheck the analyzed versions without holding job locks across file analysis."""
        if not jobs:
            return set()
        # Select scalar columns, not the ORM objects cached before the worker ran.
        rows = await self.session.execute(
            select(Job.id, Job.version)
            .where(Job.id.in_([job.id for job in jobs]), *open_job_conditions())
        )
        versions = {job_id: version for job_id, version in rows}
        return {job.id for job in jobs if versions.get(job.id) == job.version}

    async def get(self, job_id: UUID, *, lock: bool = False) -> Job | None:
        query = select(Job).where(Job.id == job_id)
        if lock:
            query = query.with_for_update()
        return await self.session.scalar(query)

    @staticmethod
    def managed_enterprise_ids(user_id: UUID):
        return memberships(user_id, MembershipRole.HR)

    async def managed_enterprise(
        self, enterprise_id: UUID | None, user_id: UUID
    ) -> Enterprise | None:
        if enterprise_id is None:
            return None
        return await self.session.scalar(
            select(Enterprise).where(
                Enterprise.id == enterprise_id,
                Enterprise.id.in_(self.managed_enterprise_ids(user_id)),
            )
        )

    async def skill_ids_exist(self, skill_ids: set[UUID]) -> bool:
        if not skill_ids:
            return True
        count = await self.session.scalar(
            select(func.count()).select_from(Skill).where(Skill.id.in_(skill_ids))
        )
        return count == len(skill_ids)

    async def has_matching_history(self, job_id: UUID) -> bool:
        if await self.session.scalar(select(MatchReport.id).where(MatchReport.job_id == job_id)):
            return True
        return (
            await self.session.scalar(
                select(AnalysisTask.id)
                .where(
                    AnalysisTask.task_type == "job_match",
                    AnalysisTask.input_snapshot["jobId"].as_string() == str(job_id),
                )
                .limit(1)
            )
        ) is not None

    async def delete_requirements(self, job_id: UUID) -> None:
        await self.session.execute(delete(JobRequirement).where(JobRequirement.job_id == job_id))

    async def requirements(self, job_id: UUID) -> list[JobRequirement]:
        result = await self.session.execute(
            select(JobRequirement)
            .where(JobRequirement.job_id == job_id)
            .order_by(JobRequirement.created_at)
        )
        return list(result.scalars().all())

    def add_job(self, job: Job) -> None:
        self.session.add(job)

    def add_requirements(self, requirements: list[JobRequirement]) -> None:
        self.session.add_all(requirements)
