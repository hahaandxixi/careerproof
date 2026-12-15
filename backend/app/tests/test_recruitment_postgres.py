"""Opt-in checks using only the synthetic schema created by matching_db."""

import asyncio
import contextvars
import os
from uuid import UUID

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.tests import test_real_matching as pg_fixtures
from app.tests.test_application_material_sharing import (  # noqa: F401
    sharing,
    test_project_only_freezes_filtered_snapshot_and_hr_inherits_scope,
    test_resume_only_then_withdraw_and_resubmit_different_scope,
    test_scoped_entry_never_falls_back_to_whole_report,
)
from app.tests.test_applications_api import close, setup
from app.tests.test_jobs_api import organization
from app.tests.test_recruitment_access import (  # noqa: F401 - rerun using the PG fixture
    test_board_access_is_job_bound_and_membership_sensitive,
    test_foreign_round_cannot_be_modified_or_count_towards_archive,
    test_report_and_reply_are_projected_in_original_transaction,
)
from app.tests.test_recruitment_result import (  # noqa: F401
    _decision,
    _records,
    _transfer,
    hiring,
    test_complete_rounds_only_and_earlier_replies_are_independent,
    test_result_and_waiting_views_remain_application_scoped,
    test_uninterviewed_result_is_explicit_once_and_no_empty_export,
)
from app.tests.test_recruitment_v3 import (  # noqa: F401 - rerun using the PG fixture
    _check_room_bookings,
    _handoff,
    _hr_member,
    _recruitment_entry,
    _slot,
    _student_view,
    _submit,
    room_candidates,
    test_cross_company_slots_share_no_interview_details,
    test_cross_enterprise_and_stale_version_denials,
    test_handoff_false_and_student_withdraw_revoke_hr_access,
    test_handoff_rounds_scores_archive_happy_path,
    test_one_candidate_two_jobs,
    test_room_conflicts_and_deactivated_membership,
)
from app.tests.test_z57_pagination import seed_owned_applications, source_scope

matching_db = pg_fixtures.matching_db
pytestmark = pytest.mark.skipif(
    not os.environ.get("CAREERPROOF_TEST_DATABASE_URL", "").startswith("postgresql+asyncpg://"),
    reason="Requires an explicitly selected synthetic PostgreSQL database",
)


@pytest.fixture
async def jobs_db(matching_db):
    return matching_db


async def _race(monkeypatch, factory, first, second, *, table="student_profiles"):
    role = contextvars.ContextVar("race_role", default=None)
    orig_commit = AsyncSession.commit
    paused, release = asyncio.Event(), asyncio.Event()
    state = {"pid": None}

    async def commit(self, *args, **kwargs):
        if role.get() == "first" and state["pid"] is None:
            state["pid"] = await self.scalar(text("SELECT pg_backend_pid()"))
            paused.set()
            await release.wait()
        return await orig_commit(self, *args, **kwargs)

    monkeypatch.setattr(AsyncSession, "commit", commit)

    async def invoke(fn, name):
        token = role.set(name)
        try:
            return await fn()
        finally:
            role.reset(token)

    async def wait_for_conflict(pid, second_task):
        async with factory() as session:
            while True:
                waiting = await session.scalar(
                    text(
                        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity "
                        "WHERE datname=current_database() AND wait_event_type='Lock' "
                        "AND query ILIKE :lock_query "
                        "AND CAST(:pid AS integer) = ANY(pg_blocking_pids(pid)))"
                    ),
                    {"pid": pid, "lock_query": f"%{table}%FOR UPDATE%"},
                )
                await session.rollback()  # Refresh the activity snapshot on every poll.
                if waiting:
                    return
                if second_task.done():
                    raise RuntimeError(f"second request did not wait on {table}")
                await asyncio.sleep(0.025)

    t1 = asyncio.create_task(invoke(first, "first"))
    t2 = None
    try:
        async with asyncio.timeout(12):
            await paused.wait()
            t2 = asyncio.create_task(invoke(second, "second"))
            await wait_for_conflict(state["pid"], t2)
            release.set()
            return await asyncio.gather(t1, t2)
    finally:
        release.set()
        tasks = [t for t in (t1, t2) if t is not None]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def test_double_result_confirmation_notifies_exactly_once(
    hiring, monkeypatch,  # noqa: F811
):
    body = _decision(await _transfer(hiring))

    async def submit():
        return await hiring.hr.post(hiring.path + "/result", json=body)

    winner, conflict = await _race(
        monkeypatch, hiring.factory, submit, submit, table="applications"
    )
    assert winner.status_code == 200, winner.text
    assert conflict.status_code == 409, conflict.text
    events, recipients, audits = await _records(hiring)
    assert len(events) == len(recipients) == len(audits) == 1


async def test_same_enterprise_two_candidates_race_for_venue(
    room_candidates, monkeypatch,  # noqa: F811
):
    async def concurrent(first, second):
        # Different candidates and jobs must still contend on the enterprise row.
        return await _race(
            monkeypatch, room_candidates.factory, first, second, table="enterprises"
        )

    await _check_room_bookings(room_candidates, concurrent)


async def test_simultaneous_cross_company_booking_serializes_on_candidate(
    jobs_db,
    tmp_path,
    monkeypatch,
):
    owner, student, outsider, job, rid, _, _, factory = await setup(jobs_db, tmp_path, monkeypatch)
    hr = await _hr_member(jobs_db[0], factory, job, "hr-original@example.com")
    org = await organization(outsider, "另一组织")
    second_hr = await _hr_member(
        jobs_db[0], factory, {"enterpriseId": org["id"]}, "hr-second@example.com"
    )
    try:
        scope = await source_scope(factory, job["id"], str(rid))
        a = await _submit(student, rid)
        original = (await owner.post(f"/api/v1/applications/{a}/view")).json()["data"]
        await _handoff(owner, a, original["workflowVersion"], True)
        other_scope = dict(scope, enterprise_id=UUID(org["id"]), company_name="另一组织")
        row = await seed_owned_applications(factory, other_scope, count=1, statuses=["viewed"])
        b = row[0]["application_id"]
        await _handoff(outsider, b, (await _student_view(student, b))["workflowVersion"], True)
        first = await _recruitment_entry(hr, a)
        second = await _recruitment_entry(second_hr, b)
        start = _slot(24)

        async def book(client, application_id, entry, location):
            return await client.put(
                f"/api/v1/applications/{application_id}/rounds/1",
                json={"version": entry["version"], "startsAt": start, "location": location},
            )

        winner, conflict = await _race(
            monkeypatch,
            factory,
            lambda: book(hr, a, first, "甲方会议室"),
            lambda: book(second_hr, b, second, "乙方会议室"),
        )
        assert winner.status_code == 200, winner.text
        assert conflict.status_code == 409, conflict.text
        assert "甲方会议室" not in conflict.text and str(a) not in conflict.text
        assert len((await _recruitment_entry(hr, a))["rounds"]) == 1
        after = await _recruitment_entry(second_hr, b)
        assert after["rounds"] == [] and after["version"] == second["version"]
    finally:
        await close(hr, owner, student, outsider, second_hr)
