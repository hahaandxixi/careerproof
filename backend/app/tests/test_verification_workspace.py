"""Verification tasks stay bound to the exact enterprise and role grant."""

import asyncio
from unittest.mock import Mock
from uuid import UUID

from sqlalchemy import select

from app.models.analysis import AiUsageLog, AnalysisTask
from app.models.enums import TaskStatus
from app.models.recruitment import Application
from app.services import application_verification as service
from app.tests import test_application_verification as verification
from app.tests.test_application_verification import (
    completion,
    inject_provider,
    model_answer,
)
from app.tests.test_jobs_api import add_role, admin_organization
from app.tests.test_real_matching import matching_db  # noqa: F401

case = verification.case


async def _creator_id(case, task_id):
    async with case.factory() as session:
        return await session.scalar(
            select(AnalysisTask.created_by).where(AnalysisTask.id == UUID(task_id))
        )


async def _transfer_to_hr(case, user_id):
    # A transfer removes the review grant and requires a different identity key.
    staff = await add_role(case.hr, {"id": case.job["enterpriseId"]}, "hr")
    assert UUID(staff) == user_id
    async with case.factory() as session:
        application = await session.get(Application, UUID(case.application_id))
        application.hr_enterprise_id = UUID(case.job["enterpriseId"])
        application.assigned_hr_id = user_id
        application.report_snapshot = {**application.report_snapshot, "screening": "passed"}
        await session.commit()


async def _clear_workspace(client):
    for header in ("X-Enterprise-Id", "X-Enterprise-Role"):
        if header in client.headers:
            del client.headers[header]
    response = await client.get("/api/v1/enterprises/me")
    assert response.status_code == 200, response.text


def _use_role(client, case, role):
    client.headers.update(
        {
            "X-Enterprise-Id": case.job["enterpriseId"],
            "X-Enterprise-Role": role,
        }
    )


async def test_creation_persists_grant_and_task_reads_require_same_grant(case):
    started = await case.start()
    async with case.factory() as session:
        task = await session.get(AnalysisTask, UUID(started["taskId"]))
        assert task.input_snapshot["enterpriseId"] == case.job["enterpriseId"]
        assert task.input_snapshot["accessRole"] == "reviewer"
        creator_id = task.created_by
    assert (await case.result(started))["status"] == "pending"

    await _transfer_to_hr(case, creator_id)
    _use_role(case.hr, case, "hr")

    assert (await case.hr.get(case.path)).status_code == 404
    for path in (
        f"{case.path}/{started['taskId']}",
        f"/api/v1/analysis-tasks/{started['taskId']}",
    ):
        response = await case.hr.get(path)
        assert response.status_code == 404, response.text


async def _legacy_hr_task(case, *, completed):
    started = await case.start()
    task_id = UUID(started["taskId"])
    async with case.factory() as session:
        task = await session.get(AnalysisTask, task_id)
        creator_id = task.created_by
        # Recreate a receipt issued before technical prompts became reviewer-only.
        scope = {k: v for k, v in task.input_snapshot.items() if k not in {"cacheKey", "aiStatus"}}
        scope["accessRole"] = "hr"
        saved = {**scope, "cacheKey": service._digest(scope), "aiStatus": "pending"}
        if completed:
            saved.update(aiStatus="validated", analysis=model_answer(case.snapshot))
            task.status = TaskStatus.COMPLETED
        task.input_snapshot = saved
        await session.commit()
    await _transfer_to_hr(case, creator_id)
    _use_role(case.hr, case, "hr")
    return task_id, saved


async def test_hr_cannot_read_or_recreate_historical_hr_prompts_but_keeps_materials(case):
    task_id, saved = await _legacy_hr_task(case, completed=True)
    materials = await case.hr.post(f"/api/v1/applications/{case.application_id}/view")
    assert materials.status_code == 200, materials.text
    assert materials.json()["data"]["report"] == case.snapshot
    task_path = f"/api/v1/analysis-tasks/{task_id}"
    for path in (case.path, f"{case.path}/{task_id}", task_path, f"{task_path}/events"):
        denied = await case.hr.get(path)
        assert denied.status_code == 404, denied.text
    assert (await case.hr.post(f"{task_path}/retry")).status_code == 404
    assert (await case.hr.post(case.path, json={"externalAiConsent": True})).status_code == 404
    assert len(case.submitted) == 1
    async with case.factory() as session:
        preserved = await session.get(AnalysisTask, task_id)
        assert preserved.status == TaskStatus.COMPLETED
        assert preserved.input_snapshot == saved


async def test_queued_hr_task_is_cancelled_before_loading_provider(case, monkeypatch):
    task_id, _ = await _legacy_hr_task(case, completed=False)
    await _clear_workspace(case.hr)

    provider = Mock()
    monkeypatch.setattr(service, "get_ai_provider", provider)
    await case.execute({"taskId": str(task_id)})
    provider.assert_not_called()
    async with case.factory() as session:
        task = await session.get(AnalysisTask, task_id)
        assert task.status == TaskStatus.CANCELLED
        assert task.input_snapshot["failureKind"] == "authorization_revoked"
        assert task.input_snapshot["analysis"] is None


async def test_revoked_reviewer_cannot_fall_back_to_hr_before_provider(case, monkeypatch):
    started = await case.start()
    creator_id = await _creator_id(case, started["taskId"])
    await _transfer_to_hr(case, creator_id)
    await _clear_workspace(case.hr)

    requests = []

    async def handler(request):
        requests.append(request)
        return completion(model_answer(case.snapshot))

    inject_provider(monkeypatch, handler)
    await case.execute(started)

    assert requests == []
    async with case.factory() as session:
        task = await session.get(AnalysisTask, UUID(started["taskId"]))
        assert task.status == TaskStatus.CANCELLED
        assert task.input_snapshot["failureKind"] == "authorization_revoked"
        assert task.input_snapshot["analysis"] is None
        assert (
            list(
                await session.scalars(
                    select(AiUsageLog).where(AiUsageLog.analysis_task_id == task.id)
                )
            )
            == []
        )


async def test_revoking_reviewer_during_provider_discards_result_despite_hr(case, monkeypatch):
    entered, release = asyncio.Event(), asyncio.Event()
    started = await case.start()
    creator_id = await _creator_id(case, started["taskId"])
    await _clear_workspace(case.hr)

    async def handler(_request):
        entered.set()
        await release.wait()
        return completion(model_answer(case.snapshot))

    inject_provider(monkeypatch, handler)
    work = asyncio.create_task(case.execute(started))
    try:
        await asyncio.wait_for(entered.wait(), 5)
        await _transfer_to_hr(case, creator_id)
    finally:
        release.set()
        await asyncio.wait_for(work, 5)

    async with case.factory() as session:
        task = await session.get(AnalysisTask, UUID(started["taskId"]))
        assert task.status == TaskStatus.CANCELLED
        assert task.input_snapshot["failureKind"] == "authorization_revoked"
        assert task.input_snapshot["analysis"] is None


async def test_independent_worker_uses_stored_reviewer_grant_across_enterprises(
    case, monkeypatch
):
    started = await case.start()
    other = await admin_organization(case.hr, "另一个企业")
    assert other["id"] != case.job["enterpriseId"] and other["identityKey"]
    await _clear_workspace(case.hr)

    requests = []

    async def handler(request):
        requests.append(request)
        return completion(model_answer(case.snapshot))

    inject_provider(monkeypatch, handler)
    await case.execute(started)

    assert len(requests) == 1
    _use_role(case.hr, case, "reviewer")
    result = await case.result(started)
    assert result["status"] == "completed" and result["aiStatus"] == "validated"
