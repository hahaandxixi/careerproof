from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from httpx import ASGITransport, AsyncClient

from app.models.analysis import AnalysisTask, MatchItem, MatchReport
from app.tests.test_growth_answer import setup_answer_env
from app.tests.test_jobs_api import job_payload, jobs_db, organization, register  # noqa: F401
from app.tests.test_real_matching import matching_db  # noqa: F401


async def test_workbench_coalesces_only_same_owned_inputs_and_keeps_a_second_slot(jobs_db):  # noqa: F811
    app, factory = jobs_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as hr,
        AsyncClient(transport=transport, base_url="http://test") as student,
        AsyncClient(transport=transport, base_url="http://test") as other,
    ):
        await register(hr, "employer@example.com")
        org = await organization(hr)
        owner = await register(student, "reader@example.com", "student")
        await register(other, "other@example.com", "student")
        url = "/api/v1/workbench/summary"
        assert (await hr.get(url)).status_code == 403
        version = str(uuid4())
        material = dict(
            kind="project", id=version, title="报名系统", versionNumber=1, contentHash="a"
        )
        source = dict(
            projectFileId=str(uuid4()), projectVersionId=version, filePath="workshop.py",
            lineStart=31, lineEnd=56, contentHash="b", snippet="not for overview",
            skill="FastAPI", strength="medium", evidenceType="code", explanation="实现",
        )
        now = datetime.now(UTC)
        async with factory() as session:
            ids = []
            for i in range(3):
                payload = job_payload(org, title=f"后端岗位{i}")
                job = (await hr.post("/api/v1/jobs", json=payload)).json()["data"]
                task = AnalysisTask(created_by=UUID(owner["id"]), task_type="job_match")
                session.add(task)
                await session.flush()
                report = MatchReport(
                    analysis_task_id=task.id, job_id=UUID(job["id"]),
                    candidate_ref=owner["id"], summary="示例",
                    created_at=now + timedelta(seconds=i),
                    materials_snapshot=[material], job_snapshot={"title": job["title"]},
                )
                session.add(report)
                await session.flush()
                item = MatchItem(
                    report_id=report.id, requirement_id=UUID(job["requirements"][0]["id"]),
                    rule_base_score=1, weight=3, verdict="partial", explanation="示例",
                    formula_version="old", evidence_snapshot={
                        "requirementTitle": [
                            "编写测试",
                            "用 FastAPI 实现活动预约接口",
                            "使用 FastAPI 实现活动预约接口",
                        ][i],
                        "skill": "FastAPI",
                        "evidenceList": [dict(source, citationId=f"R{i}-E1")],
                    },
                )
                session.add(item)
                ids.append((str(report.id), str(item.requirement_id)))
                await session.commit()

            async def preview():
                response = await student.get(url)
                assert response.status_code == 200, response.text
                assert "not for overview" not in response.text
                result = response.json()["data"]
                assert result["gapCount"] == 3 and len(result["preview"]) == 2
                return result["preview"]

            a, b = await preview()
            assert (a["reportId"], a["requirementId"]) == ids[2]
            assert [(r["reportId"], r["requirementId"]) for r in a["related"]] == [ids[1]]
            assert (b["reportId"], b["requirementId"]) == ids[0]
            assert (await other.get(url)).json()["data"]["preview"] == []
            original = item.evidence_snapshot
            for patch in [
                {"ai": {"suggestion": "补测试"}},
                {"requirementTitle": "用 FastAPI 实现活动取消接口"},
                {"evidenceList": [dict(source, lineEnd=57)]},
                {"evidenceList": [dict(source, projectFileId=str(uuid4()))]},
                {"evidenceList": []},
            ]:
                item.evidence_snapshot = {**original, **patch}
                await session.commit()
                assert not (await preview())[0]["related"]
            item.evidence_snapshot = original
            report.materials_snapshot = [dict(material, versionNumber=2)]
            await session.commit()
            assert not (await preview())[0]["related"]


async def test_supplement_history_filters_before_paging_and_checks_owner(matching_db):  # noqa: F811
    app, _ = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as hr,
        AsyncClient(transport=transport, base_url="http://test") as student,
        AsyncClient(transport=transport, base_url="http://test") as other,
    ):
        env = await setup_answer_env(student, hr)
        await register(other, "growth-other@example.com", "student")
        url = "/api/v1/growth-tasks"
        params = {"q": env["task"]["jobTitle"], "pageSize": 1, "page": 2}
        matches = (await student.get(url, params=params)).json()["data"]
        assert matches["total"] == 1 and matches["page"] == 1
        assert matches["items"][0]["id"] == env["task"]["id"]
        assert (await other.get(url, params=params)).json()["data"]["total"] == 0
        assert (await student.get(url, params={"q": "%"})).json()["data"]["total"] == 0
