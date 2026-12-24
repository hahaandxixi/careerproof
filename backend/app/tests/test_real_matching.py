"""Exercise the persisted upload-to-report workflow without the production database.

The fixture uses temporary SQLite by default or a unique disposable PostgreSQL
schema when CAREERPROOF_TEST_DATABASE_URL is explicitly configured. Parsers still
execute in their real isolated worker processes; production rows are never used.
"""

import asyncio
import io
import json
import os
import re
import zipfile
from uuid import UUID, uuid4

import httpx
import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, select, text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.agents.contracts import (
    AIRating,
    AIRequirementAnalysis,
    CriterionDecision,
    EvidenceAnalysis,
    EvidenceTaskPlan,
    ModelUsage,
    validate_grounded_analysis,
)
from app.agents.evidence_workflow import EvidenceWorkflowOutcome, build_evidence_contexts
from app.agents.provider import DeepSeekProvider
from app.core.config import settings
from app.core.database import Base, get_session
from app.main import create_app
from app.models.analysis import (
    AgentStep,
    AiUsageLog,
    AnalysisTask,
    EvidenceSource,
    MatchItem,
    MatchReport,
    SkillEvidence,
)
from app.models.enums import TaskStatus
from app.models.evidence_growth import EvidenceGrowthTask
from app.models.identity import User
from app.models.portfolio import ProjectFile, ProjectVersion, ResumeVersion
from app.services import analysis as analysis_service
from app.services import portfolio as portfolio_service
from app.tests.budget_fixture_helpers import activate_owned_test_budget
from app.tests.test_jobs_api import organization, register, staff_open_jobs
from app.tools.storage import LocalStorage


@pytest.fixture
async def matching_db(tmp_path, monkeypatch):
    database_url = os.environ.get("CAREERPROOF_TEST_DATABASE_URL")
    schema_name = None
    if database_url:
        if not database_url.startswith("postgresql+asyncpg://"):
            raise ValueError("The integration database must use postgresql+asyncpg")
        schema_name = f"cp_test_{uuid4().hex}"
        assert re.fullmatch(r"cp_test_[0-9a-f]{32}", schema_name)
        engine = create_async_engine(
            database_url,
            connect_args={"server_settings": {"search_path": f"{schema_name},public"}},
        )
    else:
        engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'matching.db'}")

        @event.listens_for(engine.sync_engine, "connect")
        def configure_sqlite(connection, _record):
            connection.create_function(
                "num_nonnulls", -1, lambda *args: sum(a is not None for a in args)
            )
            cursor = connection.cursor()
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.close()

    app = create_app()
    schema_created = False
    try:
        if schema_name:
            async with engine.begin() as connection:
                await connection.execute(text(f'CREATE SCHEMA "{schema_name}"'))
            schema_created = True
        async with engine.begin() as connection:
            if schema_name:
                assert await connection.scalar(text("SELECT current_schema()")) == schema_name
            await connection.run_sync(
                lambda sync: Base.metadata.create_all(
                    sync,
                    tables=[t for t in Base.metadata.sorted_tables
                            if schema_name or t.name != "knowledge_chunks"],
                    checkfirst=False,
                )
            )
            if schema_name:
                for name in (t.name for t in Base.metadata.sorted_tables):
                    assert await connection.scalar(text(
                        "SELECT n.nspname FROM pg_class c "
                        "JOIN pg_namespace n ON n.oid=c.relnamespace "
                        "WHERE c.oid=to_regclass(:name)",
                    ), {"name": name}) == schema_name
        factory = async_sessionmaker(engine, expire_on_commit=False)
        await activate_owned_test_budget(factory, schema=schema_name)

        async def session_override():
            async with factory() as session:
                yield session

        app.dependency_overrides[get_session] = session_override
        monkeypatch.setattr(analysis_service, "async_session_factory", factory)
        monkeypatch.setattr(portfolio_service, "async_session_factory", factory)
        monkeypatch.setattr("app.api.v1.analysis.async_session_factory", factory)
        monkeypatch.setattr(settings, "storage_base_dir", tmp_path / "materials")
        yield app, factory
    finally:
        app.dependency_overrides.clear()
        if schema_created:
            # Only this fixture's generated schema is removed; never target public.
            assert re.fullmatch(r"cp_test_[0-9a-f]{32}", schema_name)
            async with engine.begin() as connection:
                await connection.execute(text(f'DROP SCHEMA "{schema_name}" CASCADE'))
        await engine.dispose()


def source_archive(
    extra: str = "", body: str = "    return sum(value for value in values if value > 0)\n"
) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        archive.writestr(
            "src/report.py",
            "def calculate_total(values):\n" + body + extra,
        )
    return buffer.getvalue()


async def create_open_job(owner, **params):
    job = await create_job(owner, **params)
    await staff_open_jobs(owner._transport.app, {"id": job["enterpriseId"]})
    return job


async def create_job(owner, *, category="software", skills=("Python",)):
    org = await organization(owner)
    response = await owner.post(
        "/api/v1/jobs",
        json={
            "enterpriseId": org["id"],
            "companyName": org["name"],
            "title": "原始岗位标题",
            "status": "published",
            "category": category,
            "requirements": [
                {"rawText": f"具备{skill}相关实践材料", "skillName": skill} for skill in skills
            ],
        },
    )
    assert response.status_code == 201, response.text
    return response.json()["data"]


async def upload_materials(
    student, *, document: str | None = None, source_zip: bytes | None = None,
):
    response = await student.post(
        "/api/v1/resumes",
        data={"title": "本人简历"},
        files={
            "file": (
                "resume.txt",
                "本人完成Python课程项目，也参与活动策划实践。".encode(),
                "text/plain",
            )
        },
    )
    assert response.status_code == 202, response.text
    resume = response.json()["data"]
    project_response = await student.post(
        "/api/v1/projects", json={"name": "本人课程实践", "requestId": str(uuid4())}
    )
    assert project_response.status_code == 201, project_response.text
    project = project_response.json()["data"]
    file = (
        ("campaign.txt", document.encode(), "text/plain")
        if document is not None
        else (
            "source.zip",
            source_zip if source_zip is not None else source_archive(),
            "application/zip",
        )
    )
    response = await student.post(
        f"/api/v1/projects/{project['id']}/versions",
        data={"requestId": str(uuid4())},
        files={"file": file},
    )
    assert response.status_code == 202, response.text
    version = response.json()["data"]
    for upload in (resume, version):
        task = await student.get(f"/api/v1/analysis-tasks/{upload['taskId']}")
        assert task.status_code == 200, task.text
        assert task.json()["data"]["status"] == "completed", task.text
    return resume, project, version


async def match_report(student, job, resume, version, **extra):
    accepted = await student.post(
        "/api/v1/matches",
        json={
            "jobId": job["id"],
            "resumeVersionId": resume["versionId"],
            "projectVersionIds": [version["versionId"]],
            **extra,
        },
    )
    assert accepted.status_code == 202, accepted.text
    task_id = accepted.json()["data"]["taskId"]
    task = await student.get(f"/api/v1/analysis-tasks/{task_id}")
    assert task.status_code == 200, task.text
    assert task.json()["data"]["status"] == "completed", task.text
    report_id = task.json()["data"]["reportId"]
    report = await student.get(f"/api/v1/match-reports/{report_id}")
    assert report.status_code == 200, report.text
    return report.json()["data"]


async def test_rules_explain_selected_source_without_requesting_duplicate_upload(
    matching_db, monkeypatch,
):
    app, factory = matching_db
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as package:
        package.writestr("service.py", (
            "def reserve(connection, units):\n"
            "    if units < 1:\n"
            "        raise ValueError('invalid units')\n"
            "    connection.execute('UPDATE stock SET units = units - ?', (units,))\n"
            "    return units\n"
        ))
        package.writestr("observations.txt", "1 passed; submitted record, not trusted execution")
    monkeypatch.setattr("app.tests.test_real_matching.source_archive", lambda: archive.getvalue())
    async with (
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as owner,
        AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as student,
    ):
        await register(owner, "narrative-hr@example.com")
        job = await create_job(owner)
        await register(student, "narrative-student@example.com", "student")
        resume, _, version = await upload_materials(student)
        report = await match_report(student, job, resume, version, externalAiConsent=False)
        item = report["items"][0]
        assert "reserve" in item["explanation"]
        assert "service.py" in item["explanation"]
        assert "observations.txt" in item["evidenceLevelGap"]
        assert "无需重复上传" in item["evidenceLevelGap"]
        assert "不代表运行成功" in item["evidenceLevelGap"]
        assert item["evidenceLevel"] == 3  # Interpretation changes, no rating change.
        assert item["aiStatus"] == "not_used"
        assert report["actionPlan"][0]["action"] == item["evidenceLevelGap"]
        async with factory() as session:
            saved = await session.scalar(select(MatchItem))
            assert saved.evidence_snapshot["ruleNarrative"]["version"] == "rule-narrative-v1"
        assert (await student.get(f"/api/v1/match-reports/{report['id']}")).json()["data"] == report


async def test_real_report_survives_login_and_preserves_sources_and_snapshots(matching_db):
    app, factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "hr@example.com")
        job = await create_job(owner)
        user = await register(student, "student@example.com", "student")
        resume, project, version = await upload_materials(student)
        # Client supplied identity or text cannot substitute for authenticated material versions.
        report = await match_report(
            student,
            job,
            resume,
            version,
            candidateName="伪造姓名",
            candidateId=str(uuid4()),
            resumeText="我精通一切技术",
            projectFiles=[{"path": "fake.py", "content": "fake"}],
        )
        assert report["candidateId"] == user["id"]
        assert report["candidateName"] == user["displayName"] != "伪造姓名"
        assert report["jobTitle"] == "原始岗位标题"
        assert 0 < report["overallScore"] < 100
        assert all(item["aiConfidence"] is None for item in report["items"])
        assert all(item["formulaVersion"] == "evidence-v6" for item in report["items"])
        assert all(
            item["evidenceLevelVersion"] == "practice-evidence-v6-requirement-conditions"
            for item in report["items"]
        )
        assert report["items"][0]["evidence"]["projectVersionId"] == version["versionId"]
        assert {m["id"] for m in report["materials"]} == {resume["versionId"], version["versionId"]}
        history = (await student.get("/api/v1/match-reports")).json()["data"]["items"]
        assert [row["id"] for row in history] == [report["id"]]
        async with factory() as session:
            evidence = list(await session.scalars(select(SkillEvidence)))
            assert evidence
            for record in evidence:
                assert str(record.analysis_task_id) == report["taskId"]
                assert record.skill_id is not None and record.evidence_source_id is not None
                source = await session.get(EvidenceSource, record.evidence_source_id)
                assert source.project_file_id is not None
                file = await session.get(ProjectFile, source.project_file_id)
                assert str(file.project_version_id) == version["versionId"]
                assert source.content_hash == file.content_hash
                assert source.locator["lineStart"] >= 1
            items = list(await session.scalars(select(MatchItem)))
            assert items and items[0].evidence_id is not None
        changed_job = await owner.patch(
            f"/api/v1/jobs/{job['id']}", json={"title": "更新后的岗位标题"}
        )
        assert changed_job.status_code == 200, changed_job.text
        next_version = await student.post(
            f"/api/v1/projects/{project['id']}/versions",
            data={"requestId": str(uuid4())},
            files={
                "file": (
                    "new-work.txt",
                    "这是新提交的不同作品材料，不能覆盖之前的分析报告。".encode(),
                    "text/plain",
                )
            },
        )
        assert next_version.status_code == 202, next_version.text
        assert (await student.get(f"/api/v1/match-reports/{report['id']}")).json()["data"] == report
        assert (await student.post("/api/v1/auth/logout")).status_code == 200
        assert (await student.get("/api/v1/match-reports")).status_code == 401
        login = await student.post(
            "/api/v1/auth/login",
            json={
                "email": "student@example.com",
                "password": "jobs-test-password",
            },
        )
        assert login.status_code == 200, login.text
        assert (await student.get("/api/v1/match-reports")).json()["data"]["items"] == history
        assert (await student.get(f"/api/v1/match-reports/{report['id']}")).json()["data"] == report
        # Enterprise authors cannot inspect students' privately generated analyses.
        assert (await owner.get(f"/api/v1/match-reports/{report['id']}")).status_code == 404
        assert (await owner.get(f"/api/v1/analysis-tasks/{report['taskId']}")).status_code == 404


async def test_stacked_fastapi_routes_keep_second_citation_resolvable(matching_db, monkeypatch):
    app, _factory = matching_db
    source_text = (
        '\n\nfrom fastapi import APIRouter\nrouter = APIRouter()\n\n'
        '@router.get("/health")\n@router.get("/ready")\n'
        'async def status():\n    return {"ok": True}\n\n'
        '@router.get("/version")\nasync def version():\n    return {"version": 1}\n'
    )
    archive = io.BytesIO()
    with zipfile.ZipFile(archive, "w") as package:
        package.writestr("src/report.py", source_text)

    async def fake_workflow(result, **_kwargs):
        contexts = build_evidence_contexts(result)
        answer = EvidenceAnalysis(
            summary="The submitted source defines FastAPI routes.",
            model="test-model",
            items=[AIRequirementAnalysis(
                requirement_id=contexts[0].requirement_id,
                explanation="The route definition is visible in R1-E2.",
                citation_ids=["R1-E2"],
                information_gap="The stored source does not establish the runtime response.",
                suggestion="Record one HTTP response for the route.",
                confidence=0.8,
                rating=AIRating(
                    level=1,
                    reason="The source contains a route handler.",
                    criteria=[
                        CriterionDecision(
                            criterion="relevance", supported=True, citation_ids=["R1-E2"],
                            reason="The decorator defines the endpoint.",
                        ),
                        CriterionDecision(
                            criterion="operation", supported=False, reason="Only source reviewed.",
                        ),
                        CriterionDecision(
                            criterion="task", supported=False, reason="No runtime result provided.",
                        ),
                    ],
                ),
            )],
        )
        validate_grounded_analysis(contexts, answer)
        return EvidenceWorkflowOutcome(contexts, answer, "test", "test-model", False, None)

    monkeypatch.setattr(analysis_service, "run_evidence_workflow", fake_workflow)
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "stacked-owner@example.com")
        job = await create_job(owner, skills=("FastAPI",))
        await register(student, "stacked-student@example.com", "student")
        resume, _project, version = await upload_materials(
            student, source_zip=archive.getvalue(),
        )
        report = await match_report(student, job, resume, version, externalAiConsent=True)

        item = report["items"][0]
        assert item["aiStatus"] == "validated"
        assert item["aiCitationIds"] == ["R1-E2"]
        sources = item["evidenceList"]
        cited = [source for source in sources if source["citationId"] == "R1-E2"]
        assert len(cited) == 1
        source = cited[0]
        routes = [entry for entry in sources if entry["evidenceType"] == "fastapi_route"]
        assert routes == [sources[0], source]
        assert '@router.get("/ready")' in routes[0]["snippet"]
        assert '@router.get("/version")' in source["snippet"]
        assert routes[0]["lineEnd"] < source["lineStart"]
        assert source["projectVersionId"] == version["versionId"]
        preview = await student.get(f'/api/v1/project-files/{source["projectFileId"]}')
        assert preview.status_code == 200, preview.text
        file = preview.json()["data"]
        assert file["projectVersionId"] == source["projectVersionId"]
        assert file["content"] == source_text
        assert source["snippet"] == "\n".join(
            file["content"].splitlines()[source["lineStart"] - 1 : source["lineEnd"]]
        )


@pytest.mark.parametrize(
    "provider_name,model_name", [("bailian", "qwen-plus-test"), ("zhipu", "glm-4.7-flash")]
)
async def test_validated_ai_explanations_and_citations_are_persisted(
    matching_db, monkeypatch, provider_name, model_name
):
    app, factory = matching_db
    history_reads = []

    async def fake_workflow(
        result, progress=None, *, external_allowed=True, external_skip_reason=None,
        history_loader=None, durable_observer_factory=None,
    ):
        del external_allowed, external_skip_reason
        del progress
        contexts = build_evidence_contexts(result)
        if history_loader:
            history_reads.append(await history_loader(contexts[0].requirement_id))
        return EvidenceWorkflowOutcome(
            contexts=contexts,
            analysis=EvidenceAnalysis(
                summary="千问基于规则证据生成的合成测试结论。",
                model=model_name,
                usage=ModelUsage(input_tokens=320, output_tokens=88, latency_ms=640),
                items=[
                    AIRequirementAnalysis(
                        requirement_id=contexts[0].requirement_id,
                        explanation="路由实现为岗位要求提供了可定位的支持。",
                        citation_ids=[contexts[0].evidence[0].citation_id],
                        information_gap="运行结果仍需核验。",
                        suggestion="提交接口运行记录并核对响应状态。",
                        task_plan=EvidenceTaskPlan(
                            deliverable="具名接口运行记录",
                            steps=["运行合成接口并保存请求与响应"],
                            acceptance_checks=["响应状态与来源可定位"],
                        ),
                        confidence=0.84,
                    )
                ],
            ),
            provider=provider_name,
            model=model_name,
            fallback_used=False,
            fallback_reason=None,
            tool_calls=(
                {
                    "tool": "retrieve_more_evidence",
                    "requirementId": contexts[0].requirement_id,
                    "query": "FastAPI route implementation",
                    "resultCount": 1,
                    "scope": "current-upload-index",
                    "citationId": "R1-E2",
                },
            ),
        )

    monkeypatch.setattr(analysis_service, "run_evidence_workflow", fake_workflow)
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "ai-owner@example.com")
        job = await create_job(owner)
        await register(student, "ai-student@example.com", "student")
        resume, _project, version = await upload_materials(student)
        report = await match_report(
            student, job, resume, version, externalAiConsent=True
        )

        assert report["analysisMode"] == "ai_evidence"
        assert report["aiProvider"] == provider_name
        assert report["aiModel"] == model_name
        assert report["summary"].startswith("千问基于规则证据")
        assert report["aiToolCalls"][0]["scope"] == "current-upload-index"
        assert report["aiToolCalls"][0]["resultCount"] == 1
        item = report["items"][0]
        assert item["aiStatus"] == "validated"
        assert item["aiCitationIds"] == ["R1-E1"]
        assert item["evidenceList"][0]["citationId"] == "R1-E1"
        assert item["aiConfidence"] == 0.84
        assert item["aiTaskPlan"] == {
            "deliverable": "具名接口运行记录",
            "steps": ["运行合成接口并保存请求与响应"],
            "acceptanceChecks": ["响应状态与来源可定位"],
        }
        assert report["actionPlan"][0]["source"] == "ai_suggestion"
        assert report["actionPlan"][0]["requirementId"] == item["requirementId"]
        assert report["actionPlan"][0]["citationIds"] == ["R1-E1"]
        assert "核对响应状态" in report["actionPlan"][0]["action"]
        adopted_plan = {
            **item["aiTaskPlan"],
            "requirementId": item["requirementId"],
            "gapKind": "execution",
            "steps": ["学生确认后手动补充请求参数，再保存响应"],
        }
        growth = await student.post(
            f"/api/v1/match-reports/{report['id']}/growth-tasks",
            json=adopted_plan,
        )
        assert growth.status_code == 201, growth.text
        growth_id = growth.json()["data"]["id"]
        assert growth.json()["data"]["actionSource"] == "ai_suggestion"
        assert growth.json()["data"]["actionCitationIds"] == ["R1-E1"]
        assert growth.json()["data"]["plan"] == adopted_plan
        growth_reload = (await student.get(f"/api/v1/growth-tasks/{growth_id}")).json()["data"]
        assert growth_reload["plan"] == adopted_plan
        async with factory() as session:
            saved_growth = await session.get(EvidenceGrowthTask, UUID(growth_id))
            assert (
                saved_growth.base_snapshot["report"]["items"][0]["aiTaskPlan"]
                == item["aiTaskPlan"]
            )
        cached = await student.post(
            "/api/v1/matches",
            json={
                "jobId": job["id"],
                "resumeVersionId": resume["versionId"],
                "projectVersionIds": [version["versionId"]],
                "externalAiConsent": True,
            },
        )
        assert cached.status_code == 202, cached.text
        assert cached.json()["data"]["taskId"] == report["taskId"]
        assert cached.json()["data"]["status"] == "completed"
        with_history = await match_report(
            student, job, resume, version, externalAiConsent=True, usePreviousReport=True
        )
        assert with_history["taskId"] != report["taskId"]
        assert len(history_reads) == 1
        assert history_reads[0]["previousReportId"] == report["id"]
        comparison_response = await student.get(
            f"/api/v1/match-reports/{report['id']}/comparison/{with_history['id']}"
        )
        assert comparison_response.status_code == 200, comparison_response.text
        comparison_item = comparison_response.json()["data"]["items"][0]
        assert comparison_item["baseTaskPlan"] == item["aiTaskPlan"]
        assert comparison_item["targetTaskPlan"] == item["aiTaskPlan"]
        assert comparison_item["baseSuggestion"] == item["aiSuggestion"]
        async with factory() as session:
            history_task = await session.get(AnalysisTask, UUID(with_history["taskId"]))
            assert history_task.input_snapshot["previousReportId"] == report["id"]
        task = (await student.get(f"/api/v1/analysis-tasks/{report['taskId']}")).json()["data"]
        assert [step["name"] for step in task["steps"]] == [
            "核对材料版本",
            "检索候选证据",
            "补取并核对证据上下文",
            "混合检索补充候选上下文",
            "计算材料支持度",
            "模型证据分析",
            "校验模型引用",
            "保存可追溯报告",
        ]
        model_step = next(step for step in task["steps"] if step["name"] == "模型证据分析")
        assert model_step["payload"]["modelToolCalls"][0]["citationId"] == "R1-E2"
        # Simulate a legacy report saved before the stricter suggestion guard.
        # The original answer stays visible, but read-time action advice must stop using it.
        async with factory() as session:
            saved_item = await session.scalar(
                select(MatchItem).where(MatchItem.report_id == UUID(report["id"]))
            )
            snapshot = dict(saved_item.evidence_snapshot)
            old_ai = dict(snapshot["ai"])
            old_ai["suggestion"] = "请再次提交该函数源码。"
            old_ai["taskPlan"] = {
                "deliverable": "具名运行记录",
                "steps": ["再次提交该函数源码"],
                "acceptanceChecks": ["输出可定位"],
            }
            snapshot["ai"] = old_ai
            saved_item.evidence_snapshot = snapshot
            await session.commit()
        legacy = (await student.get(f"/api/v1/match-reports/{report['id']}")).json()["data"]
        assert legacy["items"][0]["aiSuggestion"] == "请再次提交该函数源码。"
        assert legacy["items"][0]["aiSuggestionRedundant"] is True
        assert legacy["items"][0]["aiTaskPlanWarning"] == (
            "AI任务草稿重复要求提交已完整展示的源码，请重新核对。"
        )
        assert legacy["actionPlan"][0]["source"] == "rules"
        review_url = (
            f"/api/v1/match-reports/{report['id']}/items/{item['requirementId']}/review"
        )
        reviewed = await student.patch(review_url, json={"status": "rejected"})
        assert reviewed.status_code == 200, reviewed.text
        refreshed = (await student.get(f"/api/v1/match-reports/{report['id']}")).json()["data"]
        assert refreshed["actionPlan"][0]["source"] == "review"
        assert refreshed["actionPlan"][0]["citationIds"] == []
        frozen_growth = (await student.get(f"/api/v1/growth-tasks/{growth_id}")).json()["data"]
        assert frozen_growth["actionSource"] == "ai_suggestion"
        assert frozen_growth["actionCitationIds"] == ["R1-E1"]
        assert frozen_growth["actionNeedsRecheck"] is False
        # A pre-v26 task may have frozen an old repeated-source answer. Keep its
        # provenance while warning on read; never silently rewrite the plan.
        async with factory() as session:
            growth_row = await session.get(EvidenceGrowthTask, UUID(growth_id))
            growth_snapshot = dict(growth_row.base_snapshot)
            base_report = dict(growth_snapshot["report"])
            old_items = [dict(value) for value in base_report["items"]]
            old_items[0]["aiSuggestion"] = "请再次提交该函数源码。"
            old_items[0]["aiSuggestionRedundant"] = False
            old_items[0]["aiTaskPlan"] = {
                "deliverable": "具名运行记录",
                "steps": ["再次提交该函数源码"],
                "acceptanceChecks": ["输出可定位"],
            }
            old_items[0].pop("aiTaskPlanWarning", None)
            base_report["items"] = old_items
            growth_snapshot["report"] = base_report
            growth_row.base_snapshot = growth_snapshot
            await session.commit()
        old_growth = (await student.get(f"/api/v1/growth-tasks/{growth_id}")).json()["data"]
        assert old_growth["actionSource"] == "ai_suggestion"
        assert old_growth["actionNeedsRecheck"] is True
        assert old_growth["taskPlanNeedsRecheck"] is True
        assert old_growth["taskPlanWarning"] == (
            "AI任务草稿重复要求提交已完整展示的源码，请重新核对。"
        )
        assert old_growth["plan"] == frozen_growth["plan"]
        async with factory() as session:
            saved_item = await session.scalar(
                select(MatchItem).where(MatchItem.report_id == UUID(report["id"]))
            )
            snapshot = dict(saved_item.evidence_snapshot)
            old_ai = dict(snapshot["ai"])
            old_ai["taskPlan"] = {"deliverable": "", "steps": [], "acceptanceChecks": []}
            snapshot["ai"] = old_ai
            saved_item.evidence_snapshot = snapshot
            await session.commit()
        malformed = await student.get(f"/api/v1/match-reports/{report['id']}")
        assert malformed.status_code == 200, malformed.text
        malformed_item = malformed.json()["data"]["items"][0]
        assert malformed_item["aiTaskPlan"] is None
        assert malformed_item["aiTaskPlanWarning"] == (
            "AI任务草稿格式无效，请重新核对原建议。"
        )
        async with factory() as session:
            usage = list(await session.scalars(select(AiUsageLog).where(
                AiUsageLog.analysis_task_id == UUID(report["taskId"]))))
            steps = list(await session.scalars(select(AgentStep).where(
                AgentStep.analysis_task_id == UUID(report["taskId"]))))
            assert len(usage) == 1 and usage[0].input_tokens == 320
            assert len(steps) == 8
        assert "return sum" in item["evidenceList"][0]["snippet"]
        assert item["evidenceList"][0]["contextComplete"] is True


async def test_daily_ai_budget_uses_persisted_usage(matching_db, monkeypatch):
    app, factory = matching_db
    transport = ASGITransport(app=app)
    async with AsyncClient(transport=transport, base_url="http://test") as student:
        await register(student, "budget-student@example.com", "student")

    async with factory() as session:
        user = await session.scalar(
            select(User).where(User.email == "budget-student@example.com")
        )
        task = AnalysisTask(
            created_by=user.id,
            task_type="job_match",
            status=TaskStatus.COMPLETED,
            input_snapshot={},
        )
        session.add(task)
        await session.flush()
        session.add(
            AiUsageLog(
                analysis_task_id=task.id,
                model="synthetic",
                input_tokens=120,
                output_tokens=30,
            )
        )
        await session.commit()
        monkeypatch.setattr(settings, "ai_daily_report_limit", 1)

        allowed, reason, stats = await analysis_service._daily_ai_budget(session, user.id)

        assert allowed is False and reason == "daily_report_limit"
        assert stats == {"reportCount": 1, "inputTokens": 120, "outputTokens": 30}


@pytest.mark.parametrize("failure", ["context", "configuration", "request", "validation"])
async def test_model_stage_failure_still_persists_rule_report(matching_db, monkeypatch, failure):
    app, _factory = matching_db
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_provider", "qianwen")
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)

    class Provider:
        name = "bailian"

        async def analyze_evidence(self, *, contexts):
            if failure == "request":
                raise TimeoutError("synthetic timeout")
            return EvidenceAnalysis(
                summary="证明具备Python开发能力",
                model="synthetic",
                items=[
                    AIRequirementAnalysis(
                        requirement_id=contexts[0].requirement_id,
                        explanation="测试用例",
                        citation_ids=[],
                        confidence=0.5,
                    )
                ],
            )

    def factory():
        if failure == "configuration":
            raise ValueError("synthetic configuration")
        return Provider()

    monkeypatch.setattr("app.agents.evidence_workflow.get_ai_provider", factory)
    if failure == "context":

        def broken_context(_result):
            raise ValueError("synthetic context")

        monkeypatch.setattr("app.agents.evidence_workflow.build_evidence_contexts", broken_context)
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "fault-owner@example.com")
        job = await create_job(owner)
        await register(student, "fault-student@example.com", "student")
        resume, _, version = await upload_materials(student)
        report = await match_report(
            student, job, resume, version, externalAiConsent=True
        )
        assert report["analysisMode"] == "rules" and report["aiFallbackUsed"]
        assert report["overallScore"] == 65
        assert "return sum" in report["items"][0]["evidenceList"][0]["snippet"]
        assert "证明具备" not in report["summary"]
        assert (await student.get(f"/api/v1/match-reports/{report['id']}")).json()["data"] == report


async def test_matching_materials_and_reports_are_owner_scoped(matching_db):
    app, _factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as alice,
        AsyncClient(transport=transport, base_url="http://test") as bob,
    ):
        await register(owner, "hr@example.com")
        job = await create_job(owner)
        await register(alice, "alice@example.com", "student")
        await register(bob, "bob@example.com", "student")
        resume, _project, version = await upload_materials(alice)
        bob_resume, _bob_project, bob_version = await upload_materials(bob)
        report = await match_report(alice, job, resume, version)
        for payload in (
            {
                "resumeVersionId": resume["versionId"],
                "projectVersionIds": [bob_version["versionId"]],
            },
            {
                "resumeVersionId": bob_resume["versionId"],
                "projectVersionIds": [version["versionId"]],
            },
        ):
            response = await bob.post("/api/v1/matches", json={"jobId": job["id"], **payload})
            assert response.status_code == 404, response.text
        assert (await bob.get(f"/api/v1/match-reports/{report['id']}")).status_code == 404
        assert (await bob.get(f"/api/v1/analysis-tasks/{report['taskId']}")).status_code == 404
        assert (await bob.get("/api/v1/match-reports")).json()["data"]["items"] == []
        # A frontend submitting only a fabricated candidate payload cannot create a match.
        fake = await bob.post(
            "/api/v1/matches",
            json={
                "jobId": job["id"],
                "candidateName": "Alice",
                "resumeText": "Python",
            },
        )
        assert fake.status_code == 422, fake.text


async def test_pending_materials_are_rejected_and_operations_documents_are_evaluated(matching_db):
    app, factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "hr@example.com")
        job = await create_job(owner, category="operations", skills=("活动策划", "Kubernetes"))
        await register(student, "student@example.com", "student")
        document = (
            "校园社团招新活动策划书\n"
            "活动目标：在新学期开学两周内完成两百名新同学的报名登记，并持续记录报名转化情况。\n"
            "目标受众：重点面向大一新生与需要跨专业组队实践的大二学生，通过班级宣讲介绍活动。\n"
            "活动预算：总费用控制在一千元以内，其中场地物料六百元、宣传印刷三百元、机动费用一百元。\n"
            "执行排期：第一周周一完成报名表设计，周三举办宣讲，第二周周五汇总结果并进行团队复盘。\n"
        )
        resume, _project, version = await upload_materials(student, document=document)
        payload = {
            "jobId": job["id"],
            "resumeVersionId": resume["versionId"],
            "projectVersionIds": [version["versionId"]],
        }
        async with factory() as session:
            row = await session.get(ResumeVersion, UUID(resume["versionId"]))
            row.parse_status = "running"
            await session.commit()
        assert (await student.post("/api/v1/matches", json=payload)).status_code == 409
        async with factory() as session:
            row = await session.get(ResumeVersion, UUID(resume["versionId"]))
            row.parse_status = "completed"
            project_version = await session.get(ProjectVersion, UUID(version["versionId"]))
            project_version.analysis_status = "running"
            await session.commit()
        assert (await student.post("/api/v1/matches", json=payload)).status_code == 409
        async with factory() as session:
            row = await session.get(ProjectVersion, UUID(version["versionId"]))
            row.analysis_status = "completed"
            await session.commit()
        report = await match_report(student, job, resume, version)
        assert report["jobCategory"] == "operations"
        items = {item["skill"]: item for item in report["items"]}
        assert 0 < items["活动策划"]["finalScore"] < 100
        assert items["活动策划"]["evidence"]["evidenceType"] == "document_structure"
        assert items["Kubernetes"]["verdict"] == "unsupported"
        assert items["Kubernetes"]["finalScore"] is None
        assert report["overallScore"] == items["活动策划"]["finalScore"]


async def test_pending_and_running_matches_coalesce_and_use_frozen_inputs(matching_db, monkeypatch):
    app, factory = matching_db
    transport = ASGITransport(app=app)
    callbacks = []

    class DeferredRunner:
        def submit(self, _background_tasks, callback, *args):
            callbacks.append((callback, args))

    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "hr@example.com")
        job = await create_job(owner)
        user = await register(student, "student@example.com", "student")
        resume, project, version = await upload_materials(student)
        monkeypatch.setattr("app.api.v1.analysis.FastAPIBackgroundTaskRunner", DeferredRunner)
        payload = {
            "jobId": job["id"],
            "resumeVersionId": resume["versionId"],
            "projectVersionIds": [version["versionId"]],
        }
        first = await student.post("/api/v1/matches", json=payload)
        second = await student.post("/api/v1/matches", json=payload)
        assert first.status_code == second.status_code == 202
        task_id = first.json()["data"]["taskId"]
        assert second.json()["data"]["taskId"] == task_id
        assert second.json()["data"]["status"] == "pending"
        assert (
            await owner.patch(f"/api/v1/jobs/{job['id']}", json={"title": "排队后修改的岗位标题"})
        ).status_code == 200
        assert (
            await owner.patch(f"/api/v1/jobs/{job['id']}", json={"requirements": []})
        ).status_code == 409
        new_version = await student.post(
            f"/api/v1/projects/{project['id']}/versions",
            data={"requestId": str(uuid4())},
            files={
                "file": (
                    "new.txt",
                    "这份新版本没有代码实现，不应改变排队任务。".encode(),
                    "text/plain",
                )
            },
        )
        assert new_version.status_code == 202, new_version.text
        async with factory() as session:
            current_user = await session.get(User, UUID(user["id"]))
            current_user.display_name = "排队后修改的姓名"
            await session.commit()
        started, release = asyncio.Event(), asyncio.Event()
        original_isolated = analysis_service.run_isolated

        async def blocked_isolated(*args, **kwargs):
            started.set()
            await release.wait()
            return await original_isolated(*args, **kwargs)

        monkeypatch.setattr(analysis_service, "run_isolated", blocked_isolated)
        callback, args = callbacks[0]
        execution = asyncio.create_task(callback(*args))
        try:
            await asyncio.wait_for(started.wait(), timeout=10)
            third = await student.post("/api/v1/matches", json=payload)
            assert third.status_code == 202, third.text
            assert third.json()["data"] == {"taskId": task_id, "status": "running"}
        finally:
            release.set()
            await asyncio.wait_for(execution, timeout=30)
        # Duplicated callbacks may be scheduled, but only one can claim the task.
        for callback, args in callbacks[1:]:
            await callback(*args)
        task = (await student.get(f"/api/v1/analysis-tasks/{task_id}")).json()["data"]
        assert task["status"] == "completed", task
        report = (await student.get(f"/api/v1/match-reports/{task['reportId']}")).json()["data"]
        assert report["jobTitle"] == job["title"]
        assert report["candidateName"] == user["displayName"]
        assert report["items"][0]["evidence"]["projectVersionId"] == version["versionId"]
        assert {m["id"] for m in report["materials"]} == {resume["versionId"], version["versionId"]}
        async with factory() as session:
            tasks = list(
                await session.scalars(
                    select(AnalysisTask).where(AnalysisTask.task_type == "job_match")
                )
            )
            assert len(tasks) == 1 and tasks[0].attempt == 1
            assert len(list(await session.scalars(select(MatchReport)))) == 1


@pytest.mark.parametrize("external", [False, True])
async def test_failed_match_retry_requires_new_external_consent(matching_db, monkeypatch, external):
    app, factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
        AsyncClient(transport=transport, base_url="http://test") as stranger,
    ):
        await register(owner, "hr@example.com")
        job = await create_job(owner)
        await register(student, "student@example.com", "student")
        await register(stranger, "stranger@example.com", "student")
        resume, _project, version = await upload_materials(student)
        original_isolated = analysis_service.run_isolated

        async def fail_worker(*_args, **_kwargs):
            raise RuntimeError("internal worker secret must not reach the browser")

        monkeypatch.setattr(analysis_service, "run_isolated", fail_worker)
        response = await student.post(
            "/api/v1/matches",
            json={
                "jobId": job["id"],
                "resumeVersionId": resume["versionId"],
                "projectVersionIds": [version["versionId"]],
                "externalAiConsent": external,
            },
        )
        assert response.status_code == 202, response.text
        task_id = response.json()["data"]["taskId"]
        task_url = f"/api/v1/analysis-tasks/{task_id}"
        task = (await student.get(task_url)).json()["data"]
        assert task["status"] == "failed" and task["reportId"] is None
        assert task["matchJobId"] == job["id"] and task["matchExternalAiConsent"] is external
        assert "internal worker secret" not in task["errorMessage"]
        assert (await stranger.post(f"{task_url}/retry")).status_code == 404
        assert (await owner.post(f"{task_url}/retry")).status_code == 404
        async with factory() as session:
            assert list(await session.scalars(select(MatchReport))) == []
            assert list(await session.scalars(select(SkillEvidence))) == []
            assert (await session.get(AnalysisTask, UUID(task_id))).attempt == 1
        monkeypatch.setattr(analysis_service, "run_isolated", original_isolated)
        retry = await student.post(f"{task_url}/retry")
        if external:
            assert retry.status_code == 409 and "重新选择材料" in retry.json()["message"]
            async with factory() as session:
                row = await session.get(AnalysisTask, UUID(task_id))
                assert row.status == TaskStatus.FAILED and row.attempt == 1
            return
        assert retry.status_code == 202 and retry.json()["data"]["taskId"] == task_id
        completed = (await student.get(task_url)).json()["data"]
        assert completed["status"] == "completed" and completed["errorMessage"] is None
        assert (await student.post(f"{task_url}/retry")).status_code == 409
        await analysis_service.execute_match_task(UUID(task_id))
        async with factory() as session:
            row = await session.get(AnalysisTask, UUID(task_id))
            assert row.status == TaskStatus.COMPLETED and row.attempt == 2
            assert len(list(await session.scalars(select(MatchReport)))) == 1
        history = (await student.get("/api/v1/match-reports")).json()["data"]["items"]
        assert len(history) == 1 and history[0]["id"] == completed["reportId"]


async def test_entirely_unsupported_job_has_null_overall_score(matching_db):
    app, _factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "hr@example.com")
        job = await create_job(owner, category="other", skills=("Kubernetes",))
        await register(student, "student@example.com", "student")
        resume, _project, version = await upload_materials(student)
        report = await match_report(student, job, resume, version)
        assert report["overallScore"] is None
        assert report["items"][0]["finalScore"] is None
        assert report["items"][0]["verdict"] == "unsupported"
        assert report["items"][0]["evidence"] is None


async def test_saved_report_projection_keeps_legacy_defaults_and_missing_evidence(matching_db):
    app, factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "legacy-report-owner@example.com")
        job = await create_job(owner, skills=("Python", "SQL"))
        await register(student, "legacy-report-student@example.com", "student")
        resume, _project, version = await upload_materials(student)
        generated = await match_report(student, job, resume, version)
        report_id = UUID(generated["id"])
        async with factory() as session:
            report = await session.get(MatchReport, report_id)
            report.job_snapshot = {}
            report.candidate_name = ""
            report.overall_score = None
            report.analysis_metadata = {}
            items = list(await session.scalars(
                select(MatchItem).where(MatchItem.report_id == report_id)
            ))
            with_source = next(
                item for item in items if item.evidence_snapshot["skill"] == "Python"
            )
            without_source = next(item for item in items if item != with_source)
            old_source = {
                key: with_source.evidence_snapshot["evidence"][key]
                for key in (
                    "skill", "evidence_type", "file_path", "line_start", "line_end",
                    "snippet", "strength", "explanation", "content_hash",
                )
            }
            old_source["snippet"] = "    return result\n"
            with_source.evidence_snapshot = {
                "requirementTitle": "历史原文",
                "skill": "Python",
                "evidence": old_source,
                "evidenceList": [
                    {**old_source, "citation_id": "legacy-second"},
                    {**old_source, "citation_id": "legacy-first"},
                ],
                "ai": {"taskPlan": {"invalid": True}},
            }
            with_source.evidence_id = None
            without_source.evidence_snapshot = None
            without_source.evidence_id = None
            without_source.final_score = None
            await session.commit()

        detail = (await student.get(f"/api/v1/match-reports/{report_id}")).json()["data"]
        history = (await student.get("/api/v1/match-reports")).json()["data"]["items"]
        expected_summary = {
            **{key: generated[key] for key in (
                "id", "taskId", "jobId", "candidateId", "summary", "createdAt",
            )},
            "jobTitle": "历史岗位",
            "jobCategory": "other",
            "candidateName": "历史用户",
            "overallScore": None,
            "analysisMode": "rules",
            "aiProvider": None,
            "aiModel": None,
            "aiFallbackUsed": False,
            "evidenceContextVersion": None,
        }
        assert len(history) == 1
        assert {key: history[0][key] for key in expected_summary} == expected_summary
        assert {key: detail[key] for key in expected_summary} == expected_summary
        assert [item["requirementId"] for item in detail["items"]] == [
            item["requirementId"] for item in generated["items"]
        ]
        items_by_requirement = {item["requirementId"]: item for item in detail["items"]}
        legacy = items_by_requirement[str(with_source.requirement_id)]
        missing = items_by_requirement[str(without_source.requirement_id)]
        assert legacy["requirementTitle"] == "历史原文"
        assert legacy["evidence"]["snippet"] == old_source["snippet"]
        assert legacy["evidence"]["contextComplete"] is False
        assert legacy["evidence"]["projectVersionId"] is None
        assert [source["citationId"] for source in legacy["evidenceList"]] == [
            "legacy-second", "legacy-first",
        ]
        assert legacy["aiTaskPlan"] is None
        assert legacy["aiTaskPlanWarning"] == "AI任务草稿格式无效，请重新核对原建议。"
        assert missing["requirementTitle"] == missing["skill"] == ""
        assert missing["evidence"] is missing["finalScore"] is None
        assert missing["evidenceList"] == missing["aiCitationIds"] == []
        assert missing["aiStatus"] == "not_used"
        for item in [legacy, missing]:
            assert item["evidenceId"] is item["confirmationStatus"] is None
            assert item["confirmedAt"] is item["reviewerNote"] is None


async def test_evidence_review_is_owner_scoped_and_persisted(matching_db):
    app, _factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
        AsyncClient(transport=transport, base_url="http://test") as stranger,
    ):
        await register(owner, "hr@example.com")
        job = await create_job(owner)
        await register(student, "student@example.com", "student")
        await register(stranger, "stranger@example.com", "student")
        resume, _project, version = await upload_materials(student)
        report = await match_report(student, job, resume, version)
        item = report["items"][0]
        assert item["confirmationStatus"] == "pending"
        url = f"/api/v1/match-reports/{report['id']}/items/{item['requirementId']}/review"
        assert (await stranger.patch(url, json={"status": "accepted"})).status_code == 404
        assert (await owner.patch(url, json={"status": "accepted"})).status_code == 404
        reviewed = await student.patch(
            url,
            json={"status": "accepted", "note": "已核对路由实现与引用行"},
        )
        assert reviewed.status_code == 200, reviewed.text
        review_item = reviewed.json()["data"]
        assert review_item["confirmationStatus"] == "accepted"
        refreshed = (await student.get(f"/api/v1/match-reports/{report['id']}")).json()["data"]
        read_item = refreshed["items"][0]
        assert read_item["reviewerNote"] == "已核对路由实现与引用行"
        # SQLite reloads the timestamp without a timezone.
        assert review_item["confirmedAt"].removesuffix("Z") == (
            read_item["confirmedAt"].removesuffix("Z")
        )
        assert {k: v for k, v in review_item.items() if k != "confirmedAt"} == {
            k: v for k, v in read_item.items() if k != "confirmedAt"
        }


async def test_job_recommendations_rank_owned_material_evidence(matching_db):
    app, _factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "recommend-owner@example.com")
        await create_open_job(owner, category="operations", skills=("活动策划",))
        await create_open_job(owner, category="software", skills=("Python",))
        await register(student, "recommend-student@example.com", "student")
        resume, _project, version = await upload_materials(student)
        payload = {
            "resumeVersionId": resume["versionId"],
            "projectVersionIds": [version["versionId"]],
            "limit": 5,
        }

        forbidden = await owner.post("/api/v1/job-recommendations", json=payload)
        assert forbidden.status_code == 403

        response = await student.post("/api/v1/job-recommendations", json=payload)
        assert response.status_code == 200, response.text
        result = response.json()["data"]
        assert result["primaryDirection"] == "software"
        assert len(result["materials"]) == 2
        assert len(result["recommendations"]) == 2
        first = result["recommendations"][0]
        assert first["category"] == "software"
        assert first["requirements"][0]["text"] == "具备Python相关实践材料"
        assert first["supportedCount"] == 1
        assert first["matchedSkills"] == ["Python"]
        assert first["evidence"][0]["filePath"].endswith("src/report.py")
        assert first["evidence"][0]["projectVersionId"] == version["versionId"]
        assert first["evidence"][0]["projectFileId"]
        assert first["evidence"][0]["contentHash"]
        assert first["evidence"][0]["lineStart"] >= 1
        assert first["evidence"][0]["lineEnd"] >= first["evidence"][0]["lineStart"]
        assert "不代表能力认证或录用概率" in result["summary"]


@pytest.mark.parametrize("problem", ["missing", "hash_mismatch", "unparsed", "all_missing"])
async def test_job_recommendations_keep_usable_material_when_a_project_fails(matching_db, problem):
    app, factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
        AsyncClient(transport=transport, base_url="http://test") as stranger,
    ):
        await register(owner, "recommend-owner@example.com")
        await create_open_job(owner, skills=("Python",))
        await register(student, "recommend-student@example.com", "student")
        await register(stranger, "stranger@example.com", "student")
        resume, _, good = await upload_materials(student)
        _, _, bad = await upload_materials(student)
        stranger_resume, _, _ = await upload_materials(stranger)
        bad_id = UUID(bad["versionId"])
        async with factory() as session:
            if problem == "unparsed":
                version = await session.get(ProjectVersion, bad_id)
                version.analysis_status = "failed"
                await session.commit()
            else:
                storage = LocalStorage(settings.storage_base_dir)
                bad_ids = [bad_id]
                if problem == "all_missing":
                    bad_ids.append(UUID(good["versionId"]))
                files = await session.scalars(
                    select(ProjectFile).where(ProjectFile.project_version_id.in_(bad_ids))
                )
                for file in files:
                    path = storage.resolve(file.storage_key)
                    if problem == "hash_mismatch":
                        path.write_bytes(b"different from the uploaded version")
                    else:
                        path.unlink()

        response = await student.post("/api/v1/job-recommendations", json={
            "resumeVersionId": resume["versionId"],
            "projectVersionIds": [bad["versionId"], good["versionId"]],
        })
        assert response.status_code == 200, response.text
        result = response.json()["data"]
        assert result["skippedProjectCount"] == (2 if problem == "all_missing" else 1)
        assert [material["id"] for material in result["materials"]] == (
            [resume["versionId"]] if problem == "all_missing"
            else [resume["versionId"], good["versionId"]]
        )
        [job] = result["recommendations"]
        if problem == "all_missing":
            assert job["evidence"] == []
            assert job["supportedCount"] == 0
            assert job["priority"] == "explore"
        else:
            assert job["supportedCount"] == 1
            assert {item["projectVersionId"] for item in job["evidence"]} == {good["versionId"]}

        hidden = await stranger.post("/api/v1/job-recommendations", json={
            "resumeVersionId": stranger_resume["versionId"],
            "projectVersionIds": [bad["versionId"]],
        })
        assert hidden.status_code == 404
        assert hidden.json()["code"] == 4043


async def test_career_plan_cites_shortlist_and_tracks_new_material(matching_db, monkeypatch):
    from app.services import career_planning

    async def handler(request):
        body = json.loads(request.content)
        supplied = json.loads(body["messages"][1]["content"])
        jobs = supplied["jobs"]
        assert all(job["requirements"] for job in jobs)
        answer = {
            "comparison": "软件岗位侧重编程，运营岗位侧重活动策划。",
            "focusJobId": jobs[0]["jobId"],
            "advice": [{
                "jobId": job["jobId"],
                "reason": (
                    "项目使用了 Python，与软件岗位相关。"
                    if job["evidence"] else "运营方向需要理解活动受众。"
                ),
                "keyGap": "异常处理" if job["evidence"] else "活动策划",
                "nextTask": (
                    "先学习 Python 异常处理，区分不同输入错误。"
                    if job["evidence"] else "先学习如何拆解活动目标和受众。"
                ),
                "citationIds": [item["citationId"] for item in job["evidence"][:1]],
            } for job in jobs],
        }
        return httpx.Response(200, json={
            "choices": [{"message": {"content": json.dumps(answer, ensure_ascii=False)}}],
            "usage": {"prompt_tokens": 90, "completion_tokens": 50},
        })

    monkeypatch.setattr(career_planning, "get_ai_provider", lambda: DeepSeekProvider(
        api_key="synthetic-key", base_url="https://api.deepseek.com",
        model="deepseek-flash", timeout_seconds=5,
        transport=httpx.MockTransport(handler),
    ))
    app, _factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "career-owner@example.com")
        await create_open_job(owner, category="operations", skills=("活动策划",))
        await create_open_job(owner, category="software", skills=("Python",))
        await register(student, "career-student@example.com", "student")
        resume, project, version = await upload_materials(student)
        payload = {
            "resumeVersionId": resume["versionId"],
            "projectVersionIds": [version["versionId"]],
            "externalAiConsent": True,
        }
        assert (await student.post("/api/v1/career-plans", json={
            **payload, "externalAiConsent": False,
        })).status_code == 422
        first_response = await student.post("/api/v1/career-plans", json=payload)
        assert first_response.status_code == 200, first_response.text
        first = first_response.json()["data"]
        assert first["aiStatus"] == "validated"
        assert first["aiPlan"] is not None
        assert first["aiPlan"]["advice"][0]["citationIds"]
        assert len(first["aiPlan"]["advice"]) == 2
        assert all(not a.get("taskPlan") and a["nextTask"] for a in first["aiPlan"]["advice"])
        assert (await student.get("/api/v1/career-plans/latest")).json()["data"] == first

        newer = await student.post(
            f"/api/v1/projects/{project['id']}/versions",
            data={"requestId": str(uuid4())},
            files={"file": ("source.zip", source_archive(), "application/zip")},
        )
        assert newer.status_code == 202, newer.text
        new_version = newer.json()["data"]
        task = await student.get(f"/api/v1/analysis-tasks/{new_version['taskId']}")
        assert task.json()["data"]["status"] == "completed"
        second_response = await student.post("/api/v1/career-plans", json={
            **payload, "projectVersionIds": [new_version["versionId"]],
        })
        assert second_response.status_code == 200, second_response.text
        second = second_response.json()["data"]
        assert second["previousPlanId"] == first["planId"]
        assert second["aiStatus"] == "validated"
        assert second["changes"][0]["evidenceIds"] == []
        assert "材料版本已变化" in second["changes"][0]["detail"]

        changed = await student.post(
            f"/api/v1/projects/{project['id']}/versions",
            data={"requestId": str(uuid4())},
            files={"file": (
                "source.zip",
                source_archive(body="    return sum(values)\n"),
                "application/zip",
            )},
        )
        assert changed.status_code == 202, changed.text
        changed_version = changed.json()["data"]
        changed_task = await student.get(
            f"/api/v1/analysis-tasks/{changed_version['taskId']}"
        )
        assert changed_task.json()["data"]["status"] == "completed"
        third_response = await student.post("/api/v1/career-plans", json={
            **payload, "projectVersionIds": [changed_version["versionId"]],
        })
        assert third_response.status_code == 200, third_response.text
        third = third_response.json()["data"]
        assert third["previousPlanId"] == second["planId"]
        assert third["changes"][0]["evidenceIds"]
        assert "新增" in third["changes"][0]["detail"]

        def unavailable_provider():
            raise ValueError("synthetic provider outage")

        monkeypatch.setattr(career_planning, "get_ai_provider", unavailable_provider)
        fallback = await student.post("/api/v1/career-plans", json=payload)
        assert fallback.status_code == 200, fallback.text
        assert fallback.json()["data"]["aiFallbackUsed"] is True
        assert fallback.json()["data"]["aiPlan"] is None
        assert fallback.json()["data"]["recommendations"]


@pytest.mark.parametrize("reason,label", [
    ("input_token_limit", "输入用量不足"),
    ("output_token_limit", "输出用量不足"),
])
async def test_local_report_budget_reason_survives_report_and_task_read(
    matching_db, monkeypatch, reason, label,
):
    app, factory = matching_db

    async def budget_workflow(result, progress=None, **kwargs):
        return EvidenceWorkflowOutcome(
            contexts=build_evidence_contexts(result),
            analysis=None,
            provider="deepseek",
            model="deepseek-flash",
            fallback_used=True,
            fallback_reason=reason,
            failure_stage="request",
            request_count=1,
            planning_skipped_reason="report_budget_reserved",
            input_budget_stop={
                "estimatedInputBound": 20000, "remainingInputBudget": 10000,
                "estimateMethod": "json-character-upper-bound",
            } if reason == "input_token_limit" else None,
        )

    monkeypatch.setattr(analysis_service, "run_evidence_workflow", budget_workflow)
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as employer,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(employer, "budget-owner@example.com")
        job = await create_job(employer)
        await register(student, "budget-student@example.com", "student")
        resume, _project, version = await upload_materials(student)
        report = await match_report(student, job, resume, version, externalAiConsent=True)
        assert report["analysisMode"] == "rules"
        assert report["aiFallbackUsed"] is True
        assert report["aiToolCalls"] == []
        task = (await student.get(
            f"/api/v1/analysis-tasks/{report['taskId']}"
        )).json()["data"]
        step = next(entry for entry in task["steps"] if entry["name"] == "模型证据分析")
        assert label in step["detail"]
        assert "外部模型不可用" not in step["detail"]
        assert step["payload"]["fallbackReason"] == reason
        assert step["payload"]["failureStage"] == "request"
        expected_budget_stop = {
            "estimatedInputBound": 20000, "remainingInputBudget": 10000,
            "estimateMethod": "json-character-upper-bound",
        } if reason == "input_token_limit" else None
        assert step["payload"]["inputBudgetStop"] == expected_budget_stop
        assert step["payload"]["planningSkippedReason"] == "report_budget_reserved"
        async with factory() as session:
            saved = await session.get(MatchReport, UUID(report["id"]))
            assert saved.analysis_metadata["fallbackReason"] == reason
            assert saved.analysis_metadata["inputBudgetStop"] == expected_budget_stop
            assert saved.analysis_metadata["planningSkippedReason"] == "report_budget_reserved"
            assert saved.analysis_metadata["providerFinishReason"] is None
        refreshed = (await student.get(
            f"/api/v1/match-reports/{report['id']}"
        )).json()["data"]
        assert refreshed["id"] == report["id"]
        assert refreshed["aiFallbackUsed"] is True


async def test_no_model_context_preserves_uploaded_evidence_and_accurate_step(
    matching_db, monkeypatch,
):
    app, _factory = matching_db

    async def empty_context_workflow(result, progress=None, **kwargs):
        contexts = [context.model_copy(update={"evidence": []})
                    for context in build_evidence_contexts(result)]
        return EvidenceWorkflowOutcome(
            contexts=contexts, analysis=None, provider="rules", model=None,
            fallback_used=False, fallback_reason=None, skipped_reason="no_evidence",
        )

    monkeypatch.setattr(analysis_service, "run_evidence_workflow", empty_context_workflow)
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "context-owner@example.com")
        job = await create_job(owner)
        await register(student, "context-student@example.com", "student")
        resume, _project, version = await upload_materials(student)
        report = await match_report(student, job, resume, version, externalAiConsent=True)
        assert report["analysisMode"] == "rules"
        assert any(item["evidenceList"] for item in report["items"])
        task = (await student.get(
            f"/api/v1/analysis-tasks/{report['taskId']}"
        )).json()["data"]
        step = next(entry for entry in task["steps"] if entry["name"] == "模型证据分析")
        assert "没有可用的模型证据上下文" in step["detail"]
        assert "不代表材料中完全没有相关实现" in step["detail"]
        assert "当前材料没有可引用证据" not in step["detail"]
        assert step["payload"]["skippedReason"] == "no_evidence"

