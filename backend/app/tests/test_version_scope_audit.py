from uuid import uuid4

from httpx import ASGITransport, AsyncClient

from app.tests.test_portfolio_api import register


async def test_versions_never_cross_same_named_resumes_or_users(student, app_database):
    new = "/api/v1/resumes"

    async def upload(api, url, text, key):
        return await api.post(
            url,
            data={"title": "后端简历", "requestId": key},
            files={"file": ("test.txt", text.encode(), "text/plain")},
        )

    key1 = str(uuid4())
    first = (await upload(student, new, "Python", key1)).json()["data"]
    other = (await upload(student, new, "Python", str(uuid4()))).json()["data"]
    assert first["resumeId"] != other["resumeId"]

    def path(item):
        return f"{new}/{item['resumeId']}/versions"

    version = path(first)
    async with AsyncClient(
        transport=ASGITransport(app=app_database), base_url="http://test"
    ) as outside:
        await register(outside, "outsider@example.com")
        assert (await upload(outside, version, "wrong", str(uuid4()))).status_code in (403, 404)
    key2 = str(uuid4())
    second = await upload(student, version, "Redis", key2)
    assert second.status_code == 202, second.text
    data = second.json()["data"]
    assert data["resumeId"] == first["resumeId"] and data["versionId"] != first["versionId"]
    third = await upload(student, version, "SQL", str(uuid4()))
    assert third.status_code == 202
    assert (await upload(student, version, "changed", key2)).status_code == 409
    assert (await upload(student, version, "Redis", key2)).json()["data"]["taskId"] == data[
        "taskId"
    ]
    assert (await upload(student, new, "Python", key1)).json()["data"]["versionId"] == first[
        "versionId"
    ]
    assert [i["versionNumber"] for i in (await student.get(version)).json()["data"]] == [3, 2, 1]
    assert [i["versionNumber"] for i in (await student.get(path(other))).json()["data"]] == [1]
    assert (
        await student.patch(
            f"/api/v1/materials/resume/{first['resumeId']}/archive", json={"archived": True}
        )
    ).status_code == 200
    assert (await upload(student, version, "new", str(uuid4()))).status_code in (403, 404, 409)
