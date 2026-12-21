"""Associate uploaded work with one or more frozen requirements without changing the report."""

from sqlalchemy import select

from app.core.exceptions import AppError
from app.models.analysis import MatchItem, ReportSupplement
from app.models.enums import UserRole
from app.models.identity import StudentProfile
from app.models.portfolio import Project, ProjectVersion
from app.services.analysis import AnalysisService


async def report_supplements(session, report_id, user, payload=None):
    if user.role != UserRole.STUDENT:
        raise AppError("请使用求职者账号管理自己的补充证明", status_code=403, code=4037)
    # Serialize retries for the same report. This lock never changes the report revision.
    await AnalysisService(session).get_locked_report(report_id, user, write=payload is not None)
    owned = (
        select(ProjectVersion)
        .join(Project, Project.id == ProjectVersion.project_id)
        .join(StudentProfile, StudentProfile.id == Project.student_id)
        .where(StudentProfile.user_id == user.id, Project.is_archived.is_(False))
    )
    links = (
        owned.add_columns(MatchItem.requirement_id)
        .join(ReportSupplement, ReportSupplement.project_version_id == ProjectVersion.id)
        .join(MatchItem, MatchItem.id == ReportSupplement.match_item_id)
        .where(MatchItem.report_id == report_id)
        .order_by(ProjectVersion.created_at.desc(), ProjectVersion.id, MatchItem.id)
    )
    if payload is not None:
        requested = {file.project_version_id for file in payload.files}
        allowed = await session.scalars(
            owned.where(
                ProjectVersion.id.in_(requested), ProjectVersion.material_role == "portfolio"
            )
        )
        if {version.id for version in allowed} != requested:
            raise AppError("项目版本不可用，请重新核对材料", status_code=404, code=4047)
        items = dict((await session.execute(
            select(MatchItem.requirement_id, MatchItem.id).where(MatchItem.report_id == report_id)
        )).all())
        pairs = {
            (requirement, file.project_version_id)
            for file in payload.files for requirement in file.requirement_ids
        }
        if any(requirement not in items for requirement, _ in pairs):
            raise AppError("请只选择本报告中的证明项", status_code=404, code=4047)
        existing = {(req, version.id) for version, req in await session.execute(links)}
        session.add_all(
            ReportSupplement(match_item_id=items[req], project_version_id=version)
            for req, version in pairs - existing
        )
        await session.flush()
    grouped = {}
    for version, requirement in await session.execute(links):
        file = grouped.setdefault(version.id, {
            "projectVersionId": str(version.id), "projectId": str(version.project_id),
            "filename": version.original_filename or "项目材料",
            "versionNumber": version.version_number, "status": version.analysis_status,
            "requirementIds": [],
        })
        file["requirementIds"].append(str(requirement))
    if payload is not None:
        await session.commit()
    return list(grouped.values())
