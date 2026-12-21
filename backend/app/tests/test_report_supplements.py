"""A file may support more than one requirement without changing past reports."""

from uuid import uuid4

from httpx import ASGITransport, AsyncClient

from app.tests.test_evidence_growth import newer
from app.tests.test_real_matching import (
    create_job,
    match_report,
    matching_db,  # noqa: F401
    register,
    upload_materials,
)


async def test_owned_files_multiple_items_atomic_retry_and_privacy(matching_db):  # noqa: F811
    app, _ = matching_db
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as hr,
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as other,
    ):
        await register(hr, "supplement-hr@example.com")
        job = await create_job(hr, skills=("Python", "SQL", "pytest"))
        await register(owner, "supplement-owner@example.com", "student")
        await register(other, "supplement-other@example.com", "student")
        resume, project, original = await upload_materials(owner)
        report = await match_report(owner, job, resume, original)
        a, b, c = [item["requirementId"] for item in report["items"]]
        path = f"/api/v1/match-reports/{report['id']}"
        url = f"{path}/supplements"
        v2 = await newer(owner, project)
        _, _, separate = await upload_materials(owner, document="数据库执行记录")
        _, _, foreign = await upload_materials(other)
        v3 = separate["versionId"]
        files = [
            {"projectVersionId": v2, "requirementIds": [a, b, b]},
            {"projectVersionId": v3, "requirementIds": [b, c]},
        ]
        assert (await owner.get(url)).json()["data"] == []
        for client, status in ((hr, 403), (other, 404)):
            assert (await client.get(url)).status_code == status
            assert (await client.post(url, json={"files": files})).status_code == status
        for extra, status in (
            ({"projectVersionId": foreign["versionId"], "requirementIds": [a]}, 404),
            ({"projectVersionId": v2, "requirementIds": [str(uuid4())]}, 404),
            ({"projectVersionId": v2, "requirementIds": []}, 422),
        ):
            response = await owner.post(url, json={"files": [*files, extra]})
            assert response.status_code == status
            assert (await owner.get(url)).json()["data"] == []
        for _ in range(2):
            response = await owner.post(url, json={"files": files})
            assert response.status_code == 200, response.text
            saved = response.json()["data"]
            assert len(saved) == 2
            assert {r["projectVersionId"]: set(r["requirementIds"]) for r in saved} == {
                v2: {a, b}, v3: {b, c},
            }
            assert all(r["status"] == "completed" for r in saved)
            assert (await owner.get(url)).json()["data"] == saved
        after = (await owner.get(path)).json()["data"]
        assert after["materials"] == report["materials"]
        assert after["reviewRevision"] == report["reviewRevision"]
        assert after["items"] == report["items"]
