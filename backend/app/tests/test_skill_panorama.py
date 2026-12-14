"""Student-only skill records on synthetic SQLite, with no model or HTTP server."""

from collections import Counter
from datetime import timedelta
from uuid import UUID, uuid4

from httpx import ASGITransport, AsyncClient
from sqlalchemy import event, select

from app.models.analysis import AnalysisTask, MatchItem, MatchReport
from app.models.enums import TaskStatus
from app.models.recruitment import Job, JobRequirement
from app.tests import test_submission_review_revision
from app.tests.test_job_discovery_curation import seed_job
from app.tests.test_jobs_api import register
from app.tools import fixture_provenance

consent_case = test_submission_review_revision.consent_case
HISTORY = "/api/v1/match-reports"
PANORAMA = f"{HISTORY}/skill-panorama/summary"
ITEM_KEYS = {"requirementId", "requirementTitle", "skill", "verdict", "confirmationStatus"}


async def test_panorama_matches_history_and_detail_with_constant_query_count(consent_case):
    (_, student, _, _, rid, _, _, factory), req, _ = consent_case
    async with factory() as session:
        original = await session.get(MatchReport, rid)
        job = await session.get(Job, original.job_id)
        same_title = Job(
            enterprise_id=job.enterprise_id, created_by=job.created_by, title=job.title,
            company_name=job.company_name, status="published",
        )
        session.add(same_title)
        await session.flush()
        other_req = JobRequirement(job_id=same_title.id, raw_text="当前要求", skill_name="SQL")
        second = JobRequirement(job_id=same_title.id, raw_text="另一项要求", skill_name="Redis")
        session.add_all([other_req, second])
        await session.flush()
        for index in range(1, 14):
            task = AnalysisTask(
                created_by=UUID(original.candidate_ref), task_type="job_match",
                status=TaskStatus.COMPLETED,
            )
            session.add(task)
            await session.flush()
            report = MatchReport(
                analysis_task_id=task.id, job_id=same_title.id if index == 1 else job.id,
                candidate_ref=original.candidate_ref, job_snapshot=original.job_snapshot,
                summary="历史报告", created_at=original.created_at - timedelta(hours=index),
                analysis_metadata={"evidenceContextVersion": "source-context-v8"},
                materials_snapshot=[{
                    "kind": "project", "title": "同名项目", "id": str(uuid4()),
                    "versionNumber": index, "contentHash": "a" * 64, "materialRole": "portfolio",
                }],
            )
            session.add(report)
            await session.flush()
            if index != 13:  # A stored report may have no remaining requirements.
                session.add(MatchItem(
                    report_id=report.id, requirement_id=other_req.id if index == 1 else req,
                    rule_base_score=0, weight=1, explanation="private text", formula_version="old",
                    verdict=("supported", "partial", "gap", "unsupported")[index % 4],
                    evidence_snapshot={
                        "skill": " Redis " if index % 2 else "redis",
                        "requirementTitle": "旧版要求", "claimText": "private text",
                    } if index != 12 else None,
                ))
            if index == 1:  # Another requirement with the same skill in the same report.
                session.add(MatchItem(
                    report_id=report.id, requirement_id=second.id, rule_base_score=1,
                    weight=1, explanation="", formula_version="old", verdict="supported",
                    evidence_snapshot={"skill": "Redis", "requirementTitle": "另一项旧版要求"},
                ))
        await session.commit()

    statements = []

    def capture(_conn, _cursor, statement, _params, _context, _many):
        if not statement.lstrip().lower().startswith("select users."):
            statements.append(statement.lower())

    engine = factory.kw["bind"].sync_engine
    event.listen(engine, "before_cursor_execute", capture)
    try:
        for params in ({"pageSize": 1}, {}):
            statements.clear()
            response = await student.get(PANORAMA, params=params)
            assert response.status_code == 200, response.text
            page_one = response.json()["data"]
            assert len(page_one["items"]) == params.get("pageSize", 12)
            assert len(statements) == 3  # count, bounded page, all its requirement records
            assert sum("match_items" in sql for sql in statements) == 1
            assert "match_items.explanation" not in statements[-1]
            assert "private text" not in response.text
    finally:
        event.remove(engine, "before_cursor_execute", capture)

    page_two = (await student.get(PANORAMA, params={"page": 99})).json()["data"]
    records = {}
    for number, page in enumerate((page_one, page_two), 1):
        old = (await student.get(HISTORY, params={
            "scope": "product", "page": number, "pageSize": 12,
        })).json()["data"]
        assert page["page"] == old["page"] == number
        assert page["total"] == old["total"] == 14
        for report, summary in zip(page["items"], old["items"], strict=True):
            detail = (await student.get(f"{HISTORY}/{summary['id']}")).json()["data"]
            for key, value in report.items():
                if key not in {"items", "reviewRevision"}:
                    assert value == summary[key]
            assert report["reviewRevision"] == detail["reviewRevision"]
            assert report["items"] == [
                {key: item[key] for key in ITEM_KEYS} for item in detail["items"]
            ]
            for item in report["items"]:
                records[report["id"], item["requirementId"]] = item
    assert len(records) == 14
    assert len({row["jobId"] for row in page_one["items"]}) == 2
    assert page_one["items"][0]["jobReportCount"] == 13
    assert page_two["items"][0]["isLatestForJob"] is False
    redis = [row["verdict"] for row in records.values() if row["skill"].lower() == "redis"]
    # Historical partial and unsupported records both remain in the denominator.
    assert Counter(redis) == {"supported": 3, "partial": 3, "gap": 3, "unsupported": 3}


async def test_review_and_source_omission(consent_case):
    (_, student, _, _, rid, _, _, factory), req, _ = consent_case
    async with factory() as session:
        item = await session.scalar(select(MatchItem).where(MatchItem.report_id == rid))
        item.evidence_snapshot = {**item.evidence_snapshot, "evidenceList": [{
            "skill": "Excel", "evidenceType": "code", "filePath": "private.py",
            "lineStart": 1, "lineEnd": 2, "snippet": "PRIVATE_SAMPLE",
            "strength": "high", "explanation": "private", "contentHash": "b" * 64,
        }]}
        await session.commit()
    before = (await student.get(PANORAMA)).json()["data"]["items"][0]
    assert before["reviewRevision"] == 1 and before["items"][0]["confirmationStatus"] == "pending"
    review = await student.patch(
        f"{HISTORY}/{rid}/items/{req}/review", json={"status": "rejected", "note": "PRIVATE_NOTE"},
    )
    assert review.status_code == 200, review.text
    detail = await student.get(f"{HISTORY}/{rid}")
    assert "PRIVATE_SAMPLE" in detail.text and "PRIVATE_NOTE" in detail.text
    response = await student.get(PANORAMA)
    assert "PRIVATE_" not in response.text and "private.py" not in response.text
    after = response.json()["data"]["items"][0]
    assert after["reviewRevision"] == 2 and after["items"][0]["confirmationStatus"] == "rejected"
    assert after["items"][0].keys() == ITEM_KEYS


async def test_scope_and_permissions(consent_case, jobs_db, monkeypatch):
    (hr, student, _, _, rid, _, _, factory), _, _ = consent_case
    app, _ = jobs_db
    assert (await hr.get(PANORAMA)).status_code == 403
    assert (await student.get(PANORAMA, params={"pageSize": 13})).status_code == 422
    assert (await student.get(PANORAMA, params={"page": 0})).status_code == 422
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as other:
        assert (await other.get(PANORAMA)).status_code == 401
        foreign = (await register(other, "other-skills@example.com", "student"))["id"]
        async with factory() as session:
            original = await session.get(MatchReport, rid)
            owner = original.candidate_ref
            job = await session.get(Job, original.job_id)
            fixture = await seed_job(factory, job.enterprise_id, job.created_by, title=job.title)
            retired = await seed_job(factory, job.enterprise_id, job.created_by, title=job.title)
            monkeypatch.setattr(fixture_provenance, "FIXTURE_JOB_OWNERS", {fixture: job.created_by})
            monkeypatch.setattr(fixture_provenance, "RETIRED_DEMO_JOB", retired)
            monkeypatch.setattr(fixture_provenance, "RETIRED_DEMO_CREATOR", job.created_by)
            for creator, candidate, job_id, kind in (
                (foreign, owner, job.id, "job_match"),
                (owner, foreign, job.id, "job_match"),
                (owner, owner, fixture, "job_match"),
                (owner, owner, retired, "job_match"),
                (owner, owner, job.id, "application_verification"),
            ):
                task = AnalysisTask(created_by=UUID(creator), task_type=kind)
                session.add(task)
                await session.flush()
                session.add(MatchReport(
                    analysis_task_id=task.id, job_id=job_id, candidate_ref=candidate,
                    summary="excluded",
                ))
            await session.commit()
        params = {"scope": "all", "candidateId": owner}
        assert (await other.get(PANORAMA, params=params)).json()["data"]["total"] == 0
        result = (await student.get(PANORAMA, params=params)).json()["data"]
        assert result["total"] == 1 and result["items"][0]["id"] == str(rid)
        assert result["items"][0]["jobReportCount"] == 1
