"""Frozen on-demand report explanation tests; no external network is used."""

from __future__ import annotations

from copy import deepcopy
from uuid import UUID, uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from pydantic import SecretStr
from sqlalchemy import func, select

from app.core.config import settings
from app.models.analysis import AiUsageLog, AnalysisTask, MatchReport
from app.models.enums import TaskStatus
from app.models.portfolio import ResumeVersion
from app.models.recruitment import JobRequirement
from app.services.analysis import execute_match_task
from app.services.task_runner import FastAPIBackgroundTaskRunner
from app.tests.test_jobs_api import register
from app.tests.test_real_matching import (
    create_job,
    match_report,
    upload_materials,
)
from app.tests.test_real_matching import (
    matching_db as matching_db,
)

URL = "/api/v1/match-reports/{}/explanation"


@pytest.fixture
async def case(matching_db):  # noqa: F811
    app, factory = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as hr,
        AsyncClient(transport=transport, base_url="http://test") as student,
        AsyncClient(transport=transport, base_url="http://test") as other,
    ):
        await register(hr, f"explain-hr-{uuid4().hex[:8]}@example.com")
        await register(student, f"explain-owner-{uuid4().hex[:8]}@example.com", "student")
        await register(other, f"explain-other-{uuid4().hex[:8]}@example.com", "student")
        job = await create_job(hr)
        resume, project, version = await upload_materials(student)
        report = await match_report(
            student, job, resume, version, externalAiConsent=False
        )
        yield {
            "app": app,
            "factory": factory,
            "hr": hr,
            "student": student,
            "other": other,
            "job": job,
            "resume": resume,
            "project": project,
            "version": version,
            "report": report,
        }


def capture_submissions(monkeypatch):
    submitted = []

    def capture(_runner, _background, callback, *args):
        submitted.append((callback, args))

    monkeypatch.setattr(FastAPIBackgroundTaskRunner, "submit", capture)
    # No task is run while the external provider is configured.
    monkeypatch.setattr(settings, "ai_provider", "deepseek")
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "deepseek_api_key", SecretStr("fixture-only"))
    return submitted


async def original_rows(factory, report_id):
    async with factory() as session:
        report = await session.get(MatchReport, UUID(report_id))
        task = await session.get(AnalysisTask, report.analysis_task_id)
        return {
            "task_id": task.id,
            "task_status": task.status,
            "task_snapshot": deepcopy(task.input_snapshot),
            "report_version": report.version,
            "report_summary": report.summary,
        }


async def task_count(factory):
    async with factory() as session:
        return await session.scalar(
            select(func.count()).select_from(AnalysisTask)
        )


async def assert_original_unchanged(factory, report_id, before):
    after = await original_rows(factory, report_id)
    assert after == before
    async with factory() as session:
        report = await session.get(MatchReport, UUID(report_id))
        assert report.version == before["report_version"]
        assert report.summary == before["report_summary"]


async def test_valid_explanation_creates_new_frozen_task_and_keeps_original(
    case, monkeypatch
):
    factory = case["factory"]
    student = case["student"]
    report = case["report"]
    before = await original_rows(factory, report["id"])
    before_count = await task_count(factory)
    response_before = (
        await student.get(f"/api/v1/match-reports/{report['id']}")
    ).json()["data"]
    submitted = capture_submissions(monkeypatch)

    accepted = await student.post(
        URL.format(report["id"]), json={"externalAiConsent": True}
    )
    assert accepted.status_code == 202, accepted.text
    body = accepted.json()
    assert body["message"] == "accepted"
    assert set(body["data"]) == {"taskId", "status"}
    assert body["data"]["status"] == "pending"
    new_task_id = UUID(body["data"]["taskId"])
    assert new_task_id != before["task_id"]
    assert submitted == [(execute_match_task, (new_task_id,))]

    async with factory() as session:
        assert await session.scalar(
            select(func.count()).select_from(AnalysisTask)
        ) == before_count + 1
        task = await session.get(AnalysisTask, new_task_id)
        assert task.task_type == "job_match"
        assert task.status == TaskStatus.PENDING
        snapshot = task.input_snapshot
        source = before["task_snapshot"]
        assert snapshot["externalAiConsent"] is True
        assert snapshot["usePreviousReport"] is False
        assert snapshot["jobId"] == source["jobId"]
        assert snapshot["resumeVersionId"] == source["resumeVersionId"]
        assert snapshot["projectVersionIds"] == source["projectVersionIds"]
        for key in ("job", "materials", "visualClaims"):
            assert snapshot[key] == source[key]
    response_after = (
        await student.get(f"/api/v1/match-reports/{report['id']}")
    ).json()["data"]
    assert response_after == response_before
    await assert_original_unchanged(factory, report["id"], before)

    repeated = await student.post(
        URL.format(report["id"]), json={"externalAiConsent": True}
    )
    assert repeated.status_code == 202, repeated.text
    assert repeated.json()["data"]["taskId"] == str(new_task_id)
    assert submitted == [
        (execute_match_task, (new_task_id,)),
        (execute_match_task, (new_task_id,)),
    ]
    async with factory() as session:
        assert await session.scalar(
            select(func.count()).select_from(AnalysisTask)
        ) == before_count + 1
    await assert_original_unchanged(factory, report["id"], before)


async def test_use_previous_report_flag_is_applied_to_same_frozen_content(
    case, monkeypatch
):
    factory = case["factory"]
    student = case["student"]
    report = case["report"]
    before = await original_rows(factory, report["id"])
    submitted = capture_submissions(monkeypatch)

    accepted = await student.post(
        URL.format(report["id"]),
        json={"externalAiConsent": True, "usePreviousReport": True},
    )
    assert accepted.status_code == 202, accepted.text
    new_task_id = UUID(accepted.json()["data"]["taskId"])
    assert submitted == [(execute_match_task, (new_task_id,))]
    async with factory() as session:
        task = await session.get(AnalysisTask, new_task_id)
        snapshot = task.input_snapshot
        source = before["task_snapshot"]
        assert snapshot["externalAiConsent"] is True
        assert snapshot["usePreviousReport"] is True
        assert snapshot["previousReportId"] is None
        for key in ("job", "materials", "visualClaims"):
            assert snapshot[key] == source[key]
    await assert_original_unchanged(factory, report["id"], before)


async def test_only_owner_student_can_request_explanation(case, monkeypatch):
    factory = case["factory"]
    hr = case["hr"]
    student = case["student"]
    other = case["other"]
    report = case["report"]
    url = URL.format(report["id"])
    submitted = capture_submissions(monkeypatch)
    before_count = await task_count(factory)

    assert (await hr.post(url, json={"externalAiConsent": True})).status_code == 403
    assert (await other.post(url, json={"externalAiConsent": True})).status_code == 404
    async with AsyncClient(
        transport=ASGITransport(app=case["app"]), base_url="http://test"
    ) as anon:
        assert (await anon.post(url, json={"externalAiConsent": True})).status_code == 401
    async with factory() as session:
        row = await session.get(MatchReport, UUID(report["id"]))
        row.candidate_ref = str(uuid4())
        await session.commit()
    assert (await student.post(url, json={"externalAiConsent": True})).status_code == 404
    assert submitted == []
    assert await task_count(factory) == before_count


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"externalAiConsent": False},
        {"externalAiConsent": None},
        {"externalAiConsent": 1},
        {"externalAiConsent": "true"},
        {"externalAiConsent": True, "usePreviousReport": 0},
        {"externalAiConsent": True, "usePreviousReport": 1},
        {"externalAiConsent": True, "usePreviousReport": "false"},
        {"externalAiConsent": True, "jobId": str(uuid4())},
        {"externalAiConsent": True, "resumeVersionId": str(uuid4())},
        {"externalAiConsent": True, "projectVersionIds": []},
        {"externalAiConsent": True, "candidateId": str(uuid4())},
        {"externalAiConsent": True, "reportId": str(uuid4())},
    ],
)
async def test_missing_opt_in_or_extra_ids_rejected_without_task(
    case, monkeypatch, payload
):
    factory = case["factory"]
    student = case["student"]
    report = case["report"]
    submitted = capture_submissions(monkeypatch)
    before = await original_rows(factory, report["id"])
    before_count = await task_count(factory)

    response = await student.post(URL.format(report["id"]), json=payload)
    assert response.status_code == 422, response.text
    assert submitted == []
    assert await task_count(factory) == before_count
    await assert_original_unchanged(factory, report["id"], before)


@pytest.mark.parametrize("drift", ["requirement", "material"])
async def test_snapshot_drift_rejects_409_rolls_back_and_keeps_original(
    case, monkeypatch, drift
):
    factory = case["factory"]
    student = case["student"]
    report = case["report"]
    job = case["job"]
    resume = case["resume"]
    submitted = capture_submissions(monkeypatch)
    before = await original_rows(factory, report["id"])
    before_count = await task_count(factory)

    async with factory() as session:
        if drift == "requirement":
            requirement = await session.scalar(
                select(JobRequirement).where(
                    JobRequirement.job_id == UUID(job["id"])
                )
            )
            requirement.raw_text = requirement.raw_text + "（已变更）"
            requirement.weight = 5 if requirement.weight != 5 else 4
        else:
            version = await session.get(ResumeVersion, UUID(resume["versionId"]))
            version.content_hash = "f" * 64
        await session.commit()

    response = await student.post(
        URL.format(report["id"]), json={"externalAiConsent": True}
    )
    assert response.status_code == 409, response.text
    assert submitted == []
    assert await task_count(factory) == before_count
    async with factory() as session:
        assert await session.scalar(select(func.count()).select_from(AiUsageLog)) == 0
    await assert_original_unchanged(factory, report["id"], before)


@pytest.mark.parametrize("unavailable", [
    "disabled", "mock", "missing_key", "blank_key", "other_provider",
])
async def test_unavailable_explanation_does_not_duplicate_rules_report(
    case, monkeypatch, unavailable
):
    student, factory = case["student"], case["factory"]
    report_id = case["report"]["id"]
    before = await original_rows(factory, report_id)
    count = await task_count(factory)
    submitted = capture_submissions(monkeypatch)
    if unavailable == "disabled":
        monkeypatch.setattr(settings, "ai_external_enabled", False)
    elif unavailable == "blank_key":
        monkeypatch.setattr(settings, "deepseek_api_key", SecretStr("  "))
    elif unavailable == "missing_key":
        monkeypatch.setattr(settings, "deepseek_api_key", None)
    else:
        monkeypatch.setattr(settings, "ai_provider", "mock" if unavailable == "mock" else "zhipu")
    response = await student.post(
        URL.format(report_id), json={"externalAiConsent": True}
    )
    assert response.status_code == 503
    assert "没有发送材料" in response.json()["message"]
    assert not submitted and await task_count(factory) == count
    await assert_original_unchanged(factory, report_id, before)


async def test_disabling_external_ai_after_enqueue_keeps_original_without_duplicate_report(
    case, monkeypatch
):
    factory = case["factory"]
    student = case["student"]
    report = case["report"]
    before = await original_rows(factory, report["id"])
    before_count = await task_count(factory)
    response_before = (
        await student.get(f"/api/v1/match-reports/{report['id']}")
    ).json()["data"]
    submitted = capture_submissions(monkeypatch)

    accepted = await student.post(
        URL.format(report["id"]), json={"externalAiConsent": True}
    )
    assert accepted.status_code == 202, accepted.text
    task_id = UUID(accepted.json()["data"]["taskId"])
    assert submitted == [(execute_match_task, (task_id,))]

    monkeypatch.setattr(settings, "ai_external_enabled", False)
    monkeypatch.setattr(settings, "deepseek_api_key", None)
    await execute_match_task(task_id)
    assert await task_count(factory) == before_count + 1
    async with factory() as session:
        task = await session.get(AnalysisTask, task_id)
        assert task.status == TaskStatus.FAILED
        assert "原报告" in task.error_message
        new_report = await session.scalar(
            select(MatchReport).where(MatchReport.analysis_task_id == task_id)
        )
        assert new_report is None
        assert await session.scalar(select(func.count()).select_from(AiUsageLog)) == 0
    assert (
        await student.get(f"/api/v1/match-reports/{report['id']}")
    ).json()["data"] == response_before
    await assert_original_unchanged(factory, report["id"], before)


async def test_explanation_pins_history_before_source_and_isolates_pending_by_source(
    case, monkeypatch,
):
    student = case["student"]
    prior = case["report"]
    source = await match_report(
        student, case["job"], case["resume"], case["version"], externalAiConsent=False
    )
    newer = await match_report(
        student, case["job"], case["resume"], case["version"], externalAiConsent=False
    )
    capture_submissions(monkeypatch)

    async def explain(row):
        result = await student.post(
            URL.format(row["id"]), json={"externalAiConsent": True, "usePreviousReport": True}
        )
        assert result.status_code == 202, result.text
        return UUID(result.json()["data"]["taskId"])

    middle_task = await explain(source)
    last_task = await explain(newer)
    assert middle_task != last_task
    assert await explain(source) == middle_task
    async with case["factory"]() as session:
        for task_id, original, previous in (
            (middle_task, source, prior), (last_task, newer, source),
        ):
            task = await session.get(AnalysisTask, task_id)
            assert task.input_snapshot["previousReportId"] == previous["id"]
            assert task.input_snapshot["explanationSourceReportId"] == original["id"]


@pytest.mark.parametrize("reason", ["no_evidence", "input_token_limit", "provider_error"])
async def test_failed_explanation_preserves_source_and_actual_cost(case, monkeypatch, reason):
    from app.agents.contracts import ModelUsage
    from app.agents.evidence_workflow import EvidenceWorkflowOutcome

    student, factory, report = case["student"], case["factory"], case["report"]
    capture_submissions(monkeypatch)
    accepted = await student.post(URL.format(report["id"]), json={"externalAiConsent": True})
    task_id = UUID(accepted.json()["data"]["taskId"])
    billed = reason == "provider_error"

    async def unavailable(*args, **kwargs):
        return EvidenceWorkflowOutcome(
            contexts=[], analysis=None, provider="deepseek", model="deepseek-flash",
            fallback_used=reason != "no_evidence",
            fallback_reason=None if reason == "no_evidence" else reason,
            skipped_reason=reason if reason == "no_evidence" else None,
            attempted_usage=ModelUsage(input_tokens=123, output_tokens=17) if billed else None,
        )

    monkeypatch.setattr("app.services.analysis.run_evidence_workflow", unavailable)
    await execute_match_task(task_id)
    async with factory() as session:
        task = await session.get(AnalysisTask, task_id)
        assert task.status == TaskStatus.FAILED
        assert "原报告" in task.error_message
        assert await session.scalar(select(func.count()).select_from(MatchReport)) == 1
        usage = (await session.scalars(select(AiUsageLog))).all()
        assert [(r.input_tokens, r.output_tokens) for r in usage] == ([(123, 17)] if billed else [])
    task_view = (await student.get(f"/api/v1/analysis-tasks/{task_id}")).json()["data"]
    assert task_view["explanationSourceReportId"] == report["id"]
    assert not task_view["reportId"]
    retry = await student.post(f"/api/v1/analysis-tasks/{task_id}/retry")
    assert retry.status_code == 409
    assert "原报告" in retry.json()["message"]


async def test_successful_explanation_preserves_original_and_reuses_saved_result(case, monkeypatch):
    from app.agents.evidence_workflow import EvidenceWorkflowOutcome, build_evidence_contexts
    from app.tests.test_p0_report_partial import _analysis, _valid_item

    student, factory, report = case["student"], case["factory"], case["report"]
    original = await original_rows(factory, report["id"])
    submitted = capture_submissions(monkeypatch)
    calls = []

    async def local_fixture(result, **kwargs):
        assert "history_loader" not in kwargs
        contexts = build_evidence_contexts(result)
        calls.append(len(contexts))
        answer = _analysis(_valid_item(context) for context in contexts if context.evidence)
        return EvidenceWorkflowOutcome(contexts, answer, "deepseek", answer.model, False, None)

    monkeypatch.setattr("app.services.analysis.run_evidence_workflow", local_fixture)
    url = URL.format(report["id"])
    body = {"externalAiConsent": True}
    accepted = await student.post(url, json=body)
    assert accepted.status_code == 202
    task_id = UUID(accepted.json()["data"]["taskId"])
    await execute_match_task(task_id)
    result = (await student.get(f"/api/v1/analysis-tasks/{task_id}")).json()["data"]
    assert result["status"] == "completed", result["errorMessage"]
    assert result["explanationSourceReportId"] == report["id"]
    assert result["reportId"] and result["reportId"] != report["id"]
    saved = (await student.get(f"/api/v1/match-reports/{result['reportId']}")).json()["data"]
    assert saved["materials"] == report["materials"]
    assert saved["overallScore"] == report["overallScore"]
    for key in ("verdict", "ruleBaseScore", "finalScore"):
        assert {x["requirementId"]: x[key] for x in saved["items"]} == {
            x["requirementId"]: x[key] for x in report["items"]
        }

    repeat = await student.post(url, json=body)
    assert repeat.status_code == 202
    assert repeat.json()["data"]["taskId"] == str(task_id)
    assert repeat.json()["data"]["status"] == "completed"
    assert len(calls) == 1 and submitted == [(execute_match_task, (task_id,))]
    async with factory() as session:
        assert await session.scalar(select(func.count()).select_from(MatchReport)) == 2
        assert await session.scalar(select(func.count()).select_from(AiUsageLog)) == 1
    await assert_original_unchanged(factory, report["id"], original)
