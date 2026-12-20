from datetime import UTC, datetime, timedelta
from uuid import UUID

from sqlalchemy import func, select

from app.models.enums import UserRole
from app.models.identity import StudentProfile, User
from app.models.recruitment import Application, ApplicationEvent, JobRequirement
from app.services.application_evidence_counts import application_evidence_counts
from app.tests.test_applications_api import close, setup
from app.tests.test_jobs_api import organization


async def test_counts_use_every_filtered_authorized_application_without_opening_reports(
    jobs_db,
    tmp_path,
    monkeypatch,
):
    hr, student, outsider, job, report_id, _, _, factory = await setup(
        jobs_db, tmp_path, monkeypatch
    )
    job_id = UUID(job["id"])
    path = f"/api/v1/jobs/{job_id}/applications"
    try:
        async with factory() as session:
            from app.models.recruitment import Job
            reviewer = (await session.get(Job, job_id)).reviewer_id
            requirement = await session.scalar(
                select(JobRequirement).where(JobRequirement.job_id == job_id)
            )
            basis = {
                "id": str(requirement.id),
                "title": requirement.raw_text,
                "skill": requirement.skill_name,
                "weight": requirement.weight,
                "isRequired": requirement.is_required,
            }
            for index in range(24):
                user = User(
                    email=f"evidence-counts-{index}@example.com",
                    display_name=f"候选人 {index}",
                    role=UserRole.STUDENT,
                    password_hash="synthetic",
                )
                session.add(user)
                await session.flush()
                profile = StudentProfile(user_id=user.id)
                session.add(profile)
                await session.flush()
                item = {
                    "requirementId": basis["id"],
                    "requirementTitle": basis["title"],
                    "skill": basis["skill"],
                    "weight": basis["weight"],
                    "formulaVersion": f"version-{index % 2}",
                    "verdict": ("supported", "claimed_only", "gap")[index % 3],
                    "evidenceList": [{"snippet": "PRIVATE_SNAPSHOT_SNIPPET"}],
                }
                arguments = dict(
                    assigned_reviewer_id=reviewer,
                    job_id=job_id,
                    student_id=profile.id,
                    report_id=UUID(str(report_id)),
                    report_snapshot={
                        "items": [item],
                        "requirementBasis": [basis],
                        "summary": "只有最后一页命中" if index == 22 else "其他",
                    },
                    consent_at=datetime.now(UTC),
                    consent_version="application-report-v1",
                    created_at=datetime(2026, 5, 1, tzinfo=UTC) - timedelta(minutes=index),
                )
                session.add(
                    Application(status="withdrawn" if index == 23 else "submitted", **arguments)
                )
                if index == 0:
                    session.add(Application(status="withdrawn", **arguments))
            await session.commit()
            before = await session.scalar(select(func.count()).select_from(ApplicationEvent))

        ordinary = (await hr.get(path)).json()["data"]
        assert len(ordinary["items"]) == 20
        assert ordinary["total"] == 23
        response = await hr.get(f"{path}/evidence-counts")
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "private, no-store"
        assert "PRIVATE_SNAPSHOT_SNIPPET" not in response.text
        data = response.json()["data"]
        assert (
            len(data["people"]) == len({person["candidateId"] for person in data["people"]}) == 23
        )
        (row,) = [value for value in data["requirements"] if value["requirementId"] == basis["id"]]
        assert row["basis"] == "current"
        assert [len(row["buckets"][bucket]) for bucket in ("supported", "claimed", "gap")] == [
            8,
            8,
            7,
        ]
        assert set(person["status"] for person in data["people"]) == {"submitted"}
        filtered = await hr.get(
            f"{path}/evidence-counts", params={"q": "只有最后一页命中", "status": "submitted"}
        )
        assert filtered.status_code == 200, filtered.text
        data = filtered.json()["data"]
        assert [person["candidateName"] for person in data["people"]] == ["候选人 22"]
        (row,) = [value for value in data["requirements"] if value["requirementId"] == basis["id"]]
        assert row["buckets"]["claimed"] == [data["people"][0]["id"]]
        empty = await hr.get(f"{path}/evidence-counts", params={"status": "viewed"})
        assert empty.json()["data"]["people"] == []
        assert all(
            not any(value["buckets"].values()) for value in empty.json()["data"]["requirements"]
        )
        await organization(outsider, "其他企业")
        assert (await outsider.get(f"{path}/evidence-counts")).status_code == 404
        assert (await student.get(f"{path}/evidence-counts")).status_code == 404
        async with factory() as session:
            assert (
                await session.scalar(select(func.count()).select_from(ApplicationEvent)) == before
            )
    finally:
        await close(hr, student, outsider)


async def test_ambiguous_duplicate_items_or_bases_never_count_one_person_twice():
    planned = {
        "id": "r1",
        "title": "查明固定条件",
        "skill": "Python",
        "weight": 2,
        "isRequired": True,
    }
    supported = {
        "requirementId": "r1",
        "requirementTitle": planned["title"],
        "skill": "Python",
        "weight": 2,
        "verdict": "supported",
    }

    async def rows():
        yield (
            "duplicate-items",
            "one",
            "甲",
            "report-one",
            "submitted",
            [planned],
            [supported, supported],
            True,
        )
        yield (
            "duplicate-basis",
            "two",
            "乙",
            "report-two",
            "submitted",
            [planned, planned],
            [supported],
            True,
        )
        yield "genuine", "three", "丙", "report-three", "submitted", [planned], [supported], True
        yield (
            "reviewed",
            "four",
            "丁",
            "report-four",
            "submitted",
            [planned],
            [
                {**supported, "confirmationStatus": "rejected"},
            ],
            True,
        )
        yield (
            "historical",
            "five",
            "戊",
            "report-five",
            "submitted",
            [
                {**planned, "title": "历史条件"},
            ],
            [{**supported, "requirementTitle": "历史条件", "verdict": "unsupported"}],
            True,
        )

    counts = await application_evidence_counts([planned], rows())
    main, unclear, historical = counts["requirements"]
    assert main["buckets"]["supported"] == ["genuine"]
    assert main["buckets"]["rejected"] == ["reviewed"]
    assert main["buckets"]["unrecorded"] == ["duplicate-items"]
    assert unclear["basis"] == "unconfirmed"
    assert unclear["buckets"]["unrecorded"] == ["duplicate-basis"]
    assert historical["basis"] == "historical"
    assert historical["buckets"]["unsupported"] == ["historical"]
    flattened = [
        person
        for row in counts["requirements"]
        for bucket in row["buckets"].values()
        for person in bucket
    ]
    assert len(flattened) == len(set(flattened)) == 5
