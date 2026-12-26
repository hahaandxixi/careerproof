"""Fresh discovery and immutable history across job status changes, via ASGI only."""

import asyncio
from uuid import UUID

import pytest
from httpx import ASGITransport, AsyncClient

from app.models.recruitment import Job
from app.repositories.jobs import JobRepository
from app.services import project_exploration, recommendations
from app.tests.test_applications_api import claim_submissions
from app.tests.test_jobs_api import add_role, job_payload, organization, register, staff_open_jobs
from app.tests.test_real_matching import match_report, upload_materials

JOBS = "/api/v1/jobs"
RECOMMEND = "/api/v1/job-recommendations"
PREVIEW = "/api/v1/project-job-previews"
PYTHON = [{"rawText": "具备Python相关实践材料", "skillName": "Python"}]


def _data(response, status=200):
    assert response.status_code == status, response.text
    return response.json()["data"]


async def _create(owner, org, title, status="published"):
    payload = job_payload(org, title=title, status=status, requirements=PYTHON)
    return _data(await owner.post(JOBS, json=payload), 201)


async def _status(owner, job_id, status):
    updated = _data(await owner.patch(f"{JOBS}/{job_id}", json={"status": status}))
    assert (updated["id"], updated["status"]) == (job_id, status)
    return updated


def _application(report):
    return {
        "reportId": report["id"], "shareConsent": True, "includeHr": True,
        "expectedReviewRevision": report["reviewRevision"],
        "confirmedMaterialIds": [m["id"] for m in report["materials"]],
    }


async def _visible(client, job, materials, published):
    expected = [job["id"]] if published else []
    page = _data(await client.get(JOBS, params={"pageSize": 1, "page": 5}))
    assert (page["total"], page["page"]) == (len(expected), 1)
    assert [item["id"] for item in page["items"]] == expected
    for path, payload in (
        (RECOMMEND, materials),
        (PREVIEW, {"projectVersionIds": materials["projectVersionIds"]}),
    ):
        data = _data(await client.post(path, json=payload))
        assert [row["jobId"] for row in data["recommendations"]] == expected
        if published:
            evidence = data["recommendations"][0]["evidence"][0]
            assert evidence["projectVersionId"] == materials["projectVersionIds"][0]
            assert evidence["requirementId"] == job["requirements"][0]["id"]
        else:
            assert data["primaryDirection"] is None
        if path == PREVIEW:
            assert data["scannedCount"] == data["candidateCount"] == data["resultCount"]
            assert data["resultCount"] == len(expected)


async def test_two_students_publish_pause_keep_history_and_reopen(matching_db):
    app, _ = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as reviewer,
        AsyncClient(transport=transport, base_url="http://test") as first,
        AsyncClient(transport=transport, base_url="http://test") as second,
    ):
        await register(owner, "poster@example.com")
        await register(first, "first@example.com", "student")
        await register(second, "second@example.com", "student")
        job = await _create(owner, await organization(owner), "数据开发实习生", "draft")
        await register(reviewer, "poster-reviewer@example.com")
        await add_role(reviewer, {"id": job["enterpriseId"]}, "reviewer")
        claim_submissions(first, reviewer, job["id"])
        claim_submissions(second, reviewer, job["id"])
        path = f"{JOBS}/{job['id']}"
        resume, _, version = await upload_materials(second)
        materials = {
            "resumeVersionId": resume["versionId"], "projectVersionIds": [version["versionId"]],
        }
        await _visible(second, job, materials, False)
        assert (await first.get(path)).status_code == 404
        await _status(owner, job["id"], "published")
        await _visible(second, job, materials, True)
        assert _data(await second.get(path))["requirements"] == job["requirements"]
        first_resume, _, first_version = await upload_materials(first)
        original = await match_report(first, job, first_resume, first_version)
        pending = await match_report(second, job, resume, version)
        applications = "/api/v1/applications"
        accepted = _data(await first.post(applications, json=_application(original)), 201)
        receipt = f"{applications}/{accepted['id']}"
        opened = _data(await reviewer.post(receipt + "/view"))
        assert opened["report"]["id"] == original["id"]

        await _status(owner, job["id"], "closed")
        await _visible(second, job, materials, False)
        assert _data(await owner.get(path))["status"] == "closed"
        hidden = await second.get(path)
        assert (hidden.status_code, hidden.json()["code"]) == (404, 4040)
        blocked = await second.post("/api/v1/matches", json={**materials, "jobId": job["id"]})
        assert (blocked.status_code, blocked.json()["code"]) == (404, 4040)
        refused = await second.post(applications, json=_application(pending))
        assert (refused.status_code, refused.json()["code"]) == (409, 4098)
        assert not _data(await second.get(applications + "/mine"))["items"]
        for student, saved in ((first, original), (second, pending)):
            private = f"/api/v1/match-reports/{saved['id']}?scope=product"
            assert _data(await student.get(private)) == saved
        assert (await second.get(receipt)).status_code == 404
        assert (await second.get(f"/api/v1/match-reports/{original['id']}")).status_code == 404
        assert _data(await first.get(receipt))["jobAcceptingApplications"] is False
        assert _data(await reviewer.post(receipt + "/view")) == {
            **opened, "jobAcceptingApplications": False,
        }
        existing = _data(await reviewer.get(path + "/applications"))
        assert existing["total"] == 1 and existing["items"][0]["id"] == accepted["id"]
        assert existing["items"][0]["jobAcceptingApplications"] is False

        reopened = await _status(owner, job["id"], "published")
        assert reopened["requirements"] == job["requirements"]
        await _visible(second, job, materials, True)
        assert _data(await first.get(receipt))["jobAcceptingApplications"] is True
        assert _data(await reviewer.post(receipt + "/view")) == opened
        new = _data(await second.post(applications, json=_application(pending)), 201)
        assert new["id"] != accepted["id"] and new["reportId"] == pending["id"]
        assert new["jobAcceptingApplications"]
        assert set(new["sharedMaterialIds"]) == {row["id"] for row in pending["materials"]}
        candidates = _data(await reviewer.get(path + "/applications"))
        assert candidates["total"] == 2
        assert {row["id"] for row in candidates["items"]} == {accepted["id"], new["id"]}


@pytest.mark.parametrize("path", [RECOMMEND, PREVIEW])
@pytest.mark.parametrize("with_backup", [False, True])
async def test_pause_during_analysis_filters_before_limiting_and_counting(
    matching_db, monkeypatch, path, with_backup,
):
    app, _ = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "owner@example.com")
        await register(student, "student@example.com", "student")
        org = await organization(owner)
        resume, _, version = await upload_materials(student)
        backup = await _create(owner, org, "业务数据助理") if with_backup else None
        job = await _create(owner, org, "数据分析实习生")
        await staff_open_jobs(app, org)
        payload = {"projectVersionIds": [version["versionId"]]}
        if path == RECOMMEND:
            payload.update(resumeVersionId=resume["versionId"], limit=1)
        module = recommendations if path == RECOMMEND else project_exploration
        entered, release = asyncio.Event(), asyncio.Event()

        async def close_during_scan(function, *args):
            # Run the actual offline analyzer and commit the pause through a second
            # HTTP session before delivering its now-stale result to the caller.
            assert function is module.analyze_recommendation_materials
            result = function(*args)
            entered.set()
            await release.wait()
            return result

        monkeypatch.setattr(module, "run_isolated", close_during_scan)
        pending = asyncio.create_task(student.post(path, json=payload))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            await asyncio.wait_for(_status(owner, job["id"], "closed"), 5)
        finally:
            release.set()
        data = _data(await asyncio.wait_for(pending, 10))
        expected = [backup["id"]] if backup else []
        assert [entry["jobId"] for entry in data["recommendations"]] == expected
        assert data["primaryDirection"] == (backup["category"] if backup else None)
        assert job["title"] not in data["summary"]
        if not expected:
            assert "变动" in data["summary"]
        elif path == RECOMMEND:
            assert "检索 1 个已发布岗位" in data["summary"]
        assert data["skippedProjectCount"] == 0
        assert version["versionId"] in {material["id"] for material in data["materials"]}
        if path == PREVIEW:
            for key in ("scannedCount", "candidateCount", "resultCount"):
                assert data[key] == len(expected)
        listing = _data(await student.get(JOBS, params={"page": 2, "pageSize": 1}))
        assert (listing["total"], listing["page"]) == (len(expected), 1)
        assert [row["id"] for row in listing["items"]] == expected


async def test_recommendation_keeps_101st_match_and_distinct_requirements(matching_db):
    from datetime import UTC, datetime, timedelta

    from app.models.recruitment import JobRequirement

    app, factory = matching_db
    transport = ASGITransport(app=app)
    async with (AsyncClient(transport=transport, base_url="http://test") as owner,
                AsyncClient(transport=transport, base_url="http://test") as student):
        await register(owner, "many-jobs@example.com")
        await register(student, "many-roles@example.com", "student")
        org = await organization(owner)
        resume, _, _ = await upload_materials(student)
        old = await _create(owner, org, "数据分析师")
        await staff_open_jobs(app, org)
        async with factory() as db:
            original = await db.get(Job, UUID(old["id"]))
            for i in range(100):
                job = Job(
                    title="数据分析师" if i == 0 else f"运营助理 {i}",
                    enterprise_id=original.enterprise_id,
                    department_id=original.department_id,
                    company_name=original.company_name,
                    created_by=original.created_by,
                    status="published",
                    employment_type=original.employment_type,
                    category=original.category,
                    city=original.city,
                    created_at=datetime.now(UTC) + timedelta(minutes=i + 1),
                )
                db.add(job)
                await db.flush()
                db.add(JobRequirement(job_id=job.id, skill_name="Excel", raw_text="整理月报",
                                      weight=1, normalized_status="pending"))
                if i == 0:
                    sibling = str(job.id)
            await db.commit()
            assert UUID(old["id"]) not in {
                j.id for j in await JobRepository(db).recommendation_candidates(100)
            }
        result = _data(await student.post(RECOMMEND, json={
            "resumeVersionId": resume["versionId"], "projectVersionIds": [],
            "desiredRole": "数据分析师", "limit": 2,
        }))
        assert {row["jobId"] for row in result["recommendations"]} == {sibling, old["id"]}


async def test_recommendation_recheck_keeps_only_unchanged_visible_versions(jobs_db):
    app, factory = jobs_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as owner:
        await register(owner, "editor@example.com")
        org = await organization(owner)
        unchanged = await _create(owner, org, "业务统计")
        edited = await _create(owner, org, "指标分析")
        hidden = await _create(owner, org, "数据清洗")
        await staff_open_jobs(app, org)
        async with factory() as reader:
            repository = JobRepository(reader)
            assert await repository.current_recommendation_ids([]) == set()
            scanned = await repository.recommendation_candidates(100)
            assert len(scanned) == 3
            _data(await owner.patch(f"{JOBS}/{edited['id']}", json={"title": "数据分析"}))
            async with factory() as writer:
                job = await writer.get(Job, UUID(hidden["id"]))
                # Curation may change visibility independently of the job version.
                job.discovery_visible = False
                await writer.commit()
            current = await repository.current_recommendation_ids(scanned)
            assert current == {UUID(unchanged["id"])}
        async with factory() as fresh:
            available = await JobRepository(fresh).recommendation_candidates(100)
            assert {job.title for job in available} == {"数据分析", "业务统计"}
