"""Exercise real HTTP, cookies, repositories and uploads against an isolated database.

SQLite covers persistence and uniqueness; these tests do not validate PostgreSQL
row-lock semantics or apply the production Alembic migration.
"""

import asyncio
import io
import zipfile
from uuid import UUID, uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.config import settings
from app.core.database import Base, get_session
from app.main import create_app
from app.models.analysis import AnalysisTask
from app.models.audit import AuditLog
from app.models.identity import (
    Enterprise,
    EnterpriseDepartment,
    EnterpriseLoginKey,
    EnterpriseMembership,
    RefreshToken,
    StudentProfile,
    User,
)
from app.models.login_limit import LoginLimit
from app.models.portfolio import (
    Project,
    ProjectFile,
    ProjectVersion,
    Resume,
    ResumeSection,
    ResumeVersion,
)
from app.repositories.portfolio import PortfolioRepository
from app.services import portfolio as portfolio_service


def project_zip() -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr("src/main.py", "def hello():\n    return 'hello'\n")
    return buffer.getvalue()


@pytest.fixture
async def app_database(tmp_path, monkeypatch):
    database_url = f"sqlite+aiosqlite:///{tmp_path / 'test.db'}"
    engine = create_async_engine(database_url)
    if engine.dialect.name == "sqlite":

        @event.listens_for(engine.sync_engine, "connect")
        def foreign_keys(connection, _record):
            cursor = connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

    tables = [
        model.__table__
        for model in (
            User,
            Enterprise,
            EnterpriseDepartment,
            EnterpriseMembership,
            EnterpriseLoginKey,
            RefreshToken,
            LoginLimit,
            StudentProfile,
            AnalysisTask,
            AuditLog,
            Resume,
            ResumeVersion,
            ResumeSection,
            Project,
            ProjectVersion,
            ProjectFile,
        )
    ]
    # The fixture only creates tables in this test's temporary database.
    async with engine.begin() as connection:
        await connection.run_sync(
            lambda sync: Base.metadata.create_all(sync, tables=tables, checkfirst=False)
        )
    factory = async_sessionmaker(engine, expire_on_commit=False)

    async def session_override():
        async with factory() as session:
            yield session

    application = create_app()
    application.dependency_overrides[get_session] = session_override
    monkeypatch.setattr(portfolio_service, "async_session_factory", factory)
    monkeypatch.setattr(settings, "storage_base_dir", tmp_path / "storage")
    try:
        yield application
    finally:
        application.dependency_overrides.clear()
        await engine.dispose()


async def register(client: AsyncClient, email: str, role: str = "student"):
    response = await client.post(
        "/api/v1/auth/register",
        json={
            "email": email,
            "password": "test-password-2026",
            "displayName": "测试学生",
            "role": role,
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]["user"]


@pytest.fixture
async def student(app_database):
    async with AsyncClient(
        transport=ASGITransport(app=app_database), base_url="http://test"
    ) as client:
        await register(client, "alice@example.com")
        yield client


async def test_history_survives_new_session_and_preserves_versions(student, app_database):
    resume_response = await student.post(
        "/api/v1/resumes",
        data={"title": "校招简历"},
        files={
            "file": ("resume.txt", "Python项目经历".encode(), "text/plain"),
        },
    )
    assert resume_response.status_code == 202, resume_response.text
    resume = resume_response.json()["data"]
    project = (
        await student.post(
            "/api/v1/projects",
            json={
                "name": "课程项目",
                "requestId": str(uuid4()),
            },
        )
    ).json()["data"]
    for _ in range(2):
        response = await student.post(
            f"/api/v1/projects/{project['id']}/versions",
            data={
                "requestId": str(uuid4()),
            },
            files={"file": ("source.zip", project_zip(), "application/zip")},
        )
        assert response.status_code == 202, response.text
    before = (await student.get("/api/v1/projects")).json()["data"]
    assert [v["versionNumber"] for v in before[0]["versions"]] == [2, 1]
    assert before[0]["versions"][0]["status"] == "completed"
    assert before[0]["versions"][0]["taskId"]
    assert before[0]["versions"][0]["originalFilename"] == "source.zip"
    assert (await student.post("/api/v1/auth/logout")).status_code == 200
    assert (await student.get("/api/v1/projects")).status_code == 401
    async with AsyncClient(
        transport=ASGITransport(app=app_database), base_url="http://test"
    ) as again:
        login = await again.post(
            "/api/v1/auth/login",
            json={
                "email": "alice@example.com",
                "password": "test-password-2026",
            },
        )
        assert login.status_code == 200
        assert (await again.get("/api/v1/projects")).json()["data"] == before
        resumes = (await again.get("/api/v1/resumes")).json()["data"]
        assert resumes[0]["id"] == resume["resumeId"]
        assert resumes[0]["versions"][0]["taskId"] == resume["taskId"]
        versions = (await again.get(f"/api/v1/resumes/{resume['resumeId']}/versions")).json()[
            "data"
        ]
        assert versions == resumes[0]["versions"]
        assert versions[0]["status"] == "completed"


async def test_materials_are_scoped_to_owner(student, app_database):
    project = (await student.post("/api/v1/projects", json={"name": "private"})).json()["data"]
    resume = (
        await student.post(
            "/api/v1/resumes",
            data={"title": "private"},
            files={
                "file": ("a.txt", b"private", "text/plain"),
            },
        )
    ).json()["data"]
    async with AsyncClient(
        transport=ASGITransport(app=app_database), base_url="http://test"
    ) as bob:
        await register(bob, "bob@example.com")
        for path in ("/resumes", "/projects"):
            assert (await bob.get(f"/api/v1{path}")).json()["data"] == []
        for path in (
            f"/projects/{project['id']}/versions",
            f"/resumes/{resume['resumeId']}/versions",
        ):
            assert (await bob.get(f"/api/v1{path}")).status_code == 404
        assert (
            await bob.post(
                f"/api/v1/projects/{project['id']}/versions",
                files={
                    "file": ("a.zip", project_zip(), "application/zip"),
                },
            )
        ).status_code == 404
    async with AsyncClient(transport=ASGITransport(app=app_database), base_url="http://test") as hr:
        await register(hr, "hr@example.com", "enterprise")
        assert (await hr.get("/api/v1/resumes")).status_code == 403
        assert (await hr.get("/api/v1/projects")).status_code == 403


async def test_project_creation_replays_and_rejects_different_payload(student):
    payload = {"name": "idempotent", "description": "same", "requestId": str(uuid4())}
    first = await student.post("/api/v1/projects", json=payload)
    second = await student.post("/api/v1/projects", json=payload)
    assert first.status_code == second.status_code == 201
    assert first.json()["data"]["id"] == second.json()["data"]["id"]
    conflict = await student.post("/api/v1/projects", json={**payload, "name": "changed"})
    assert conflict.status_code == 409
    assert len((await student.get("/api/v1/projects")).json()["data"]) == 1
    # Same names with a different logical request are valid distinct projects.
    other = await student.post("/api/v1/projects", json={**payload, "requestId": str(uuid4())})
    assert other.json()["data"]["id"] != first.json()["data"]["id"]


async def test_creation_key_is_scoped_per_student(student, app_database):
    payload = {"name": "same-key", "requestId": str(uuid4())}
    first = (await student.post("/api/v1/projects", json=payload)).json()["data"]
    async with AsyncClient(
        transport=ASGITransport(app=app_database), base_url="http://test"
    ) as bob:
        await register(bob, "bob@example.com")
        second = (await bob.post("/api/v1/projects", json=payload)).json()["data"]
        assert first["id"] != second["id"]


async def test_failed_upload_retry_keeps_project_and_replays_version(student, monkeypatch):
    calls = []
    original = portfolio_service.execute_project_scan_task

    async def scan(task_id, version_id):
        calls.append(version_id)
        await original(task_id, version_id)

    monkeypatch.setattr("app.api.v1.portfolio.execute_project_scan_task", scan)
    payload = {"name": "retry", "requestId": str(uuid4())}
    project = (await student.post("/api/v1/projects", json=payload)).json()["data"]
    path = f"/api/v1/projects/{project['id']}/versions"
    key = str(uuid4())
    failed = await student.post(
        path,
        data={"requestId": key},
        files={
            "file": ("not-supported.exe", b"invalid", "application/octet-stream"),
        },
    )
    assert failed.status_code == 415
    history = (await student.get("/api/v1/projects")).json()["data"]
    assert len(history) == 1 and history[0]["versions"] == []
    content = project_zip()
    first = await student.post(
        path,
        data={"requestId": key, "materialRole": "reference"},
        files={
            "file": ("source.zip", content, "application/zip"),
        },
    )
    assert first.status_code == 202, first.text
    # Simulate lost response: replay the exact request after it committed.
    second = await student.post(
        path,
        data={"requestId": key, "materialRole": "reference"},
        files={
            "file": ("source.zip", content, "application/zip"),
        },
    )
    assert second.status_code == 202, second.text
    assert first.json()["data"]["versionId"] == second.json()["data"]["versionId"]
    assert first.json()["data"]["taskId"] == second.json()["data"]["taskId"]
    assert len(calls) == 1
    versions = (await student.get(path)).json()["data"]
    assert len(versions) == 1
    assert versions[0]["materialRole"] == "reference"
    changed_role = await student.post(
        path,
        data={"requestId": key, "materialRole": "portfolio"},
        files={"file": ("source.zip", content, "application/zip")},
    )
    assert changed_role.status_code == 409
    conflict = await student.post(
        path,
        data={"requestId": key, "materialRole": "reference"},
        files={
            "file": ("source.zip", b"different", "application/zip"),
        },
    )
    assert conflict.status_code == 409


async def test_upload_request_key_is_scoped_to_owner_and_project(student, app_database):
    def archive(entry: str, body: str) -> bytes:
        buffer = io.BytesIO()
        with zipfile.ZipFile(buffer, "w") as bundle:
            bundle.writestr(entry, body)
        return buffer.getvalue()

    key = str(uuid4())
    alice_content = archive("alice.txt", "alice")
    alice_project = (
        await student.post("/api/v1/projects", json={"name": "alice-idem"})
    ).json()["data"]
    alice_path = f"/api/v1/projects/{alice_project['id']}/versions"
    first = await student.post(
        alice_path,
        data={"requestId": key},
        files={"file": ("alice.zip", alice_content, "application/zip")},
    )
    assert first.status_code == 202, first.text
    first_data = first.json()["data"]

    async with AsyncClient(
        transport=ASGITransport(app=app_database), base_url="http://test"
    ) as bob:
        await register(bob, "bob-idem@example.com")
        # Another owner cannot address Alice's project with the same key.
        denied = await bob.post(
            alice_path,
            data={"requestId": key},
            files={"file": ("stolen.zip", archive("stolen.txt", "stolen"), "application/zip")},
        )
        assert denied.status_code == 404
        bob_project = (
            await bob.post("/api/v1/projects", json={"name": "bob-idem"})
        ).json()["data"]
        bob_path = f"/api/v1/projects/{bob_project['id']}/versions"
        # The key is owner-scoped in effect: Bob gets a new version of his own,
        # never Alice's task or version.
        bob_upload = await bob.post(
            bob_path,
            data={"requestId": key},
            files={"file": ("bob.zip", archive("bob.txt", "bob"), "application/zip")},
        )
        assert bob_upload.status_code == 202, bob_upload.text
        bob_data = bob_upload.json()["data"]
        assert bob_data["versionId"] != first_data["versionId"]
        assert bob_data["taskId"] != first_data["taskId"]
        bob_versions = (await bob.get(bob_path)).json()["data"]
        assert [version["originalFilename"] for version in bob_versions] == ["bob.zip"]

    alice_history = (await student.get("/api/v1/projects")).json()["data"]
    alice_versions = next(
        project for project in alice_history if project["id"] == alice_project["id"]
    )["versions"]
    assert [version["originalFilename"] for version in alice_versions] == ["alice.zip"]
    assert alice_versions[0]["id"] == first_data["versionId"]

    # The key is unique per target project. Reusing it for another project
    # creates that project's own version instead of binding Alice's material.
    second_project = (
        await student.post("/api/v1/projects", json={"name": "alice-second"})
    ).json()["data"]
    second_path = f"/api/v1/projects/{second_project['id']}/versions"
    second = await student.post(
        second_path,
        data={"requestId": key},
        files={"file": ("second.zip", archive("second.txt", "second"), "application/zip")},
    )
    assert second.status_code == 202, second.text
    second_data = second.json()["data"]
    assert second_data["versionId"] != first_data["versionId"]
    second_versions = (await student.get(second_path)).json()["data"]
    assert [version["originalFilename"] for version in second_versions] == ["second.zip"]

    # Replaying the original key against the original project is still idempotent.
    replay = await student.post(
        alice_path,
        data={"requestId": key},
        files={"file": ("alice.zip", alice_content, "application/zip")},
    )
    assert replay.status_code == 202, replay.text
    replay_data = replay.json()["data"]
    assert replay_data["projectId"] == first_data["projectId"]
    assert replay_data["versionId"] == first_data["versionId"]
    assert replay_data["taskId"] == first_data["taskId"]


async def test_concurrent_create_has_one_project(student):
    payload = {"name": "concurrent", "requestId": str(uuid4())}
    responses = await asyncio.gather(
        *[student.post("/api/v1/projects", json=payload) for _ in range(3)]
    )
    assert all(response.status_code == 201 for response in responses)
    assert len({response.json()["data"]["id"] for response in responses}) == 1
    assert len((await student.get("/api/v1/projects")).json()["data"]) == 1


async def test_preview_and_document_projects_are_private(student, app_database):
    resume = (
        await student.post(
            "/api/v1/resumes",
            data={"title": "运营简历"},
            files={"file": ("resume.txt", "有用户调研和运营经验".encode(), "text/plain")},
        )
    ).json()["data"]
    preview_path = f"/api/v1/resume-versions/{resume['versionId']}/preview"
    preview = (await student.get(preview_path)).json()["data"]
    assert preview["status"] == "completed"
    assert preview["id"] == resume["versionId"]
    assert preview["title"] == "运营简历"
    assert preview["originalFilename"] == "resume.txt"
    assert preview["versionNumber"] == 1
    assert preview["sections"][0]["sectionType"] == "document"
    assert "用户调研" in preview["sections"][0]["content"]
    project = (await student.post("/api/v1/projects", json={"name": "运营作品"})).json()["data"]
    version = (
        await student.post(
            f"/api/v1/projects/{project['id']}/versions",
            files={
                "file": ("campaign.txt", "活动策划方案\n目标：提升参与率".encode(), "text/plain")
            },
        )
    ).json()["data"]
    files_path = f"/api/v1/project-versions/{version['versionId']}/files"
    files = (await student.get(files_path)).json()["data"]
    assert len(files) == 1 and files[0]["language"] == "Document"
    content_path = f"/api/v1/project-files/{files[0]['id']}"
    content = (await student.get(content_path)).json()["data"]
    assert content["projectVersionId"] == version["versionId"]
    assert "活动策划" in content["content"]
    async with AsyncClient(
        transport=ASGITransport(app=app_database), base_url="http://test"
    ) as bob:
        await register(bob, "preview-bob@example.com")
        for path in (preview_path, files_path, content_path):
            assert (await bob.get(path)).status_code == 404
        await register(bob, "preview-enterprise@example.com", role="enterprise")
        assert (await bob.get(preview_path)).status_code == 403


async def test_resume_preview_reads_the_requested_version_even_when_archived(student):
    uploaded = await student.post(
        "/api/v1/resumes",
        data={"title": "项目实习简历"},
        files={"file": ("old.txt", b"Old saved resume text.", "text/plain")},
    )
    assert uploaded.status_code == 202, uploaded.text
    ids = uploaded.json()["data"]
    # Create a historical two-version fixture in the test database only.
    async with portfolio_service.async_session_factory() as session:
        newer = ResumeVersion(
            resume_id=UUID(ids["resumeId"]),
            version_number=2,
            storage_key="fixture/new.pdf",
            content_hash="newer-content",
            mime_type="application/pdf",
            size_bytes=100,
            parse_status="completed",
            original_filename=None,
        )
        session.add(newer)
        await session.flush()
        for page in (2, 1):
            session.add(ResumeSection(
                resume_version_id=newer.id,
                section_type="ocr_page" if page == 2 else "page",
                content=f"Page {page} of newer material",
                page_number=page,
            ))
        await session.commit()
        newer_id = newer.id
    archive = await student.patch(
        f"/api/v1/materials/resume/{ids['resumeId']}/archive",
        json={"archived": True},
    )
    assert archive.status_code == 200, archive.text
    assert (await student.get("/api/v1/resumes")).json()["data"] == []
    old = await student.get(f"/api/v1/resume-versions/{ids['versionId']}/preview")
    assert old.status_code == 200, old.text
    old_data = old.json()["data"]
    assert (old_data["title"], old_data["originalFilename"], old_data["versionNumber"]) == (
        "项目实习简历", "old.txt", 1,
    )
    assert old_data["sections"][0]["content"] == "Old saved resume text."
    new = await student.get(f"/api/v1/resume-versions/{newer_id}/preview")
    assert new.status_code == 200, new.text
    new_data = new.json()["data"]
    assert new_data["originalFilename"] is None
    assert new_data["versionNumber"] == 2
    assert [
        (section["pageNumber"], section["sectionType"]) for section in new_data["sections"]
    ] == [
        (1, "page"),
        (2, "ocr_page"),
    ]


async def test_corrupt_document_fails_without_internal_paths(student):
    response = await student.post(
        "/api/v1/resumes",
        data={"title": "broken"},
        files={"file": ("broken.pdf", b"not a PDF", "application/pdf")},
    )
    assert response.status_code == 202
    version = (await student.get("/api/v1/resumes")).json()["data"][0]["versions"][0]
    assert version["status"] == "failed"
    assert "文件" in version["errorMessage"]
    assert "storage" not in version["errorMessage"]
    preview = await student.get(f"/api/v1/resume-versions/{version['id']}/preview")
    assert preview.status_code == 200, preview.text
    assert preview.json()["data"]["status"] == "failed"
    assert preview.json()["data"]["sections"] == []

async def test_resume_upload_request_id_recovers_lost_response_without_duplicate(
    student, app_database
):
    request_id = str(uuid4())
    data = {"title": "校招简历", "requestId": request_id}
    files = {"file": ("resume.txt", "Python项目经历".encode(), "text/plain")}
    first = await student.post("/api/v1/resumes", data=data, files=files)
    assert first.status_code == 202, first.text
    first_data = first.json()["data"]

    replay = await student.post("/api/v1/resumes", data=data, files=files)
    assert replay.status_code == 202, replay.text
    replay_data = replay.json()["data"]
    assert (replay_data["resumeId"], replay_data["versionId"], replay_data["taskId"]) == (
        first_data["resumeId"], first_data["versionId"], first_data["taskId"]
    )
    history = (await student.get("/api/v1/resumes")).json()["data"]
    assert sum(len(resume["versions"]) for resume in history) == 1

    conflict = await student.post(
        "/api/v1/resumes",
        data={"title": "校招简历", "requestId": request_id},
        files={"file": ("resume.txt", b"different bytes", "text/plain")},
    )
    assert conflict.status_code == 409

    deliberate = await student.post(
        "/api/v1/resumes",
        data={"title": "校招简历", "requestId": str(uuid4())},
        files={"file": ("resume.txt", "Python项目经历".encode(), "text/plain")},
    )
    assert deliberate.status_code == 202
    assert deliberate.json()["data"]["resumeId"] != first_data["resumeId"]


@pytest.mark.parametrize("different_content", [False, True])
async def test_overlapping_resume_upload_replays_or_rejects_reused_key(
    student, app_database, monkeypatch, different_content
):
    original_lookup = PortfolioRepository.resume_by_request
    first_miss = asyncio.Event()
    committed = asyncio.Event()

    async def pause_first_miss(self, student_id, request_id):
        found = await original_lookup(self, student_id, request_id)
        if found is None and not first_miss.is_set():
            first_miss.set()
            await asyncio.wait_for(committed.wait(), 10)
        return found

    monkeypatch.setattr(PortfolioRepository, "resume_by_request", pause_first_miss)
    data = {"title": "并发重试回归", "requestId": str(uuid4())}
    files = {"file": ("resume.txt", b"Python project", "text/plain")}
    retry_files = {"file": ("resume.txt", b"Different" if different_content
                            else b"Python project", "text/plain")}
    async with AsyncClient(
        transport=ASGITransport(app=app_database, raise_app_exceptions=False),
        base_url="http://test",
        cookies=student.cookies,
    ) as duplicate:
        retry = asyncio.create_task(duplicate.post("/api/v1/resumes", data=data, files=retry_files))
        try:
            await asyncio.wait_for(first_miss.wait(), 10)
            first = await student.post("/api/v1/resumes", data=data, files=files)
            assert first.status_code == 202, first.text
        finally:
            committed.set()
            replay = await asyncio.wait_for(retry, 10)
    assert replay.status_code == (409 if different_content else 202), replay.text
    if not different_content:
        first_data, replay_data = first.json()["data"], replay.json()["data"]
        for field in ("resumeId", "versionId", "taskId"):
            assert replay_data[field] == first_data[field]
    history = (await student.get("/api/v1/resumes")).json()["data"]
    assert sum(len(resume["versions"]) for resume in history) == 1



async def test_resume_new_version_preserves_preview_owner_and_retry_keys(student, app_database):
    first = {
        "data": {"title": "应聘简历", "requestId": str(uuid4())},
        "files": {"file": ("original.txt", b"Original profile", "text/plain")},
    }
    original = (await student.post("/api/v1/resumes", **first)).json()["data"]
    resume_id = original["resumeId"]
    url = f"/api/v1/resumes/{resume_id}/versions"
    request = {"requestId": str(uuid4())}
    newer = {"file": ("latest.txt", b"Revised profile", "text/plain")}
    assert (await student.post(url, files=newer)).status_code == 422
    uploaded = await student.post(url, data=request, files=newer)
    assert uploaded.status_code == 202, uploaded.text
    version = uploaded.json()["data"]
    assert version["resumeId"] == resume_id
    assert version["versionId"] != original["versionId"]
    replay = (await student.post(url, data=request, files=newer)).json()["data"]
    initial = (await student.post("/api/v1/resumes", **first)).json()["data"]
    for key in ("versionId", "taskId"):
        assert replay[key] == version[key]
        assert initial[key] == original[key]
    for name, content in (("latest.txt", b"changed"), ("another.txt", b"Revised profile")):
        files = {"file": (name, content, "text/plain")}
        result = await student.post(url, data=request, files=files)
        assert result.status_code == 409
    history = (await student.get("/api/v1/resumes")).json()["data"]
    assert len(history) == 1
    assert [v["versionNumber"] for v in history[0]["versions"]] == [2, 1]
    async with AsyncClient(
        transport=ASGITransport(app=app_database), base_url="http://test"
    ) as other:
        await register(other, "another@example.com")
        assert (await other.post(url, data=request, files=newer)).status_code == 404
        for value, content in ((original, "Original profile"), (version, "Revised profile")):
            preview = f"/api/v1/resume-versions/{value['versionId']}/preview"
            assert (await other.get(preview)).status_code == 404
            response = (await student.get(preview)).json()["data"]
            assert response["sections"][0]["content"] == content
    archived = await student.patch(
        f"/api/v1/materials/resume/{resume_id}/archive", json={"archived": True}
    )
    assert archived.status_code == 200
    blocked = await student.post(url, data={"requestId": str(uuid4())}, files=newer)
    assert blocked.status_code == 404
