"""Real PostgreSQL account-lock/cache integration with synthetic provider output.

Opt in with CAREERPROOF_TEST_DATABASE_URL. The shared matching fixture creates
and drops only its generated cp_test_* schema. No production images or API calls.
"""

import asyncio
import hashlib
import io
from uuid import UUID

import pytest
from httpx import ASGITransport, AsyncClient
from PIL import Image
from sqlalchemy import select, text, update

from app.agents.contracts import ModelUsage
from app.core.config import settings
from app.models.analysis import AiUsageLog, AnalysisTask
from app.models.enums import TaskStatus, UserRole
from app.models.identity import User
from app.models.portfolio import ProjectVersion
from app.services.visual_evidence import _daily_ai_budget
from app.tests.test_jobs_api import register
from app.tests.test_real_matching import matching_db  # noqa: F401
from app.tests.test_visual_evidence import image_version, visual_answer


async def _different_image_version(factory, user_id, filename="pg-second.png"):
    second_version = await image_version(factory, user_id, filename)
    raw = io.BytesIO()
    Image.new("RGB", (100, 80), "black").save(raw, format="PNG")
    (settings.storage_base_dir / second_version.archive_storage_key).write_bytes(raw.getvalue())
    async with factory() as session:
        version = await session.get(ProjectVersion, second_version.id)
        version.content_hash = hashlib.sha256(raw.getvalue()).hexdigest()
        await session.commit()
    return second_version


@pytest.mark.parametrize("fault", ["disabled", "role_changed", "missing", "changed"])
async def test_postgres_visual_wait_rechecks_identity_and_source_before_spending(
    matching_db,  # noqa: F811
    monkeypatch,
    fault,
):
    app, factory = matching_db
    if factory.kw["bind"].dialect.name != "postgresql":
        pytest.skip("Requires an explicitly configured isolated PostgreSQL schema")
    at_budget = asyncio.Event()
    waiter_pid = None
    calls = []

    async def budget_probe(session, user_id):
        nonlocal waiter_pid
        waiter_pid = await session.scalar(text("SELECT pg_backend_pid()"))
        at_budget.set()
        return await _daily_ai_budget(session, user_id)

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append("observe")
            return visual_answer()

        def combined_usage(self):
            return ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)

    def provider():
        calls.append("created")
        return Provider()

    monkeypatch.setattr("app.services.visual_evidence._daily_ai_budget", budget_probe)
    monkeypatch.setattr("app.services.visual_evidence.get_vision_provider", provider)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(client, "pg-wait-boundary@example.com", "student")
        user_id = UUID(user["id"])
        version = await image_version(factory, user_id, "pg-wait.png")
        pending = None
        async with factory() as blocker, blocker.begin():
            await blocker.scalar(select(User).where(User.id == user_id).with_for_update())
            blocker_pid = await blocker.scalar(text("SELECT pg_backend_pid()"))
            pending = asyncio.create_task(
                client.post(
                    f"/api/v1/project-versions/{version.id}/visual-review",
                    json={"externalImageConsent": True},
                )
            )
            try:
                await asyncio.wait_for(at_budget.wait(), timeout=5)
                async with factory() as observer, asyncio.timeout(5):
                    observed = False
                    while not observed:
                        await observer.execute(text("SELECT pg_stat_clear_snapshot()"))
                        observed = bool(
                            await observer.scalar(
                                text(
                                    "SELECT wait_event_type = 'Lock' AND "
                                    ":blocker = ANY(pg_blocking_pids(pid)) "
                                    "FROM pg_stat_activity WHERE pid = :waiter"
                                ),
                                {"blocker": blocker_pid, "waiter": waiter_pid},
                            )
                        )
                        if not observed:
                            await asyncio.sleep(0.01)
                assert not pending.done() and calls == []
                if fault in {"disabled", "role_changed"}:
                    values = (
                        {"is_active": False}
                        if fault == "disabled"
                        else {
                            "role": UserRole.ENTERPRISE,
                        }
                    )
                    await blocker.execute(update(User).where(User.id == user_id).values(**values))
                else:
                    source = settings.storage_base_dir / version.archive_storage_key
                    if fault == "missing":
                        source.unlink()
                    else:
                        Image.new("RGB", (100, 80), "black").save(source, format="PNG")
            except BaseException:
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
                raise
        response = await asyncio.wait_for(pending, timeout=5)
        assert response.status_code == (404 if fault in {"disabled", "role_changed"} else 409)
        assert calls == []
        async with factory() as session:
            assert list(await session.scalars(select(AnalysisTask))) == []
            assert list(await session.scalars(select(AiUsageLog))) == []


@pytest.mark.parametrize("same_version", [True, False])
@pytest.mark.parametrize("first_failure", [True, False])
async def test_postgres_visual_cache_recheck_after_observed_account_lock(
    matching_db,  # noqa: F811
    monkeypatch,
    same_version,
    first_failure,
):
    app, factory = matching_db
    if factory.kw["bind"].dialect.name != "postgresql":
        pytest.skip("Requires an explicitly configured isolated PostgreSQL schema")
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    entered = asyncio.Event()
    release = asyncio.Event()
    second_at_budget = asyncio.Event()
    pids = []
    calls = []

    async def budget_probe(session, user_id):
        # Wrap the actual service, never replace its row lock or budget calculation.
        pids.append(await session.scalar(text("SELECT pg_backend_pid()")))
        if len(pids) == 2:
            second_at_budget.set()
        return await _daily_ai_budget(session, user_id)

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append(1)
            entered.set()
            await asyncio.wait_for(release.wait(), timeout=15)
            if first_failure and len(calls) == 1:
                raise ValueError("Synthetic invalid first output")
            return visual_answer()

        def combined_usage(self):
            return ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)

    monkeypatch.setattr("app.services.visual_evidence._daily_ai_budget", budget_probe)
    monkeypatch.setattr("app.services.visual_evidence.get_vision_provider", lambda: Provider())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(client, "pg-visual-concurrency@example.com", "student")
        first_version = await image_version(factory, UUID(user["id"]), "pg-first.png")
        second_version = (
            first_version
            if same_version
            else await _different_image_version(factory, UUID(user["id"]), "pg-second.png")
        )
        first = asyncio.create_task(
            client.post(
                f"/api/v1/project-versions/{first_version.id}/visual-review",
                json={"externalImageConsent": True},
            )
        )
        second = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=10)
            # Slow vision calls must release the account lock after writing RUNNING.
            async with factory() as probe_session:
                running_rows = list(
                    await probe_session.scalars(
                        select(AnalysisTask).where(AnalysisTask.status == TaskStatus.RUNNING)
                    )
                )
                assert len(running_rows) == 1
            second = asyncio.create_task(
                client.post(
                    f"/api/v1/project-versions/{second_version.id}/visual-review",
                    json={"externalImageConsent": True},
                )
            )
            await asyncio.wait_for(second_at_budget.wait(), timeout=10)
            if same_version:
                await asyncio.sleep(0.05)
                assert not first.done() and not second.done()
            else:
                second_early = await asyncio.wait_for(second, timeout=5)
                assert second_early.status_code == 429, second_early.text
        finally:
            release.set()
            pending = [first] + ([second] if second is not None else [])
            results = await asyncio.wait_for(asyncio.gather(*pending), timeout=10)
        assert len(pids) == 2 and len(calls) == 1
        first_result, second_result = results
        assert first_result.status_code == 200, first_result.text
        if same_version:
            assert second_result.status_code == 200, second_result.text
            assert first_result.json()["data"]["id"] == second_result.json()["data"]["id"]
            assert second_result.json()["data"]["status"] == (
                "unavailable" if first_failure else "completed"
            )
        else:
            assert second_result.status_code == 429, second_result.text
        async with factory() as session:
            tasks = list(await session.scalars(select(AnalysisTask)))
            usage = list(await session.scalars(select(AiUsageLog)))
            assert len(tasks) == 1 and tasks[0].task_type == "visual_review"
            assert tasks[0].status == (TaskStatus.FAILED if first_failure else TaskStatus.COMPLETED)
            assert len(usage) == 1 and usage[0].input_tokens == 17 and usage[0].output_tokens == 13

        if same_version and first_failure:
            # A new explicit request after the shared failure can retry, within
            # budget. The coalesced failure must not become a permanent cache.
            monkeypatch.setattr(settings, "ai_daily_report_limit", 2)
            retried = await client.post(
                f"/api/v1/project-versions/{first_version.id}/visual-review",
                json={"externalImageConsent": True},
            )
            assert retried.status_code == 200, retried.text
            assert retried.json()["data"]["status"] == "completed"
            assert retried.json()["data"]["id"] != first_result.json()["data"]["id"]
            assert len(calls) == 2
            async with factory() as session:
                assert len(list(await session.scalars(select(AnalysisTask)))) == 2
                assert len(list(await session.scalars(select(AiUsageLog)))) == 2


@pytest.mark.parametrize("same_version", [True, False])
async def test_postgres_visual_account_lock_serializes_concurrent_reservation(
    matching_db,  # noqa: F811
    monkeypatch,
    same_version,
):
    app, factory = matching_db
    if factory.kw["bind"].dialect.name != "postgresql":
        pytest.skip("Requires an explicitly configured isolated PostgreSQL schema")
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    first_locked = asyncio.Event()
    release_lock = asyncio.Event()
    second_at_budget = asyncio.Event()
    pids = []
    calls = []

    async def budget_probe(session, user_id):
        pid = await session.scalar(text("SELECT pg_backend_pid()"))
        idx = len(pids)
        pids.append(pid)
        if idx == 1:
            second_at_budget.set()
        result = await _daily_ai_budget(session, user_id)
        if idx == 0:
            first_locked.set()
            await asyncio.wait_for(release_lock.wait(), timeout=10)
        return result

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append(1)
            return visual_answer()

        def combined_usage(self):
            return ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)

    monkeypatch.setattr("app.services.visual_evidence._daily_ai_budget", budget_probe)
    monkeypatch.setattr("app.services.visual_evidence.get_vision_provider", lambda: Provider())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(client, "pg-lock-serialize@example.com", "student")
        first_version = await image_version(factory, UUID(user["id"]), "pg-lock-a.png")
        second_version = (
            first_version
            if same_version
            else await _different_image_version(factory, UUID(user["id"]), "pg-lock-b.png")
        )
        first = asyncio.create_task(
            client.post(
                f"/api/v1/project-versions/{first_version.id}/visual-review",
                json={"externalImageConsent": True},
            )
        )
        second = None
        observed = False
        try:
            await asyncio.wait_for(first_locked.wait(), timeout=10)
            second = asyncio.create_task(
                client.post(
                    f"/api/v1/project-versions/{second_version.id}/visual-review",
                    json={"externalImageConsent": True},
                )
            )
            await asyncio.wait_for(second_at_budget.wait(), timeout=10)
            async with factory() as observer, asyncio.timeout(5):
                while not observed:
                    await observer.execute(text("SELECT pg_stat_clear_snapshot()"))
                    observed = bool(
                        await observer.scalar(
                            text(
                                "SELECT wait_event_type = 'Lock' AND "
                                ":blocker = ANY(pg_blocking_pids(pid)) "
                                "FROM pg_stat_activity WHERE pid = :waiter"
                            ),
                            {"blocker": pids[0], "waiter": pids[1]},
                        )
                    )
                    if not observed:
                        await asyncio.sleep(0.01)
            assert not first.done() and not second.done() and calls == []
        finally:
            release_lock.set()
            pending = [first] + ([second] if second is not None else [])
            results = await asyncio.wait_for(asyncio.gather(*pending), timeout=10)
        assert observed
        first_result, second_result = results
        assert first_result.status_code == 200, first_result.text
        if same_version:
            assert second_result.status_code == 200, second_result.text
            assert second_result.json()["data"]["id"] == first_result.json()["data"]["id"]
        else:
            assert second_result.status_code == 429, second_result.text
        assert len(calls) == 1
        async with factory() as session:
            assert len(list(await session.scalars(select(AnalysisTask)))) == 1
            assert len(list(await session.scalars(select(AiUsageLog)))) == 1


@pytest.mark.parametrize("same_version", [True, False])
async def test_visual_concurrent_reservation_coalesces_or_enforces_daily_limit(
    matching_db,  # noqa: F811
    monkeypatch,
    same_version,
):
    app, factory = matching_db
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = []

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append(1)
            entered.set()
            await asyncio.wait_for(release.wait(), timeout=10)
            return visual_answer()

        def combined_usage(self):
            return ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)

    monkeypatch.setattr("app.services.visual_evidence.get_vision_provider", lambda: Provider())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(
            client, f"concurrent-{same_version}@example.com", "student"
        )
        first_version = await image_version(factory, UUID(user["id"]), "conc-a.png")
        second_version = (
            first_version
            if same_version
            else await _different_image_version(factory, UUID(user["id"]), "conc-b.png")
        )
        first = asyncio.create_task(
            client.post(
                f"/api/v1/project-versions/{first_version.id}/visual-review",
                json={"externalImageConsent": True},
            )
        )
        second = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=10)
            async with factory() as probe_session:
                running = list(
                    await probe_session.scalars(
                        select(AnalysisTask).where(AnalysisTask.status == TaskStatus.RUNNING)
                    )
                )
                assert len(running) == 1
            second = asyncio.create_task(
                client.post(
                    f"/api/v1/project-versions/{second_version.id}/visual-review",
                    json={"externalImageConsent": True},
                )
            )
            if same_version:
                await asyncio.sleep(0.05)
                assert not first.done() and not second.done()
            else:
                early = await asyncio.wait_for(second, timeout=5)
                assert early.status_code == 429, early.text
        finally:
            release.set()
            pending = [first] + ([second] if second is not None else [])
            results = await asyncio.wait_for(asyncio.gather(*pending), timeout=10)

        first_result, second_result = results
        assert first_result.status_code == 200, first_result.text
        if same_version:
            assert second_result.status_code == 200, second_result.text
            assert second_result.json()["data"]["id"] == first_result.json()["data"]["id"]
            assert second_result.json()["data"]["status"] == "completed"
        else:
            assert second_result.status_code == 429, second_result.text
        assert len(calls) == 1
        async with factory() as session:
            tasks = list(await session.scalars(select(AnalysisTask)))
            usage = list(await session.scalars(select(AiUsageLog)))
            assert len(tasks) == 1 and tasks[0].status == TaskStatus.COMPLETED
            assert len(usage) == 1


@pytest.mark.parametrize("fault", ["timeout", "error", "cancel"])
async def test_visual_failure_and_timeout_release_budget_slot(
    matching_db,  # noqa: F811
    monkeypatch,
    fault,
):
    from app.services import visual_evidence

    app, factory = matching_db
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = []

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append(1)
            if len(calls) == 1:
                if fault == "timeout":
                    raise TimeoutError("synthetic timeout")
                if fault == "error":
                    raise ValueError("synthetic invalid output")
                entered.set()
                await asyncio.wait_for(release.wait(), timeout=10)
            return visual_answer()

        def combined_usage(self):
            return (
                ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)
                if len(calls) > 1
                else None
            )

    monkeypatch.setattr("app.services.visual_evidence.get_vision_provider", lambda: Provider())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(client, f"release-{fault}@example.com", "student")
        first_version = await image_version(factory, UUID(user["id"]), f"rel-{fault}-1.png")
        second_version = await _different_image_version(
            factory, UUID(user["id"]), f"rel-{fault}-2.png"
        )
        if fault == "cancel":
            # Cancel observe_image directly so CancelledError exercises the shielded cleanup.
            async with factory() as cancel_session:
                user_row = await cancel_session.get(User, UUID(user["id"]))
                req = type("Req", (), {"external_image_consent": True})()
                task = asyncio.create_task(
                    visual_evidence.observe_image(
                        cancel_session, first_version.id, req, user_row
                    )
                )
                await asyncio.wait_for(entered.wait(), timeout=5)
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            release.set()
        else:
            first_resp = await client.post(
                f"/api/v1/project-versions/{first_version.id}/visual-review",
                json={"externalImageConsent": True},
            )
            assert first_resp.status_code == 200, first_resp.text
            assert first_resp.json()["data"]["status"] == "unavailable"

        async with factory() as session:
            tasks = list(await session.scalars(select(AnalysisTask)))
            assert len(tasks) == 1 and tasks[0].status == TaskStatus.FAILED
            assert list(await session.scalars(select(AiUsageLog))) == []

        # Because the failed/cancelled attempt recorded no usage, the 1/1 daily
        # budget slot must now be free for a different image version.
        second_resp = await client.post(
            f"/api/v1/project-versions/{second_version.id}/visual-review",
            json={"externalImageConsent": True},
        )
        assert second_resp.status_code == 200, second_resp.text
        assert second_resp.json()["data"]["status"] == "completed"
        assert len(calls) == 2
        async with factory() as session:
            assert len(list(await session.scalars(select(AiUsageLog)))) == 1


@pytest.mark.parametrize("pause_on_read", [1, 2])
async def test_postgres_visual_finish_between_reads_shares_completed_result(
    matching_db,  # noqa: F811
    monkeypatch,
    pause_on_read,
):
    from app.services import visual_evidence

    app, factory = matching_db
    if factory.kw["bind"].dialect.name != "postgresql":
        pytest.skip("Requires an explicitly configured isolated PostgreSQL schema")
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(client, f"pg-between-reads-{pause_on_read}@example.com", "student")
        user_id = UUID(user["id"])
        version = await image_version(factory, user_id, f"pg-between-{pause_on_read}.png")

    entered = asyncio.Event()
    release = asyncio.Event()
    paused = asyncio.Event()
    done = asyncio.Event()
    calls = []
    req = type("Req", (), {"external_image_consent": True})()

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append(1)
            entered.set()
            await asyncio.wait_for(release.wait(), timeout=10)
            return visual_answer()

        def combined_usage(self):
            return ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)

    monkeypatch.setattr(visual_evidence, "get_vision_provider", lambda: Provider())
    async with factory() as owner, factory() as waiting:
        owner_user = await owner.get(User, user_id)
        waiting_user = await waiting.get(User, user_id)
        original_latest = visual_evidence.latest_visual
        reads = 0

        async def gated_latest(session, *args, **kwargs):
            nonlocal reads
            result = await original_latest(session, *args, **kwargs)
            if session is waiting:
                reads += 1
                if reads == pause_on_read:
                    paused.set()
                    await asyncio.wait_for(done.wait(), timeout=10)
            return result

        monkeypatch.setattr(visual_evidence, "latest_visual", gated_latest)
        first_task = asyncio.create_task(
            visual_evidence.observe_image(owner, version.id, req, owner_user)
        )
        second_task = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            second_task = asyncio.create_task(
                visual_evidence.observe_image(waiting, version.id, req, waiting_user)
            )
            await asyncio.wait_for(paused.wait(), timeout=5)
            release.set()
            first = await asyncio.wait_for(first_task, timeout=5)
            done.set()
            second = await asyncio.wait_for(second_task, timeout=5)
        finally:
            release.set()
            done.set()
            pending = [t for t in (first_task, second_task) if t is not None and not t.done()]
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)

    assert first.id == second.id
    assert first.status == second.status == "completed"
    assert first.observations is not None and second.observations is not None
    assert len(calls) == 1
    async with factory() as check:
        tasks = list(await check.scalars(select(AnalysisTask)))
        usage = list(await check.scalars(select(AiUsageLog)))
        assert len(tasks) == 1 and tasks[0].status == TaskStatus.COMPLETED
        assert len(usage) == 1 and usage[0].input_tokens == 17 and usage[0].output_tokens == 13


@pytest.mark.parametrize("cancel_stage", ["before_flush", "before_commit"])
async def test_visual_cancel_after_observe_clears_running_and_books_usage_once(
    matching_db,  # noqa: F811
    monkeypatch,
    cancel_stage,
):
    from app.services import visual_evidence

    app, factory = matching_db
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    entered = asyncio.Event()
    paused = asyncio.Event()
    done = asyncio.Event()
    calls = []
    req = type("Req", (), {"external_image_consent": True})()

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append(1)
            entered.set()
            return visual_answer()

        def combined_usage(self):
            return ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)

    monkeypatch.setattr(visual_evidence, "get_vision_provider", lambda: Provider())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(client, f"cancel-after-{cancel_stage}@example.com", "student")
        user_id = UUID(user["id"])
        version = await image_version(factory, user_id, f"cancel-{cancel_stage}.png")

        async with factory() as owner:
            owner_user = await owner.get(User, user_id)
            hook_attr = "flush" if cancel_stage == "before_flush" else "commit"
            orig_hook = getattr(owner, hook_attr)

            async def pause_hook(*args, **kwargs):
                if entered.is_set():
                    paused.set()
                    await done.wait()
                return await orig_hook(*args, **kwargs)

            monkeypatch.setattr(owner, hook_attr, pause_hook)
            task = asyncio.create_task(
                visual_evidence.observe_image(owner, version.id, req, owner_user)
            )
            try:
                await asyncio.wait_for(paused.wait(), timeout=5)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
                await owner.rollback()
            assert task.cancelled()

        async with factory() as check:
            tasks = list(await check.scalars(select(AnalysisTask)))
            usage = list(await check.scalars(select(AiUsageLog)))
            assert not any(t.status == TaskStatus.RUNNING for t in tasks)
            assert len(usage) == 1 and usage[0].input_tokens == 17 and usage[0].output_tokens == 13

        # Paid tokens from the cancelled post-observe call must still count against
        # the 1/1 daily limit, while raising the limit allows a clean retry.
        blocked = await client.post(
            f"/api/v1/project-versions/{version.id}/visual-review",
            json={"externalImageConsent": True},
        )
        assert blocked.status_code == 429, blocked.text

        monkeypatch.setattr(settings, "ai_daily_report_limit", 2)
        retried = await client.post(
            f"/api/v1/project-versions/{version.id}/visual-review",
            json={"externalImageConsent": True},
        )
        assert retried.status_code == 200, retried.text
        assert retried.json()["data"]["status"] == "completed"
        assert len(calls) == 2
        async with factory() as check:
            tasks = list(await check.scalars(select(AnalysisTask)))
            usage = list(await check.scalars(select(AiUsageLog)))
            assert not any(t.status == TaskStatus.RUNNING for t in tasks)
            assert len(usage) == 2


async def test_visual_real_timeout_releases_budget_slot(
    matching_db,  # noqa: F811
    monkeypatch,
):
    from app.services import visual_evidence

    app, factory = matching_db
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    monkeypatch.setattr(settings, "ai_workflow_timeout_seconds", 1)
    never_set = asyncio.Event()
    calls = []

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append(1)
            if len(calls) == 1:
                await never_set.wait()
            return visual_answer()

        def combined_usage(self):
            return (
                ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)
                if len(calls) > 1
                else None
            )

    monkeypatch.setattr(visual_evidence, "get_vision_provider", lambda: Provider())
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(client, "real-timeout@example.com", "student")
        user_id = UUID(user["id"])
        first_version = await image_version(factory, user_id, "real-timeout-1.png")
        second_version = await _different_image_version(factory, user_id, "real-timeout-2.png")

        first_resp = await asyncio.wait_for(
            client.post(
                f"/api/v1/project-versions/{first_version.id}/visual-review",
                json={"externalImageConsent": True},
            ),
            timeout=5,
        )
        assert first_resp.status_code == 200, first_resp.text
        assert first_resp.json()["data"]["status"] == "unavailable"
        assert first_resp.json()["data"]["failureKind"] == "workflow_timeout"

        async with factory() as check:
            tasks = list(await check.scalars(select(AnalysisTask)))
            assert len(tasks) == 1 and tasks[0].status == TaskStatus.FAILED
            assert list(await check.scalars(select(AiUsageLog))) == []

        second_resp = await client.post(
            f"/api/v1/project-versions/{second_version.id}/visual-review",
            json={"externalImageConsent": True},
        )
        assert second_resp.status_code == 200, second_resp.text
        assert second_resp.json()["data"]["status"] == "completed"
        assert len(calls) == 2
        async with factory() as check:
            tasks = list(await check.scalars(select(AnalysisTask)))
            assert not any(t.status == TaskStatus.RUNNING for t in tasks)
            assert len(list(await check.scalars(select(AiUsageLog)))) == 1


async def test_visual_cross_session_polling_without_inflight_event(
    matching_db,  # noqa: F811
    monkeypatch,
):
    from app.services import visual_evidence

    app, factory = matching_db
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(client, "cross-session-poll@example.com", "student")
        user_id = UUID(user["id"])
        version = await image_version(factory, user_id, "cross-session.png")

    entered = asyncio.Event()
    release = asyncio.Event()
    waiting_entered = asyncio.Event()
    calls = []
    req = type("Req", (), {"external_image_consent": True})()

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append(1)
            entered.set()
            await asyncio.wait_for(release.wait(), timeout=10)
            return visual_answer()

        def combined_usage(self):
            return ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)

    orig_wait = visual_evidence._wait_for_inflight_visual

    async def probe_wait(*args, **kwargs):
        waiting_entered.set()
        return await orig_wait(*args, **kwargs)

    monkeypatch.setattr(visual_evidence, "get_vision_provider", lambda: Provider())
    monkeypatch.setattr(visual_evidence, "_wait_for_inflight_visual", probe_wait)
    async with factory() as owner, factory() as waiting:
        owner_user = await owner.get(User, user_id)
        waiting_user = await waiting.get(User, user_id)
        first_task = asyncio.create_task(
            visual_evidence.observe_image(owner, version.id, req, owner_user)
        )
        second_task = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            # Simulate a separate worker process that does not share in-memory events.
            visual_evidence._INFLIGHT_EVENTS.clear()
            second_task = asyncio.create_task(
                visual_evidence.observe_image(waiting, version.id, req, waiting_user)
            )
            await asyncio.wait_for(waiting_entered.wait(), timeout=5)
            assert not first_task.done() and not second_task.done()
            release.set()
            first, second = await asyncio.wait_for(
                asyncio.gather(first_task, second_task), timeout=10
            )
        finally:
            release.set()
            pending = [t for t in (first_task, second_task) if t is not None and not t.done()]
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)

    assert first.id == second.id
    assert first.status == second.status == "completed"
    assert len(calls) == 1
    async with factory() as check:
        tasks = list(await check.scalars(select(AnalysisTask)))
        usage = list(await check.scalars(select(AiUsageLog)))
        assert len(tasks) == 1 and tasks[0].status == TaskStatus.COMPLETED
        assert len(usage) == 1


async def test_visual_source_change_in_flight_returns_unavailable_for_both_callers(
    matching_db,  # noqa: F811
    monkeypatch,
):
    from app.services import visual_evidence

    app, factory = matching_db
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        user = await register(client, "source-change-inflight@example.com", "student")
        user_id = UUID(user["id"])
        version = await image_version(factory, user_id, "source-change.png")

    entered = asyncio.Event()
    release = asyncio.Event()
    waiting_entered = asyncio.Event()
    calls = []
    req = type("Req", (), {"external_image_consent": True})()

    class Provider:
        name = "synthetic"
        model = "synthetic-no-network"

        async def observe(self, _bytes):
            calls.append(1)
            entered.set()
            await asyncio.wait_for(release.wait(), timeout=10)
            return visual_answer()

        def combined_usage(self):
            return ModelUsage(input_tokens=17, output_tokens=13, latency_ms=1)

    orig_wait = visual_evidence._wait_for_inflight_visual

    async def probe_wait(*args, **kwargs):
        waiting_entered.set()
        return await orig_wait(*args, **kwargs)

    monkeypatch.setattr(visual_evidence, "get_vision_provider", lambda: Provider())
    monkeypatch.setattr(visual_evidence, "_wait_for_inflight_visual", probe_wait)
    async with factory() as owner, factory() as waiting:
        owner_user = await owner.get(User, user_id)
        waiting_user = await waiting.get(User, user_id)
        first_task = asyncio.create_task(
            visual_evidence.observe_image(owner, version.id, req, owner_user)
        )
        second_task = None
        try:
            await asyncio.wait_for(entered.wait(), timeout=5)
            second_task = asyncio.create_task(
                visual_evidence.observe_image(waiting, version.id, req, waiting_user)
            )
            await asyncio.wait_for(waiting_entered.wait(), timeout=5)
            source = settings.storage_base_dir / version.archive_storage_key
            Image.new("RGB", (100, 80), "black").save(source, format="PNG")
            release.set()
            first, second = await asyncio.wait_for(
                asyncio.gather(first_task, second_task), timeout=10
            )
        finally:
            release.set()
            pending = [t for t in (first_task, second_task) if t is not None and not t.done()]
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)

    assert first.id == second.id
    assert first.status == second.status == "unavailable"
    assert first.failure_kind == second.failure_kind == "source_unavailable_or_changed"
    assert first.observations is None and second.observations is None
    assert len(calls) == 1
    async with factory() as check:
        tasks = list(await check.scalars(select(AnalysisTask)))
        usage = list(await check.scalars(select(AiUsageLog)))
        assert not any(t.status == TaskStatus.RUNNING for t in tasks)
        assert len(usage) == 1
