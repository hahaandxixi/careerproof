"""Verification tasks stay bound to the exact enterprise and role grant."""

import asyncio
from uuid import UUID

from sqlalchemy import select

from app.models.analysis import AiUsageLog, AnalysisTask
from app.models.enums import TaskStatus
from app.models.recruitment import Application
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

    assert (await case.hr.get(case.path)).json()["data"] is None
    for path in (
        f"{case.path}/{started['taskId']}",
        f"/api/v1/analysis-tasks/{started['taskId']}",
    ):
        response = await case.hr.get(path)
        assert response.status_code == 404, response.text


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
