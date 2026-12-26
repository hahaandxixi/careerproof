"""Synthetic persistence and consent tests; never call a paid model."""

import asyncio
import hashlib
import threading
from copy import deepcopy
from datetime import UTC, datetime
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.core.config import settings
from app.models.analysis import AnalysisTask, MatchItem, MatchReport
from app.models.audit import AuditLog
from app.models.enums import MembershipRole, TaskStatus
from app.models.identity import EnterpriseMembership, StudentProfile, User
from app.models.portfolio import Resume, ResumeVersion
from app.models.recruitment import Application, ApplicationEvent, Job
from app.services.application_reply import reply_context_for_requirement, validate_reply_references
from app.tests import test_jobs_api as shared_jobs
from app.tests.submission_helpers import application_payload
from app.tests.test_jobs_api import job_payload, organization, register
from app.tests.test_real_matching import (
    create_job,
    match_report,
    matching_db,  # noqa: F401
    source_archive,
    upload_materials,
)

jobs_db = shared_jobs.jobs_db


async def setup(jobs_db, tmp_path, monkeypatch, *, claimed=True, with_hr=True):
    """By default, start reading tests with a real claim after each submission.

    Tests of the unclaimed queue pass claimed=False and exercise both states.
    Use with_hr=False when a test provides its own HR or verifies a staffing gap.
    """
    app, factory = jobs_db
    monkeypatch.setattr(settings, "storage_base_dir", tmp_path)
    enterprise = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    student = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    outsider = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    await register(enterprise, "hr@example.com")
    user = await register(student, "student@example.com", "student")
    await register(outsider, "other@example.com")
    org = await organization(enterprise)
    job = (await enterprise.post("/api/v1/jobs", json=job_payload(org))).json()["data"]
    reviewer_id = await shared_jobs.add_role(enterprise, org, "reviewer")
    if with_hr:
        await shared_jobs.seed_hr(app, org)
    raw = "合成学生简历：Python".encode()
    (tmp_path / "resume.txt").write_bytes(raw)
    async with factory() as session:
        # The original publisher has moved to the reviewer role.
        publisher = await session.scalar(select(EnterpriseMembership).where(
            EnterpriseMembership.enterprise_id == UUID(org["id"]),
            EnterpriseMembership.role == MembershipRole.HR,
            EnterpriseMembership.user_id == UUID(reviewer_id),
        ))
        await session.delete(publisher)
        (await session.get(Job, UUID(job["id"]))).reviewer_id = UUID(reviewer_id)
        profile = await session.scalar(
            select(StudentProfile).where(StudentProfile.user_id == UUID(user["id"]))
        )
        resume = Resume(student_id=profile.id, title="CP01｜Python 后端｜测试简历")
        task = AnalysisTask(
            created_by=UUID(user["id"]), task_type="job_match", status=TaskStatus.COMPLETED
        )
        session.add_all([resume, task])
        await session.flush()
        version = ResumeVersion(
            resume_id=resume.id,
            version_number=1,
            storage_key="resume.txt",
            mime_type="text/plain",
            content_hash=hashlib.sha256(raw).hexdigest(),
            size_bytes=len(raw),
            parse_status="completed",
            original_filename="合成简历.txt",
        )
        session.add(version)
        await session.flush()
        report = MatchReport(
            analysis_task_id=task.id,
            job_id=UUID(job["id"]),
            candidate_ref=user["id"],
            summary="合成证据报告",
            overall_score=50,
            job_snapshot={"title": job["title"], "category": "software"},
            materials_snapshot=[
                {
                    "kind": "resume",
                    "id": str(version.id),
                    "title": resume.title,
                    "versionNumber": 1,
                    "contentHash": version.content_hash,
                }
            ],
        )
        session.add(report)
        await session.flush()
        session.add(
            MatchItem(
                report_id=report.id,
                requirement_id=UUID(job["requirements"][0]["id"]),
                rule_base_score=0.5,
                weight=1,
                final_score=50,
                verdict="claimed_only",
                explanation="仅见简历声明",
                formula_version="synthetic",
                evidence_snapshot={
                    "skill": "Excel",
                    "requirementTitle": "能够使用Excel分析数据",
                    "claimed": True,
                },
            )
        )
        await session.commit()
        if claimed:
            claim_submissions(student, enterprise, job["id"])
        return enterprise, student, outsider, job, report.id, resume.id, raw, factory


def claim_submissions(student, reviewer, job_id):
    async def claim(response):
        if (response.status_code != 201 or response.request.method != "POST"
                or response.request.url.path != "/api/v1/applications"):
            return
        await response.aread()
        item = response.json()["data"]
        if item["jobId"] != job_id:
            return
        queue = await reviewer.get("/api/v1/workspace/reviews")
        assert queue.status_code == 200, queue.text
        ticket = next(row for row in queue.json()["data"] if row["applicationId"] == item["id"])
        if ticket["state"] == "available":
            claimed = await reviewer.post(
                f"/api/v1/workspace/reviews/{item['id']}/claim",
                json={"version": ticket["version"]},
            )
            assert claimed.status_code == 200, claimed.text

    student.event_hooks["response"].append(claim)


async def close(*clients):
    for client in clients:
        await client.aclose()


def test_legacy_unique_title_reply_reference_remains_readable():
    requirement_id = str(uuid4())
    snapshot = {"items": [{
        "requirementId": requirement_id,
        "requirementTitle": "唯一要求",
        "evidenceList": [{"citationId": "R1-E1"}],
    }]}
    reference = [{"requirementId": requirement_id, "citationIds": ["R1-E1"]}]
    assert validate_reply_references(
        snapshot, "【唯一要求】\n报告引用编号：R1-E1", reference
    ) == reference


def test_bracketed_requirement_title_keeps_reply_reference_and_block_boundary():
    first_id, second_id = uuid4(), uuid4()
    snapshot = {"items": [
        {"requirementId": str(first_id), "requirementTitle": "【核心】Java后端",
         "evidenceList": [{"citationId": "R1-E1"}]},
        {"requirementId": str(second_id), "requirementTitle": "测试",
         "evidenceList": [{"citationId": "R2-E1"}]},
    ]}
    text = (
        "【第1项：【核心】Java后端】\n请解释本人贡献。\n报告引用编号：R1-E1\n\n"
        "【第2项：测试】\n请补充运行记录。\n报告引用编号：R2-E1"
    )
    references = [
        {"requirementId": str(first_id), "citationIds": ["R1-E1"]},
        {"requirementId": str(second_id), "citationIds": ["R2-E1"]},
    ]
    assert validate_reply_references(snapshot, text, references) == references
    item = SimpleNamespace(
        id=uuid4(), report_id=uuid4(), report_snapshot=snapshot,
        reply_text=text, reply_references=references, reply_kind="continue",
    )
    context = reply_context_for_requirement(item, first_id)
    assert context is not None
    assert "本人贡献" in context["text"]
    assert "运行记录" not in context["text"]


async def test_explicit_consent_owner_scope_idempotency_and_snapshot(
    jobs_db, tmp_path, monkeypatch
):
    hr, student, other, job, rid, resume_id, raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        assert (
            await student.post(
                "/api/v1/applications",
                json=await application_payload(student, rid, share_consent=False),
            )
        ).status_code == 422
        assert (
            await other.post(
                "/api/v1/applications", json=await application_payload(student, rid)
            )
        ).status_code == 403
        created = await student.post(
            "/api/v1/applications", json=await application_payload(student, rid)
        )
        assert created.status_code == 201, created.text
        aid = created.json()["data"]["id"]
        async with factory() as session:
            candidate_id = str(await session.scalar(
                select(User.id).where(User.email == "student@example.com")
            ))
        assert created.json()["data"]["candidateId"] == candidate_id
        detail = (await hr.get(f"/api/v1/applications/{aid}")).json()["data"]
        assert detail["candidateId"] == candidate_id
        assert "report" not in detail
        assert [event["type"] for event in detail["events"]] == ["submitted"]
        assert (await other.get(f"/api/v1/applications/{aid}")).status_code == 403
        frozen_basis = created.json()["data"]["comparisonBasis"]
        assert len(frozen_basis) == 64
        assert (
            await student.post(
                "/api/v1/applications", json=await application_payload(student, rid)
            )
        ).json()["data"]["id"] == aid
        assert (await other.get(f"/api/v1/jobs/{job['id']}/applications")).status_code == 403
        assert (await other.post(f"/api/v1/applications/{aid}/view")).status_code == 403
        assert (await hr.get(f"/api/v1/match-reports/{rid}")).status_code == 404
        listed = (await hr.get(f"/api/v1/jobs/{job['id']}/applications")).json()["data"]["items"]
        assert listed[0]["candidateId"] == candidate_id
        assert (
            len(listed) == 1
            and "report" not in listed[0]
            and listed[0]["dimensions"][0]["verdict"] == "claimed_only"
        )
        async with factory() as session:
            report = await session.get(MatchReport, rid)
            report.summary = "后续修改不覆盖投递快照"
            await session.commit()
        opened = (await hr.post(f"/api/v1/applications/{aid}/view")).json()["data"]
        assert opened["report"]["summary"] == "合成证据报告"
        assert opened["comparisonBasis"] == frozen_basis
        for field in ("dimensions", "fixedRequirementBasisComplete", "comparisonBasis"):
            assert all(
                row[field] == opened[field] for row in (created.json()["data"], detail, listed[0])
            )
        await hr.post(f"/api/v1/applications/{aid}/view")
        assert [e["type"] for e in opened["events"]] == ["submitted", "viewed"]
        async with factory() as session:
            events = list(
                await session.scalars(
                    select(ApplicationEvent).where(ApplicationEvent.application_id == UUID(aid))
                )
            )
            assert len(events) == 2
    finally:
        await close(hr, student, other)


async def test_download_reply_and_withdraw_revoke_every_enterprise_path(
    jobs_db, tmp_path, monkeypatch
):
    hr, student, other, job, rid, resume_id, raw, _ = await setup(jobs_db, tmp_path, monkeypatch)
    try:
        aid = (
            await student.post(
                "/api/v1/applications", json=await application_payload(student, rid)
            )
        ).json()["data"]["id"]
        assert (await hr.post(f"/api/v1/applications/{aid}/resume-download")).status_code == 409
        payload = {"kind": "interview", "text": "合成面试邀请"}
        async with AsyncClient(
            transport=ASGITransport(app=jobs_db[0]), base_url="http://test"
        ) as anonymous:
            unauthenticated = await anonymous.post(
                f"/api/v1/applications/{aid}/reply", json=payload
            )
            assert (unauthenticated.status_code, unauthenticated.json()["code"]) == (401, 4015)
        denied = await other.post(f"/api/v1/applications/{aid}/reply", json=payload)
        assert (denied.status_code, denied.json()["code"]) == (403, 4033)
        unopened = await hr.post(f"/api/v1/applications/{aid}/reply", json=payload)
        assert (unopened.status_code, unopened.json()["code"]) == (409, 4098)
        await hr.post(f"/api/v1/applications/{aid}/view")
        file = await hr.post(f"/api/v1/applications/{aid}/resume-download")
        assert (
            file.status_code == 200
            and file.content == raw
            and "filename*=UTF-8" in file.headers["content-disposition"]
        )
        invalid = await hr.post(
            f"/api/v1/applications/{aid}/reply", json={"kind": "hired", "text": "非法状态"}
        )
        assert (invalid.status_code, invalid.json()["code"]) == (422, 4220)
        replied = await hr.post(
            f"/api/v1/applications/{aid}/reply",
            json={"kind": "continue", "text": "请补充运行记录，合成测试用。"},
        )
        assert replied.status_code == 200, replied.text
        mine = (await student.get("/api/v1/applications/mine")).json()["data"]["items"][0]
        assert mine["status"] == "replied" and mine["replyText"] == "请补充运行记录，合成测试用。"
        assert [e["type"] for e in mine["events"]] == [
            "submitted",
            "viewed",
            "downloaded",
            "replied",
        ]
        assert (await hr.post(f"/api/v1/applications/{aid}/withdraw")).status_code == 403
        assert (await student.post(f"/api/v1/applications/{aid}/withdraw")).status_code == 200
        for endpoint in ("view", "resume-download"):
            assert (await hr.post(f"/api/v1/applications/{aid}/{endpoint}")).status_code == 404
        assert (await hr.get(f"/api/v1/jobs/{job['id']}/applications")).json()["data"][
            "items"
        ] == []
        assert (
            await hr.post(
                f"/api/v1/applications/{aid}/reply", json={"kind": "continue", "text": "不可发送"}
            )
        ).status_code == 404
        resubmitted = await student.post(
            "/api/v1/applications", json=await application_payload(student, rid)
        )
        assert resubmitted.status_code == 201, resubmitted.text
        assert resubmitted.json()["data"]["id"] != aid
        assert (await hr.post(f"/api/v1/applications/{aid}/view")).status_code == 404
    finally:
        await close(hr, student, other)


async def test_reply_links_only_to_its_frozen_requirement_and_citations(
    jobs_db, tmp_path, monkeypatch
):
    hr, student, other, job, rid, _resume_id, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        created = await student.post(
            "/api/v1/applications", json=await application_payload(student, rid)
        )
        aid = created.json()["data"]["id"]
        async with factory() as session:
            application = await session.get(Application, UUID(aid))
            snapshot = deepcopy(application.report_snapshot)
            first = snapshot["items"][0]
            first["evidenceList"] = [{"citationId": "R1-E1"}]
            second = deepcopy(first)
            second["requirementId"] = str(uuid4())
            second["evidenceList"] = [{"citationId": "R2-E1"}]
            snapshot["items"].append(second)
            application.report_snapshot = snapshot
            await session.commit()
        await hr.post(f"/api/v1/applications/{aid}/view")
        requirement_id = snapshot["items"][0]["requirementId"]
        title = first.get("requirementTitle") or first.get("skill") or "岗位要求"
        text_body = f"【第1项：{title}】\n请解释你负责的部分。\n报告引用编号：R1-E1"
        path = f"/api/v1/applications/{aid}/reply"
        for reference, text_value in (
            ({"requirementId": str(uuid4()), "citationIds": []}, text_body),
            ({"requirementId": requirement_id, "citationIds": ["R2-E1"]}, text_body),
            ({"requirementId": requirement_id, "citationIds": ["R1-E1"]}, "没有要求标题"),
            (
                {"requirementId": requirement_id, "citationIds": ["R1-E1"]},
                f"【{title}】\n报告引用编号：R1-E1",
            ),
            (
                {"requirementId": requirement_id, "citationIds": ["R1-E1"]},
                f"【第2项：{title}】\n报告引用编号：R1-E1",
            ),
            (
                {"requirementId": second["requirementId"], "citationIds": ["R2-E1"]},
                f"【第1项：{title}】\nR2-E1\n【第2项：{title}】\n没有引用",
            ),
            (
                {"requirementId": requirement_id, "citationIds": ["R1-E1"]},
                f"【第1项：{title}】\n请核对报告引用编号：R1-E10",
            ),
        ):
            rejected = await hr.post(path, json={
                "kind": "continue", "text": text_value, "references": [reference]
            })
            assert rejected.status_code == 422
            assert rejected.json()["code"] == 4224
        sent = await hr.post(path, json={
            "kind": "continue", "text": text_body,
            "references": [{"requirementId": requirement_id, "citationIds": ["R1-E1"]}],
        })
        assert sent.status_code == 200, sent.text
        expected = [{"requirementId": requirement_id, "citationIds": ["R1-E1"]}]
        assert sent.json()["data"]["replyReferences"] == expected
        mine = (await student.get("/api/v1/applications/mine")).json()["data"]["items"][0]
        assert mine["reportId"] == str(rid) and mine["replyReferences"] == expected
        detail = (await student.get(f"/api/v1/applications/{aid}")).json()["data"]
        assert detail["replyReferences"] == expected
        async with factory() as session:
            application = await session.get(Application, UUID(aid))
            assert application.report_snapshot == snapshot
            assert application.reply_references == expected
            application.reply_references = [
                {"requirementId": str(uuid4()), "citationIds": ["R1-E1"]}
            ]
            await session.commit()
        reread = (await student.get(f"/api/v1/applications/{aid}")).json()["data"]
        assert reread["replyReferences"] == []
        assert reread["replyText"] == sent.json()["data"]["replyText"]
        async with factory() as session:
            application = await session.get(Application, UUID(aid))
            application.reply_references = expected
            application.reply_text = f"【第1项：{title}】\n请核对报告引用编号：R1-E10"
            await session.commit()
        stale = (await student.get(f"/api/v1/applications/{aid}")).json()["data"]
        assert stale["replyReferences"] == []
        async with factory() as session:
            application = await session.get(Application, UUID(aid))
            application.reply_text = text_body
            await session.commit()
        await student.post(f"/api/v1/applications/{aid}/withdraw")
        withdrawn = (await student.get("/api/v1/applications/mine")).json()["data"]["items"][0]
        assert withdrawn["replyReferences"] == expected
        assert (await hr.get(f"/api/v1/applications/{aid}")).status_code == 404
    finally:
        await close(hr, student, other)


async def test_reply_context_distinguishes_two_deliveries_of_the_same_report(
    jobs_db, tmp_path, monkeypatch,
):
    hr, student, other, _, report_id, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        report = (await student.get(f"/api/v1/match-reports/{report_id}")).json()["data"]
        requirement = report["items"][0]
        requirement_id, title = requirement["requirementId"], requirement["requirementTitle"]
        context_path = f"/api/v1/match-reports/{report_id}/enterprise-replies/{requirement_id}"
        references = [{"requirementId": requirement_id, "citationIds": []}]

        async def submit():
            response = await student.post(
                "/api/v1/applications", json=await application_payload(student, report_id)
            )
            assert response.status_code == 201, response.text
            return response.json()["data"]["id"]

        async def reply(application_id, excerpt):
            path = f"/api/v1/applications/{application_id}"
            assert (await hr.post(path + "/view")).status_code == 200
            response = await hr.post(path + "/reply", json={
                "kind": "continue",
                "text": f"【第1项：{title}】\n{excerpt}",
                "references": references,
            })
            assert response.status_code == 200, response.text

        async def context(application_id=None):
            params = {} if application_id is None else {"applicationId": application_id}
            response = await student.get(context_path, params=params)
            assert response.status_code == 200, response.text
            return response.json()["data"]

        old = await submit()
        await reply(old, "第一次投递的问题")
        first = await context()
        assert first["applicationId"] == old
        assert first["text"] == "第一次投递的问题"
        old_path = f"/api/v1/applications/{old}"
        assert (await student.post(old_path + "/withdraw")).status_code == 200
        assert (await hr.get(old_path)).status_code == 404
        assert (await hr.post(old_path + "/view")).status_code == 404
        assert await context(old) == first
        assert await context() == first
        task = await student.post(f"/api/v1/match-reports/{report_id}/growth-tasks", json={
            "requirementId": requirement_id,
            "gapKind": "review",
            "deliverable": "原始补证记录",
            "steps": ["核对本人承担的部分"],
            "acceptanceChecks": ["可定位证据"],
        })
        assert task.status_code == 201, task.text
        task = task.json()["data"]
        assert task["enterpriseReply"] == first
        task_path = f"/api/v1/growth-tasks/{task['id']}"

        new = await submit()
        assert new != old
        assert await context(new) is None
        await reply(new, "第二次投递的问题")
        second = await context(new)
        assert second["applicationId"] == new
        assert second["text"] == "第二次投递的问题"
        assert await context(old) == first
        assert await context() is None
        assert (await student.get(task_path)).json()["data"]["enterpriseReply"] is None
        assert await context(str(uuid4())) is None
        assert (await other.get(context_path, params={"applicationId": new})).status_code == 403

        # Title-only references saved by older versions still appear in the
        # original reply. Their text is not a numbered block for the growth view.
        legacy_text = f"【{title}】\n现存旧版回复"
        async with factory() as session:
            saved = await session.get(Application, UUID(old))
            saved.reply_text = legacy_text
            await session.commit()
        old_detail = (await student.get(old_path)).json()["data"]
        assert old_detail["replyText"] == legacy_text
        assert old_detail["replyReferences"] == references
        assert await context(old) is None
        assert await context(new) == second
        assert await context() == second
        assert (await student.get(task_path)).json()["data"]["enterpriseReply"] == second
    finally:
        await close(hr, student, other)


async def test_updated_resume_and_same_named_sources_keep_reply_with_original_application(
    matching_db,  # noqa: F811
    monkeypatch,
):
    app, factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as hr,
        AsyncClient(transport=transport, base_url="http://test") as first,
        AsyncClient(transport=transport, base_url="http://test") as second,
    ):
        await register(hr, "frozen-source-hr@example.com")
        job = await create_job(hr)
        await shared_jobs.seed_hr(app, {"id": job["enterpriseId"]})
        reviewer = await shared_jobs.add_role(hr, {"id": job["enterpriseId"]}, "reviewer")
        async with factory() as session:
            (await session.get(Job, UUID(job["id"]))).reviewer_id = UUID(reviewer)
            await session.commit()
        await register(first, "frozen-source-a@example.com", "student")
        await register(second, "frozen-source-b@example.com", "student")
        for candidate in (first, second):
            claim_submissions(candidate, hr, job["id"])
        old_resume, _, first_version = await upload_materials(first)
        old_report = await match_report(first, job, old_resume, first_version)
        different_code = source_archive(
            body="    return sum(value for value in values if value < 0)\n"
        )
        with monkeypatch.context() as patch:
            patch.setattr("app.tests.test_real_matching.source_archive", lambda: different_code)
            second_resume, _, second_version = await upload_materials(second)
        second_report = await match_report(second, job, second_resume, second_version)
        paths = []
        for candidate, report in ((first, old_report), (second, second_report)):
            submitted = await candidate.post(
                "/api/v1/applications", json=await application_payload(candidate, report["id"])
            )
            assert submitted.status_code == 201, submitted.text
            paths.append(f"/api/v1/applications/{submitted.json()['data']['id']}")
        first_path, second_path = paths

        new_resume = await first.post(
            "/api/v1/resumes",
            data={"title": "本人简历"},
            files={
                "file": ("resume.txt", "更新后的项目说明，包含 Python。".encode(), "text/plain"),
            },
        )
        assert new_resume.status_code == 202, new_resume.text
        new_resume = new_resume.json()["data"]
        new_report = await match_report(first, job, new_resume, first_version)
        assert new_report["id"] != old_report["id"]
        assert new_resume["versionId"] != old_resume["versionId"]

        before_open = (await hr.get(first_path)).json()["data"]
        assert "report" not in before_open
        assert before_open["status"] == "submitted"
        first_opened = (await hr.post(first_path + "/view")).json()["data"]
        second_opened = (await hr.post(second_path + "/view")).json()["data"]
        snapshot = first_opened["report"]
        async with factory() as session:
            saved_snapshot = deepcopy(
                (await session.get(Application, UUID(first_opened["id"]))).report_snapshot
            )
        assert snapshot["id"] == old_report["id"]
        assert snapshot["materials"] == old_report["materials"]
        assert snapshot["items"] == old_report["items"]
        assert any(material["id"] == old_resume["versionId"] for material in snapshot["materials"])
        assert any(
            material["id"] == new_resume["versionId"] for material in new_report["materials"]
        )
        assert first_opened["comparisonBasis"] == second_opened["comparisonBasis"]
        item = snapshot["items"][0]
        source = item["evidenceList"][0]
        other_source = second_opened["report"]["items"][0]["evidenceList"][0]
        assert source["filePath"].split("/", 1)[1] == other_source["filePath"].split("/", 1)[1]
        assert source["citationId"] == other_source["citationId"]
        assert source["projectVersionId"] == first_version["versionId"]
        assert other_source["projectVersionId"] == second_version["versionId"]
        assert source["snippet"] != other_source["snippet"]

        excerpt = f"请核对原文，报告引用编号：{source['citationId']}"
        reference = {"requirementId": item["requirementId"], "citationIds": [source["citationId"]]}
        replied = await hr.post(first_path + "/reply", json={
            "kind": "continue",
            "text": f"【第1项：{item['requirementTitle']}】\n{excerpt}",
            "references": [reference],
        })
        assert replied.status_code == 200, replied.text
        application_id = first_opened["id"]
        assert replied.json()["data"]["id"] == application_id
        assert replied.json()["data"]["reportId"] == old_report["id"]
        own_detail = (await first.get(first_path)).json()["data"]
        assert own_detail["replyReferences"] == [reference]
        assert (await second.get(first_path)).status_code == 404
        assert (await second.get(second_path)).json()["data"]["replyReferences"] == []
        requirement_id = item["requirementId"]
        context_path = (
            f"/api/v1/match-reports/{old_report['id']}/enterprise-replies/{requirement_id}"
        )
        context = (await first.get(context_path)).json()["data"]
        assert context["applicationId"] == application_id and context["text"] == excerpt
        assert context["citationIds"] == [source["citationId"]]
        params = {"applicationId": application_id}
        assert (await first.get(context_path, params=params)).json()["data"] == context
        assert (await second.get(context_path, params=params)).status_code == 404
        unrelated = {"applicationId": second_opened["id"]}
        assert (await first.get(context_path, params=unrelated)).json()["data"] is None
        for candidate, report in ((first, new_report), (second, second_report)):
            route = f"/api/v1/match-reports/{report['id']}/enterprise-replies/{requirement_id}"
            response = await candidate.get(route)
            assert response.status_code == 200, response.text
            assert response.json()["data"] is None
            response = await candidate.get(route, params=params)
            assert response.status_code == 200, response.text
            assert response.json()["data"] is None

        assert (await first.post(first_path + "/withdraw")).status_code == 200
        assert (await hr.get(first_path)).status_code == 404
        assert (await hr.post(first_path + "/view")).status_code == 404
        assert (await first.get(context_path)).json()["data"] == context
        async with factory() as session:
            saved = await session.get(Application, UUID(application_id))
            assert saved.report_snapshot == saved_snapshot


async def test_missing_or_tampered_download_does_not_record_success(jobs_db, tmp_path, monkeypatch):
    hr, student, other, job, rid, resume_id, raw, _ = await setup(jobs_db, tmp_path, monkeypatch)
    try:
        aid = (
            await student.post(
                "/api/v1/applications", json=await application_payload(student, rid)
            )
        ).json()["data"]["id"]
        await hr.post(f"/api/v1/applications/{aid}/view")
        (tmp_path / "resume.txt").write_bytes(b"tampered")
        assert (await hr.post(f"/api/v1/applications/{aid}/resume-download")).status_code == 409
        (tmp_path / "resume.txt").unlink()
        assert (await hr.post(f"/api/v1/applications/{aid}/resume-download")).status_code == 404
        mine = (await student.get("/api/v1/applications/mine")).json()["data"]["items"][0]
        assert mine["status"] == "viewed" and "downloaded" not in [
            e["type"] for e in mine["events"]
        ]
    finally:
        await close(hr, student, other)


async def test_postgres_withdraw_wins_while_slow_resume_read_is_blocked(
    matching_db,  # noqa: F811
    tmp_path,
    monkeypatch,
):
    """While the resume read blocks, the delivery row lock must already be released.

    On PostgreSQL a withdraw that has to wait for the download's row lock cannot commit
    while the read is in progress; on the old lock-spanning implementation this withdraw
    times out, and after the read the download would still return the file.
    """
    hr, student, other, job, rid, resume_id, raw, factory = await setup(
        matching_db, tmp_path, monkeypatch
    )
    try:
        if factory.kw["bind"].dialect.name != "postgresql":
            pytest.skip("Requires an explicitly configured isolated PostgreSQL schema")
        aid = (
            await student.post(
                "/api/v1/applications", json=await application_payload(student, rid)
            )
        ).json()["data"]["id"]
        await hr.post(f"/api/v1/applications/{aid}/view")
        entered = threading.Event()
        release = threading.Event()

        def slow_read(path):
            entered.set()
            assert release.wait(timeout=15), "slow read was never released"
            return path.read_bytes()

        monkeypatch.setattr("app.services.applications._read_resume_bytes", slow_read)
        download = asyncio.create_task(hr.post(f"/api/v1/applications/{aid}/resume-download"))
        try:
            async def wait_for_file_read():
                while not entered.is_set():
                    assert not download.done(), "download never entered the file read"
                    await asyncio.sleep(0.01)

            await asyncio.wait_for(wait_for_file_read(), timeout=5)
            withdraw = asyncio.create_task(student.post(f"/api/v1/applications/{aid}/withdraw"))
            withdrawn = await asyncio.wait_for(withdraw, timeout=5)
            assert withdrawn.status_code == 200, withdrawn.text
            release.set()
            # The student withdrew while the file was still being read: the enterprise gets
            # no file, and no downloaded event or status may survive the denied delivery.
            response = await asyncio.wait_for(download, timeout=5)
        finally:
            release.set()
            if not download.done():
                download.cancel()
            await asyncio.gather(download, return_exceptions=True)
        assert response.status_code == 404, response.text
        assert raw not in response.content
        async with factory() as session:
            application = await session.get(Application, UUID(aid))
            assert application.status == "withdrawn"
            assert "downloaded" not in list(
                await session.scalars(
                    select(ApplicationEvent.event_type).where(
                        ApplicationEvent.application_id == UUID(aid)
                    )
                )
            )
        assert (await hr.post(f"/api/v1/applications/{aid}/resume-download")).status_code == 404
    finally:
        await close(hr, student, other)


async def test_archiving_is_recoverable_owner_scoped_and_preserves_report(
    jobs_db, tmp_path, monkeypatch
):
    hr, student, other, job, rid, resume_id, raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        path = f"/api/v1/materials/resume/{resume_id}/archive"
        assert (await hr.patch(path, json={"archived": True})).status_code == 403
        assert (await student.patch(path, json={"archived": True})).status_code == 200
        assert (await student.get("/api/v1/resumes")).json()["data"] == []
        archived = (await student.get("/api/v1/resumes?includeArchived=true")).json()["data"]
        assert len(archived) == 1 and archived[0]["isArchived"] is True
        assert (await student.get(f"/api/v1/match-reports/{rid}")).status_code == 200
        assert (tmp_path / "resume.txt").read_bytes() == raw
        assert (await student.patch(path, json={"archived": False})).status_code == 200
        assert len((await student.get("/api/v1/resumes")).json()["data"]) == 1
        async with factory() as session:
            actions = list(
                await session.scalars(
                    select(AuditLog.action).where(AuditLog.resource_id == str(resume_id))
                )
            )
            assert actions == ["material.archive", "material.restore"]
    finally:
        await close(hr, student, other)


async def test_closed_job_and_other_student_report_cannot_be_submitted(
    jobs_db, tmp_path, monkeypatch
):
    hr, student, other, job, rid, resume_id, raw, _ = await setup(jobs_db, tmp_path, monkeypatch)
    second = AsyncClient(transport=ASGITransport(app=jobs_db[0]), base_url="http://test")
    try:
        await register(second, "second@example.com", "student")
        assert (
            await second.post(
                "/api/v1/applications", json=await application_payload(student, rid)
            )
        ).status_code == 404
        await shared_jobs.add_role(hr, {"id": job["enterpriseId"]}, "hr")
        closed = await hr.patch(f"/api/v1/jobs/{job['id']}", json={"status": "closed"})
        assert closed.status_code == 200, closed.text
        assert (
            await student.post(
                "/api/v1/applications", json=await application_payload(student, rid)
            )
        ).status_code == 409
    finally:
        await close(hr, student, other, second)


async def test_closed_job_can_only_replay_same_active_consent(jobs_db, tmp_path, monkeypatch):
    hr, student, other, job, rid, *_ = await setup(jobs_db, tmp_path, monkeypatch, claimed=False)
    try:
        payload = await application_payload(student, rid)
        original = await student.post("/api/v1/applications", json=payload)
        assert original.status_code in (200, 201)
        aid = original.json()["data"]["id"]
        await shared_jobs.add_role(hr, {"id": job["enterpriseId"]}, "hr")
        closed = await hr.patch(f"/api/v1/jobs/{job['id']}", json={"status": "closed"})
        assert closed.status_code == 200
        retried = await student.post("/api/v1/applications", json=payload)
        assert retried.status_code == original.status_code
        assert retried.json()["data"]["id"] == aid
        assert retried.json()["data"]["events"] == original.json()["data"]["events"]
        assert (await student.post(f"/api/v1/applications/{aid}/withdraw")).status_code == 200
        assert (await student.post("/api/v1/applications", json=payload)).status_code == 409
    finally:
        await close(hr, student, other)


async def test_daily_limit_and_membership_revocation_fail_closed(jobs_db, tmp_path, monkeypatch):
    hr, student, other, job, rid, resume_id, raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    try:
        async with factory() as session:
            report = await session.get(MatchReport, rid)
            current_job = await session.get(Job, UUID(job["id"]))
            student_profile_id = await session.scalar(
                select(StudentProfile.id).where(
                    StudentProfile.user_id == UUID(report.candidate_ref)
                )
            )
            for index in range(20):
                prior_job = Job(
                    enterprise_id=current_job.enterprise_id,
                    created_by=current_job.created_by, reviewer_id=current_job.reviewer_id,
                    department_id=current_job.department_id,
                    title=f"合成限额岗位 {index}",
                    company_name=current_job.company_name,
                    status="published",
                )
                session.add(prior_job)
                await session.flush()
                session.add(
                    Application(
                        job_id=prior_job.id,
                        assigned_reviewer_id=current_job.reviewer_id,
                        student_id=student_profile_id,
                        report_id=rid,
                        report_snapshot={"summary": "合成限额记录"},
                        consent_at=datetime.now(UTC),
                        consent_version="application-report-v1",
                    )
                )
            await session.commit()
        payload = await application_payload(student, rid)
        limited = await student.post("/api/v1/applications", json=payload)
        assert limited.status_code == 429
        assert len((await student.get("/api/v1/applications/mine")).json()["data"]["items"]) == 20
        # An existing consent remains readable only while the caller is a current member.
        prior = (await student.get("/api/v1/applications/mine")).json()["data"]["items"][0]
        aid = prior["id"]
        assert (await hr.post(f"/api/v1/applications/{aid}/view")).status_code == 200
        async with factory() as session:
            membership = await session.scalar(
                select(EnterpriseMembership).where(
                    EnterpriseMembership.enterprise_id == current_job.enterprise_id,
                    EnterpriseMembership.role == MembershipRole.REVIEWER
                )
            )
            membership.is_active = False
            await session.commit()
        # Stale selections are rejected even before looking up the resource.
        assert (await hr.post(f"/api/v1/applications/{aid}/view")).status_code == 401
        del hr.headers["X-Enterprise-Id"]
        del hr.headers["X-Enterprise-Role"]
        assert (await hr.get(f"/api/v1/jobs/{prior['jobId']}/applications")).status_code == 401
        assert (await hr.post(f"/api/v1/applications/{aid}/view")).status_code == 401
        assert (await hr.post(f"/api/v1/applications/{aid}/resume-download")).status_code == 401
        assert (
            await hr.post(
                f"/api/v1/applications/{aid}/reply",
                json={"kind": "continue", "text": "权限已撤销，不可发送"},
            )
        ).status_code == 401
    finally:
        await close(hr, student, other)
