import asyncio
import json
from pathlib import Path
from uuid import UUID

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select, update

from app.core.config import settings
from app.models.portfolio import Project, ProjectVersion, Resume, ResumeVersion
from app.services import portfolio
from app.tests.test_jobs_api import jobs_db, register  # noqa: F401
from evals import seed_role_materials


@pytest.fixture
async def student(jobs_db, monkeypatch, tmp_path):  # noqa: F811
    app, factory = jobs_db
    monkeypatch.setattr(portfolio, "async_session_factory", factory)
    monkeypatch.setattr(settings, "storage_base_dir", tmp_path / "storage")
    monkeypatch.setattr(settings, "semantic_retrieval_enabled", False)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        await register(client, "seed-test@example.com", "student")
        yield client


@pytest.mark.parametrize(
    ("rename", "legacy"),
    [(False, False), (True, False), (False, True)],
    ids=["archived", "archived-and-edited", "legacy-description"],
)
async def test_reseed_reuses_archived_materials_without_create_calls(student, rename, legacy):
    cases = json.loads((seed_role_materials.ROOT / "demo/role-cases.json").read_text("utf-8"))
    assets = seed_role_materials.ROOT / "jianli/public/demo-assets/cases"
    loop = asyncio.get_running_loop()
    writes = []

    class SeederClient:
        def get(self, path, **kwargs):
            return asyncio.run_coroutine_threadsafe(
                student.get(f"/api/v1{path}", **kwargs), loop
            ).result()

        def post(self, path, **kwargs):
            writes.append(Path(path).name)
            return asyncio.run_coroutine_threadsafe(
                student.post(f"/api/v1{path}", **kwargs), loop
            ).result()

    async def seed_once():
        records = []
        await asyncio.to_thread(
            seed_role_materials.seed, SeederClient(), cases[:1], assets, records,
        )
        assert records[0]["stage"] == "completed"
        return records[0]

    first = await seed_once()
    assert writes == ["resumes", "projects", "versions"]
    project = (await student.get("/api/v1/projects")).json()["data"][0]
    assert project["description"] == "公开样例作品，未执行，不代表本人贡献。"
    resume = (await student.get("/api/v1/resumes")).json()["data"][0]
    for kind, material_id in [("resume", resume["id"]), ("project", first["projectId"])]:
        archived = await student.patch(
            f"/api/v1/materials/{kind}/{material_id}/archive", json={"archived": True}
        )
        assert archived.status_code == 200, archived.text
        response = await student.get(f"/api/v1/{kind}s")
        assert response.json()["data"] == []

    if legacy:
        async with portfolio.async_session_factory() as session:
            await session.execute(
                update(Project).where(Project.id == UUID(first["projectId"])).values(
                    description="合成静态测试作品，未执行，不代表本人贡献。",
                    create_request_id=None,
                )
            )
            await session.commit()
    elif rename:
        async with portfolio.async_session_factory() as session:
            await session.execute(update(Resume).where(Resume.id == UUID(resume["id"])).values(
                title="Edited resume", upload_request_id=None,
            ))
            await session.execute(
                update(Project).where(Project.id == UUID(first["projectId"])).values(
                    name="Edited project", description="Edited description", create_request_id=None,
                )
            )
            await session.commit()

    writes.clear()
    replayed = await seed_once()
    assert writes == []
    assert replayed == {**first, "resumeReused": True, "projectReused": True}
    async with portfolio.async_session_factory() as session:
        for model in (Resume, ResumeVersion, Project, ProjectVersion):
            assert await session.scalar(select(func.count()).select_from(model)) == 1
        saved_resume = await session.get(Resume, UUID(resume["id"]))
        saved_project = await session.get(Project, UUID(first["projectId"]))
        assert saved_resume.is_archived and saved_project.is_archived
        if rename:
            assert saved_resume.title == "Edited resume"
            assert (saved_project.name, saved_project.description) == (
                "Edited project", "Edited description",
            )
