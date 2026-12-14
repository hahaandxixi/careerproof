import asyncio
from uuid import uuid4

from sqlalchemy import select

from app.models.identity import User
from app.models.portfolio import ResumeVersion
from app.services.portfolio import PortfolioService
from app.tests.test_material_admission_postgres import _owner, pytestmark  # noqa: F401


async def test_same_resume_retry_and_concurrent_new_versions(matching_db):
    _, factory = matching_db
    user_id, _ = await _owner(factory)

    async def upload(resume_id, request_id, content):
        async with factory() as session:
            user = await session.get(User, user_id)
            return await PortfolioService(session).create_resume_upload(
                title="A", filename="cv.txt", mime_type="text/plain", current_user=user,
                content=content, resume_id=resume_id, request_id=request_id,
            )

    original = await upload(None, uuid4(), b"one")
    rid = original.resume_id
    key = uuid4()
    a, b = await asyncio.gather(upload(rid, key, b"two"), upload(rid, key, b"two"))
    assert a.task_id == b.task_id and a.version_id == b.version_id
    c, d = await asyncio.gather(upload(rid, uuid4(), b"third"), upload(rid, uuid4(), b"fourth"))
    assert c.version_id != d.version_id
    async with factory() as session:
        numbers = await session.scalars(
            select(ResumeVersion.version_number).where(ResumeVersion.resume_id == rid)
        )
        assert sorted(numbers) == [1, 2, 3, 4]

