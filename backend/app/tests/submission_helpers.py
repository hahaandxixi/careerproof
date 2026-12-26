"""Student reads the current report before explicitly consenting in API tests."""

from copy import deepcopy
from uuid import UUID

from app.models.recruitment import Application


def copy_project_evidence(snapshot, version_id):
    """Bind both citation representations to the second student's own work."""
    copied = deepcopy(snapshot)
    for source in [copied.get("evidence"), *copied.get("evidenceList", [])]:
        if source and source.get("projectVersionId"):
            source["projectVersionId"] = version_id
    return copied


async def application_payload(student, report_id, *, share_consent=True):
    response = await student.get(f"/api/v1/match-reports/{report_id}")
    assert response.status_code == 200, response.text
    report = response.json()["data"]
    return {
        "reportId": str(report_id),
        "shareConsent": share_consent,
        "includeHr": True,
        "confirmedMaterialIds": [
            m["id"]
            for m in report["materials"]
            if m["kind"] == "resume"
            or any(
                src and src.get("projectVersionId") == m["id"]
                for row in report["items"]
                for src in [row.get("evidence"), *row.get("evidenceList", [])]
            )
        ],
        "expectedReviewRevision": report["reviewRevision"],
    }


async def resume_payload(student, report_id, job, factory):
    from app.models.portfolio import ResumeSection

    ids = (await application_payload(student, report_id))["confirmedMaterialIds"]
    async with factory() as session:
        session.add(ResumeSection(resume_version_id=UUID(ids[0]), section_type="experience",
                                  content="使用 Excel 分析数据", page_number=1))
        await session.commit()
    return {"jobId": job["id"], "requirementIds": [r["id"] for r in job["requirements"]],
            "resumeVersionId": ids[0], "projectVersionIds": [], "shareConsent": True,
            "confirmedMaterialIds": ids}


async def seed_legacy_consent(factory, application_id):
    """Model an existing v1 receipt for handoff and historical-round regressions only."""
    async with factory() as session:
        item = await session.get(Application, UUID(str(application_id)))
        assert item.consent_version == "application-team-v3"
        item.consent_version = "application-report-v1"
        item.report_snapshot = {k: v for k, v in item.report_snapshot.items() if k != "screening"}
        await session.commit()


async def submit_receipt(student, report_id, *, legacy_factory=None):
    response = await student.post(
        "/api/v1/applications", json=await application_payload(student, report_id)
    )
    assert response.status_code == 201, response.text
    data = response.json()["data"]
    if legacy_factory is not None:
        await seed_legacy_consent(legacy_factory, data["id"])
        saved = await student.get(f"/api/v1/applications/{data['id']}")
        assert saved.status_code == 200, saved.text
        return saved.json()["data"]
    return data
