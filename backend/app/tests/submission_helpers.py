"""Student reads the current report before explicitly consenting in API tests."""

from uuid import UUID

from app.models.recruitment import Application


async def application_payload(student, report_id, *, share_consent=True):
    response = await student.get(f"/api/v1/match-reports/{report_id}")
    assert response.status_code == 200, response.text
    report = response.json()["data"]
    return {
        "reportId": str(report_id),
        "shareConsent": share_consent,
        "includeHr": True,
        "expectedReviewRevision": report["reviewRevision"],
    }


async def seed_legacy_consent(factory, application_id):
    """Model an existing v1 receipt for handoff and historical-round regressions only."""
    async with factory() as session:
        item = await session.get(Application, UUID(str(application_id)))
        assert item.consent_version == "application-team-v3"
        item.consent_version = "application-report-v1"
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
