from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest
from sqlalchemy import event, inspect, update

from app.core.config import settings
from app.core.exceptions import AppError
from app.models.analysis import AnalysisTask
from app.models.enums import TaskStatus, UserRole
from app.models.identity import StudentProfile, User
from app.models.portfolio import Project, ProjectFile, ProjectVersion, Resume, ResumeVersion
from app.repositories.portfolio import VERSION_PARENT_BATCH_SIZE
from app.services.portfolio import PortfolioService
from app.tests.test_jobs_api import jobs_db as jobs_db


@pytest.fixture
async def library(jobs_db):  # noqa: F811 - imported fixture
    _, factory = jobs_db
    async with factory() as session:
        owner = User(role=UserRole.STUDENT, display_name="Owner",
                     email="owner@example.test", password_hash="unused")
        session.add(owner)
        await session.flush()
        profile = StudentProfile(user_id=owner.id)
        session.add(profile)
        await session.commit()
        return factory, owner, profile.id


def saved_version(parent, number, task=None):
    fields = dict(version_number=number, content_hash="a" * 64, size_bytes=1,
                  analysis_task_id=task.id if task else None)
    if isinstance(parent, Project):
        return ProjectVersion(project_id=parent.id, archive_storage_key="unused",
                              analysis_status="completed", **fields)
    return ResumeVersion(resume_id=parent.id, storage_key="unused", mime_type="text/plain",
                         parse_status="completed", **fields)


@pytest.mark.parametrize("kind", ["resume", "project"])
async def test_history_reads_selected_versions_and_keeps_archived_direct_access(
    library, kind, monkeypatch,
):
    factory, owner, student_id = library
    model, version_model = (
        (Project, ProjectVersion) if kind == "project" else (Resume, ResumeVersion)
    )
    name = {"name": "同名材料"} if kind == "project" else {"title": "同名材料"}
    date = datetime(2026, 10, 1, tzinfo=UTC)
    async with factory() as session:
        empty, active, archived = [
            model(student_id=student_id, created_at=date - timedelta(days=i), **name,
                  is_archived=i == 2) for i in range(3)
        ]
        task = AnalysisTask(
            created_by=owner.id, task_type="test", status=TaskStatus.RUNNING,
            progress=40, current_step="读取中", input_snapshot={"large": "x" * 4096},
        )
        session.add_all([empty, active, archived, task])
        await session.flush()
        session.add_all([saved_version(active, 1), saved_version(active, 2, task),
                         saved_version(archived, 1)])
        await session.commit()

    async with factory() as session:
        service = PortfolioService(session)
        list_cards = service.list_projects if kind == "project" else service.list_resumes
        list_versions = (
            service.list_project_versions if kind == "project" else service.list_resume_versions
        )
        loaded_versions = []

        @event.listens_for(session.sync_session, "loaded_as_persistent")
        def check_loaded(_, instance):
            if isinstance(instance, version_model):
                loaded_versions.append(instance.version_number)
            if isinstance(instance, AnalysisTask):
                assert "input_snapshot" in inspect(instance).unloaded

        cards = await list_cards(owner)
        assert [card.id for card in cards] == [empty.id, active.id]
        assert cards[0].versions == [] and sorted(loaded_versions) == [1, 2]
        current, older = cards[1].versions
        assert (current.version_number, current.status, current.progress) == (2, "running", 40)
        assert current.task_id == task.id and current.current_step == "读取中"
        assert (older.version_number, older.status, older.progress, older.task_id) == (
            1, "completed", 100, None,
        )
        history = await list_cards(owner, include_archived=True)
        assert [card.id for card in history] == [empty.id, active.id, archived.id]
        assert history[-1].is_archived
        assert history[-1].versions == await list_versions(archived.id, owner)

        # Change the stored archive flag after selection, leaving the already-read
        # card untouched, as it would be for an archive committed by another request.
        method = "list_projects" if kind == "project" else "list_resumes"
        select_cards = getattr(service.portfolios, method)

        async def archive_after_selection(*args):
            selected = await select_cards(*args)
            await session.execute(update(model).where(model.id == active.id).values(
                is_archived=True).execution_options(synchronize_session=False))
            return selected

        monkeypatch.setattr(service.portfolios, method, archive_after_selection)
        assert (await list_cards(owner)) == cards


async def test_empty_history_skips_version_query_and_batches_keep_the_last_card(library):
    factory, owner, student_id = library
    async with factory() as session:
        service = PortfolioService(session)
        bound_sizes = []
        engine = session.bind.sync_engine

        def record(_, __, sql, params, context, many):
            if "FROM project_versions" in sql:
                bound_sizes.append(len(params))

        event.listen(engine, "before_cursor_execute", record)
        try:
            assert await service.list_projects(owner) == []
            assert bound_sizes == []
            date = datetime(2026, 10, 1, tzinfo=UTC)
            cards = [
                Project(id=UUID(int=i + 1), name="同名", student_id=student_id, created_at=date)
                for i in range(VERSION_PARENT_BATCH_SIZE + 1)
            ]
            session.add_all(cards)
            await session.flush()
            session.add_all([saved_version(cards[0], 1), saved_version(cards[-1], 1)])
            await session.commit()
            result = await service.list_projects(owner)
            assert [row.id for row in result] == [card.id for card in cards]
            assert [row.id for row in result if row.versions] == [cards[0].id, cards[-1].id]
            # Each query binds the owner and at most one batch of material IDs.
            assert bound_sizes == [1 + VERSION_PARENT_BATCH_SIZE, 2]
        finally:
            event.remove(engine, "before_cursor_execute", record)


async def test_project_file_directory_keeps_owned_empty_and_archived_versions(
    library, tmp_path, monkeypatch,
):
    monkeypatch.setattr(settings, "storage_base_dir", tmp_path)
    factory, owner, student_id = library
    async with factory() as session:
        project = Project(student_id=student_id, name="Archive", is_archived=True)
        outsider = User(
            role=UserRole.STUDENT, display_name="Other",
            email="other@example.test", password_hash="unused",
        )
        session.add_all([project, outsider])
        await session.flush()
        session.add(StudentProfile(user_id=outsider.id))
        old, empty = saved_version(project, 1), saved_version(project, 2)
        session.add_all([old, empty])
        await session.flush()
        last, first = [
            ProjectFile(
                project_version_id=old.id, relative_path=path, language=language,
                size_bytes=0, line_count=0, storage_key=f"missing/{old.id}/{path}",
                content_hash="a" * 64,
            )
            for path, language in [("z.py", "Python"), ("a.txt", None)]
        ]
        session.add_all([last, first])
        await session.commit()

    async with factory() as session:
        service = PortfolioService(session)
        files = await service.list_project_files(old.id, owner)
        assert [(row.id, row.relative_path, row.language) for row in files] == [
            (first.id, "a.txt", None), (last.id, "z.py", "Python"),
        ]
        assert [(row.size_bytes, row.line_count) for row in files] == [(0, 0), (0, 0)]
        assert await service.list_project_files(empty.id, owner) == []
        for version_id, user in ((UUID(int=0), owner), (old.id, outsider), (empty.id, outsider)):
            with pytest.raises(AppError) as denied:
                await service.list_project_files(version_id, user)
            assert (denied.value.status_code, denied.value.code) == (404, 4043)
        with pytest.raises(AppError) as unavailable:
            await service.preview_project_file(first.id, owner)
        error = unavailable.value
        assert (error.status_code, error.code, error.message) == (
            404, 4046, "文件暂不可用。",
        )
