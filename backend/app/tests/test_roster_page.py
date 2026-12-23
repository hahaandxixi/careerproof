"""HR roster paging contract: identical visibility, stable order, page-only children.

Runs on the fast synthetic SQLite fixture; the same scenario is repeated against
PostgreSQL when an explicit synthetic integration database is selected.
"""

import os
from datetime import UTC, datetime, timedelta
from uuid import UUID

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import update

from app.models.enums import MembershipRole
from app.models.identity import EnterpriseMembership, User
from app.models.recruitment import Application, HiringRound, Job
from app.services.recruitment import RecruitmentService
from app.tests.test_applications_api import close, setup
from app.tests.test_jobs_api import admin_organization, register, seed_member
from app.tests.test_real_matching import matching_db  # noqa: F401 - opt-in PG fixture
from app.tests.test_z57_pagination import source_scope


async def _hr_member(app, factory, enterprise_id, email):
    client = AsyncClient(transport=ASGITransport(app=app), base_url="http://test")
    user = await register(client, email)
    async with factory() as session:
        await seed_member(session,
            EnterpriseMembership(
                enterprise_id=UUID(enterprise_id),
                user_id=UUID(user["id"]),
                role=MembershipRole.HR,
                is_active=True,
            )
        )
        await session.commit()
    return client


async def _seed(factory, scope, base, specs, hr_id):
    rows = []
    async with factory() as session:
        for index, spec in enumerate(specs):
            enterprise = (
                spec["job_enterprise"]
                if "job_enterprise" in spec
                else scope["enterprise_id"]
            )
            job = Job(
                enterprise_id=enterprise,
                created_by=scope["created_by"],
                title=spec.get("title", f"Roster 岗位 {index}"),
                company_name=scope["company_name"],
                status="published",
            )
            session.add(job)
            await session.flush()
            snapshot = spec.get("snapshot", {"summary": f"Roster 记录 {index}"})
            consent_at = spec.get("consent_at", base)
            application = Application(
                job_id=job.id,
                student_id=scope["student_id"],
                report_id=scope["report_id"],
                report_snapshot=snapshot,
                status=spec.get("status", "submitted"),
                consent_at=consent_at,
                consent_version="application-report-v1",
                assigned_hr_id=hr_id if spec.get("round") else None,
                hr_enterprise_id=(
                    enterprise if spec.get("granted", True) and enterprise else None
                ),
                created_at=spec["created_at"],
            )
            session.add(application)
            await session.flush()
            if spec.get("round"):
                session.add(
                    HiringRound(
                        application_id=application.id,
                        enterprise_id=enterprise,
                        round_number=1,
                        starts_at=base + timedelta(days=1),
                        location=f"Room {index}",
                        status="pending",
                    )
                )
            rows.append(
                {
                    "id": str(application.id),
                    "job_id": str(job.id),
                    "title": job.title,
                    "created_at": spec["created_at"],
                    "visible": spec.get("visible", True),
                    "round": bool(spec.get("round")),
                }
            )
        await session.commit()
    return rows


async def _page(client, path, query):
    response = await client.get(f"/api/v1{path}?{query}")
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _params(client, path, **params):
    response = await client.get(f"/api/v1{path}", params=params)
    assert response.status_code == 200, response.text
    return response.json()["data"]


async def _exercise_roster(jobs_db, tmp_path, monkeypatch):
    owner, student, outsider, job, rid, _resume, _raw, factory = await setup(
        jobs_db, tmp_path, monkeypatch, with_hr=False
    )
    hr = await _hr_member(jobs_db[0], factory, job["enterpriseId"], "hr-roster@example.com")
    try:
        other_org = await admin_organization(outsider, "其他合成企业")
        # Existing role gates stay enforced on the single canonical route.
        assert (await student.get("/api/v1/recruitment?page=1")).status_code == 403
        assert (await outsider.get("/api/v1/recruitment?page=1&scope=access")).status_code == 403
        assert (await hr.get("/api/v1/recruitment?page_size=2")).status_code == 200
        alias = await hr.get("/api/v1/applications/recruitment?page=1")
        assert alias.status_code in {404, 422}, alias.text

        scope = await source_scope(factory, job["id"], str(rid))
        async with factory() as session:
            candidate = await session.get(User, scope["user_id"])
            candidate.display_name = "张桐"
            await session.commit()
        base = datetime(2026, 4, 1, tzinfo=UTC)
        specs = [
            {"created_at": base + timedelta(minutes=1), "round": True, "title": "研发_实习"},
            {"created_at": base + timedelta(minutes=2), "title": "销售%专员"},
            {"created_at": base + timedelta(minutes=2), "round": True},
            {"created_at": base + timedelta(minutes=3)},
            {"created_at": base + timedelta(minutes=4), "round": True},
            {"created_at": base + timedelta(minutes=10), "status": "withdrawn", "visible": False},
            {"created_at": base + timedelta(minutes=11), "consent_at": None, "visible": False},
            {"created_at": base + timedelta(minutes=12), "snapshot": {}, "visible": False},
            {
                "created_at": base + timedelta(minutes=13),
                "snapshot": None,
                "visible": False,
            },
            {
                "created_at": base + timedelta(minutes=14),
                "granted": False,
                "visible": False,
            },
            {
                "created_at": base + timedelta(minutes=15),
                "job_enterprise": None,
                "granted": False,
                "visible": False,
            },
            {
                "created_at": base + timedelta(minutes=16),
                "title": "Roster 空列表岗位",
                "snapshot": [],
                "visible": False,
            },
            {
                "created_at": base + timedelta(minutes=17),
                "title": "他司机密岗位",
                "job_enterprise": UUID(other_org["id"]),
                "visible": False,
            },
        ]
        hr_id = UUID((await hr.get("/api/v1/users/me")).json()["data"]["id"])
        rows = await _seed(factory, scope, base, specs, hr_id)
        visible = [row for row in rows if row["visible"]]
        ordered = [
            row["id"]
            for row in sorted(
                visible,
                key=lambda row: (-row["created_at"].timestamp(), UUID(row["id"])),
            )
        ]
        assert len(ordered) == 5

        # Claim ownership must be applied before pagination in both endpoints.
        owned = [rows[i]["id"] for i in (4, 2, 0)]
        for index, expected in enumerate(owned, 1):
            query = f"mine=true&page={index}&page_size=1"
            mine = await _page(hr, "/recruitment", query)
            access = await _page(hr, "/recruitment", f"{query}&scope=access")
            assert mine["total"] == mine["visibleMaterialCount"] == access["total"] == 3
            ids = [item["applicationId"] for item in mine["items"]]
            assert ids == list(access["versions"]) == [expected]
        assert (await _page(hr, "/recruitment", "mine=true&page=1&q=销售"))["total"] == 0

        # Without page the legacy envelope is unchanged and page_size is ignored.
        legacy = await _page(hr, "/recruitment", "")
        assert set(legacy) == {"items"}
        assert [str(item["applicationId"]) for item in legacy["items"]] == ordered
        legacy_narrow = await _page(hr, "/recruitment", "page_size=2")
        assert set(legacy_narrow) == {"items"} and len(legacy_narrow["items"]) == 5
        legacy_access = await _page(hr, "/recruitment", "scope=access")
        assert set(legacy_access) == {"versions"}
        assert list(legacy_access["versions"]) == ordered

        expected_jobs = {(row["job_id"], row["title"]) for row in visible}
        assert len(expected_jobs) == len(visible) == 5

        def assert_global_jobs(data):
            assert {(job["id"], job["title"]) for job in data["jobs"]} == expected_jobs
            assert len(data["jobs"]) == len(expected_jobs)

        # Default page size is 25 only when page is present.
        defaulted = await _page(hr, "/recruitment", "page=1")
        assert defaulted["page"] == 1 and defaulted["page_size"] == 25
        assert defaulted["total"] == 5 and len(defaulted["items"]) == 5
        assert_global_jobs(defaulted)
        defaulted_access = await _page(hr, "/recruitment", "scope=access&page=1")
        assert defaulted_access == {
            "versions": legacy_access["versions"],
            "total": 5,
            "page": 1,
            "page_size": 25,
        }

        seen_full, seen_access = [], []
        for page in (1, 2, 3):
            full = await _page(hr, "/recruitment", f"page={page}&page_size=2")
            assert set(full) == {
                "items", "jobs", "total", "page", "page_size", "visibleMaterialCount"
            }
            assert full["visibleMaterialCount"] == 5
            assert full["total"] == 5 and full["page"] == page and full["page_size"] == 2
            full_ids = [str(item["applicationId"]) for item in full["items"]]
            assert full_ids == ordered[(page - 1) * 2 : page * 2]
            assert_global_jobs(full)
            seen_full.extend(full_ids)

            access = await _page(
                hr, "/recruitment", f"scope=access&page={page}&page_size=2"
            )
            assert set(access) == {"versions", "total", "page", "page_size"}
            assert access["total"] == 5 and access["page"] == page
            assert access["page_size"] == 2
            assert list(access["versions"]) == full_ids
            assert access["versions"] == {
                key: legacy_access["versions"][key] for key in full_ids
            }
            seen_access.extend(access["versions"])
        assert seen_full == seen_access == ordered

        beyond = await _page(hr, "/recruitment", "page=4&page_size=2")
        assert beyond["items"] == [] and beyond["total"] == 5
        assert beyond["page"] == 4 and beyond["page_size"] == 2
        assert beyond["visibleMaterialCount"] == 5
        assert_global_jobs(beyond)
        beyond_access = await _page(
            hr, "/recruitment", "scope=access&page=4&page_size=2"
        )
        assert beyond_access == {
            "versions": {},
            "total": 5,
            "page": 4,
            "page_size": 2,
        }

        row_by_title = {row["title"]: row for row in rows}

        def ids_of(page):
            return [str(item["applicationId"]) for item in page["items"]]

        # Global trimmed search matches candidate name or job title as a literal
        # case-insensitive substring, before exact total and pagination.
        by_name = await _params(hr, "/recruitment", page=1, page_size=2, q="  张  ")
        assert by_name["total"] == 5 and by_name["page"] == 1
        assert len(by_name["items"]) == 2 and ids_of(by_name) == ordered[:2]
        assert_global_jobs(by_name)
        by_name_last = await _params(hr, "/recruitment", page=3, page_size=2, q="张桐")
        assert by_name_last["total"] == 5 and ids_of(by_name_last) == ordered[4:]
        blank = await _params(hr, "/recruitment", page=1, page_size=2, q=" \t ")
        assert blank["total"] == 5 and ids_of(blank) == ordered[:2]

        title_hit = await _params(hr, "/recruitment", page=1, q="  roster 岗位 3 ")
        assert title_hit["total"] == 1
        assert ids_of(title_hit) == [row_by_title["Roster 岗位 3"]["id"]]
        percent = await _params(hr, "/recruitment", page=1, q="%")
        assert percent["total"] == 1
        assert ids_of(percent) == [row_by_title["销售%专员"]["id"]]
        underscore = await _params(hr, "/recruitment", page=1, q="_")
        assert underscore["total"] == 1
        assert ids_of(underscore) == [row_by_title["研发_实习"]["id"]]

        roster_ids = [
            row["id"]
            for row in sorted(
                (row for row in visible if "roster" in row["title"].lower()),
                key=lambda row: (-row["created_at"].timestamp(), UUID(row["id"])),
            )
        ]
        assert len(roster_ids) == 3
        roster_page = await _params(hr, "/recruitment", page=1, page_size=2, q="  roster ")
        assert roster_page["total"] == 3 and ids_of(roster_page) == roster_ids[:2]
        assert_global_jobs(roster_page)
        roster_second = await _params(hr, "/recruitment", page=2, page_size=2, q="  roster ")
        assert roster_second["total"] == 3 and ids_of(roster_second) == roster_ids[2:]
        roster_access = await _params(
            hr, "/recruitment", scope="access", page=1, page_size=2, q="  roster "
        )
        assert set(roster_access) == {"versions", "total", "page", "page_size"}
        assert roster_access["total"] == 3
        assert list(roster_access["versions"]) == roster_ids[:2]
        assert roster_access["versions"] == {
            key: legacy_access["versions"][key] for key in roster_ids[:2]
        }
        roster_access_second = await _params(
            hr, "/recruitment", scope="access", page=2, page_size=2, q="  roster "
        )
        assert roster_access_second["total"] == 3
        assert list(roster_access_second["versions"]) == roster_ids[2:]

        target = row_by_title["销售%专员"]
        job_page = await _params(hr, "/recruitment", page=1, job_id=target["job_id"])
        assert job_page["total"] == 1 and ids_of(job_page) == [target["id"]]
        assert_global_jobs(job_page)
        job_access = await _params(
            hr, "/recruitment", scope="access", page=1, job_id=target["job_id"]
        )
        assert job_access == {
            "versions": {target["id"]: legacy_access["versions"][target["id"]]},
            "total": 1,
            "page": 1,
            "page_size": 25,
        }
        combined = await _params(
            hr, "/recruitment", page=1, q="  张桐 ", job_id=target["job_id"]
        )
        assert combined["total"] == 1 and ids_of(combined) == [target["id"]]
        empty_combined = await _params(
            hr, "/recruitment", page=1, q="不存在", job_id=target["job_id"]
        )
        assert empty_combined["total"] == 0 and empty_combined["items"] == []
        assert_global_jobs(empty_combined)

        # Exact application_id deep-links a row that sits on page 2 of the full list.
        deep_id = ordered[2]
        deep_row = next(row for row in visible if row["id"] == deep_id)
        deep = await _params(
            hr, "/recruitment", page=1, page_size=2, application_id=deep_id
        )
        assert set(deep) == {"items", "jobs", "total", "page", "page_size", "visibleMaterialCount"}
        assert deep["visibleMaterialCount"] == 1
        assert deep["total"] == 1 and deep["page"] == 1 and deep["page_size"] == 2
        assert ids_of(deep) == [deep_id]
        assert_global_jobs(deep)
        deep_access = await _params(
            hr, "/recruitment", scope="access", page=1, page_size=2,
            application_id=deep_id,
        )
        assert deep_access == {
            "versions": {deep_id: legacy_access["versions"][deep_id]},
            "total": 1,
            "page": 1,
            "page_size": 2,
        }
        deep_legacy = await _params(hr, "/recruitment", application_id=deep_id)
        assert set(deep_legacy) == {"items"}
        assert ids_of(deep_legacy) == [deep_id]
        deep_legacy_access = await _params(
            hr, "/recruitment", scope="access", application_id=deep_id
        )
        assert deep_legacy_access == {
            "versions": {deep_id: legacy_access["versions"][deep_id]}
        }
        other_visible = next(row for row in visible if row["id"] != deep_id)
        deep_combined = await _params(
            hr, "/recruitment", page=1, page_size=2, application_id=deep_id,
            job_id=deep_row["job_id"], q=" 张桐 ",
        )
        assert deep_combined["total"] == 1 and ids_of(deep_combined) == [deep_id]
        deep_mismatch = await _params(
            hr, "/recruitment", page=1, application_id=deep_id,
            job_id=other_visible["job_id"],
        )
        assert deep_mismatch["total"] == 0 and deep_mismatch["items"] == []
        assert_global_jobs(deep_mismatch)
        deep_mismatch_access = await _params(
            hr, "/recruitment", scope="access", page=1, application_id=deep_id,
            job_id=other_visible["job_id"],
        )
        assert deep_mismatch_access["versions"] == {}
        assert deep_mismatch_access["total"] == 0
        assert (
            await student.get(
                "/api/v1/recruitment", params={"page": 1, "application_id": deep_id}
            )
        ).status_code == 403
        assert (
            await outsider.get(
                "/api/v1/recruitment",
                params={"scope": "access", "page": 1, "application_id": deep_id},
            )
        ).status_code == 403
        unknown = "00000000-0000-0000-0000-000000000000"
        unknown_page = await _params(hr, "/recruitment", page=1, application_id=unknown)
        assert unknown_page["total"] == 0 and unknown_page["items"] == []
        assert_global_jobs(unknown_page)
        unknown_access = await _params(
            hr, "/recruitment", scope="access", page=1, application_id=unknown
        )
        assert unknown_access["versions"] == {} and unknown_access["total"] == 0

        for hidden in (
            row_by_title["Roster 岗位 5"],
            row_by_title["Roster 岗位 6"],
            row_by_title["Roster 岗位 7"],
            row_by_title["Roster 岗位 8"],
            row_by_title["Roster 岗位 9"],
            row_by_title["Roster 岗位 10"],
            row_by_title["Roster 空列表岗位"],
            row_by_title["他司机密岗位"],
        ):
            filtered = await _params(hr, "/recruitment", page=1, job_id=hidden["job_id"])
            assert filtered["total"] == 0 and filtered["items"] == []
            assert_global_jobs(filtered)
            filtered_access = await _params(
                hr, "/recruitment", scope="access", page=1, job_id=hidden["job_id"]
            )
            assert filtered_access["versions"] == {} and filtered_access["total"] == 0
            by_application = await _params(
                hr, "/recruitment", page=1, page_size=2, application_id=hidden["id"]
            )
            assert by_application["total"] == 0 and by_application["items"] == []
            assert_global_jobs(by_application)
            by_application_access = await _params(
                hr, "/recruitment", scope="access", page=1, page_size=2,
                application_id=hidden["id"],
            )
            assert by_application_access["versions"] == {}
            assert by_application_access["total"] == 0
            assert (
                await _params(hr, "/recruitment", application_id=hidden["id"])
            )["items"] == []
            assert (
                await _params(
                    hr, "/recruitment", scope="access", application_id=hidden["id"]
                )
            )["versions"] == {}
        secret = await _params(hr, "/recruitment", page=1, q="机密")
        assert secret["total"] == 0 and secret["items"] == []
        assert_global_jobs(secret)
        secret_access = await _params(hr, "/recruitment", scope="access", page=1, q="机密")
        assert secret_access["versions"] == {} and secret_access["total"] == 0
        tenant_search = await _params(hr, "/recruitment", page=1, q="张桐")
        assert tenant_search["total"] == 5
        assert row_by_title["他司机密岗位"]["id"] not in {
            value
            for job_option in tenant_search["jobs"]
            for value in (job_option["id"], job_option["title"])
        }

        assert (
            await hr.get("/api/v1/recruitment", params={"page": 1, "job_id": "not-a-uuid"})
        ).status_code == 422
        for bad_scope in ({}, {"scope": "access"}):
            invalid_id = await hr.get(
                "/api/v1/recruitment",
                params={"page": 1, "application_id": "not-a-uuid", **bad_scope},
            )
            assert invalid_id.status_code == 422
        assert (
            await hr.get("/api/v1/recruitment", params={"page": 1_000_001})
        ).status_code == 422
        capped = await _params(hr, "/recruitment", page=1_000_000)
        assert capped["total"] == 5 and capped["items"] == []
        assert_global_jobs(capped)

        # Child rounds load only for the page's rows, after count and SQL limit.
        child_calls = []
        original_rounds = RecruitmentService._rounds

        async def record_rounds(self, ids):
            child_calls.append([str(value) for value in ids])
            return await original_rounds(self, ids)

        monkeypatch.setattr(RecruitmentService, "_rounds", record_rounds)
        second = await _page(hr, "/recruitment", "page=2&page_size=2")
        assert child_calls == [ordered[2:4]]
        assert [str(item["applicationId"]) for item in second["items"]] == ordered[2:4]
        round_flags = [len(item["rounds"]) for item in second["items"]]
        expected_rounds = [
            1 if next(row for row in visible if row["id"] == aid)["round"] else 0
            for aid in ordered[2:4]
        ]
        assert round_flags == expected_rounds

        for bad in (
            "page=0", "page=-1", "page=x", "page=1&page_size=0", "page_size=101",
            "page=99999999999999999999",
        ):
            response = await hr.get(f"/api/v1/recruitment?{bad}")
            assert response.status_code == 422, f"{bad} -> {response.status_code}"

        async with factory() as session:
            await session.execute(
                update(EnterpriseMembership)
                .where(
                    EnterpriseMembership.enterprise_id == UUID(job["enterpriseId"]),
                    EnterpriseMembership.role == MembershipRole.HR,
                )
                .values(is_active=False)
            )
            await session.commit()
        assert (await hr.get("/api/v1/recruitment?page=1")).status_code == 401
        alias = await hr.get("/api/v1/applications/recruitment?page=1")
        assert alias.status_code == 401
        assert (await hr.get("/api/v1/recruitment?scope=access&page=1")).status_code == 401
        assert (
            await hr.get(
                "/api/v1/recruitment", params={"page": 1, "application_id": deep_id}
            )
        ).status_code == 401
        assert (
            await hr.get(
                "/api/v1/recruitment",
                params={"scope": "access", "page": 1, "application_id": deep_id},
            )
        ).status_code == 401
    finally:
        await close(hr, owner, student, outsider)


async def test_roster_page_contract_sqlite(jobs_db, tmp_path, monkeypatch):
    await _exercise_roster(jobs_db, tmp_path, monkeypatch)


@pytest.mark.skipif(
    not os.environ.get("CAREERPROOF_TEST_DATABASE_URL", "").startswith(
        "postgresql+asyncpg://"
    ),
    reason="Requires an explicitly selected synthetic PostgreSQL database",
)
async def test_roster_page_contract_postgres(matching_db, tmp_path, monkeypatch):  # noqa: F811
    await _exercise_roster(matching_db, tmp_path, monkeypatch)
