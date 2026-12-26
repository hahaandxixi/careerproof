"""Account guide and independently scoped, optional rating drafts."""
from datetime import UTC, datetime, timedelta

from app.services import rating_comments
from app.tests.test_interview_receipts import live_invitation
from app.tests.test_interview_requests import API, _act_ok, _requests, _set_slot_start, _user_id


async def test_rating_tags_are_private_and_never_advance_the_round(jobs_db, tmp_path, monkeypatch):
    attempts = []

    def unavailable():
        attempts.append(True)
        raise TimeoutError()

    monkeypatch.setattr(rating_comments, "get_ai_provider", unavailable)
    async with live_invitation(jobs_db, tmp_path, monkeypatch) as c:
        path = f"{API}/applications/{c.aid}/rounds/1/rating-comment"
        body = dict(
            version=c.version, side="hr", tags=["表达清晰", "主动学习"], externalAiConsent=True
        )
        assert (await c.hr.post(path, json=body)).status_code == 409
        await _set_slot_start(c.factory, c.aid, datetime.now(UTC) - timedelta(minutes=2))
        finished = await _act_ok(c.tech, c.rid, c.version, "finish_interview")
        body["version"] = finished["version"]
        for actor in (c.tech, c.student):
            assert (await actor.post(path, json=body)).status_code == 403
        for bad in (
            dict(tags=["思路清晰"]),
            dict(tags=[]),
            dict(externalAiConsent=False),
            dict(note="个人记录"),
        ):
            assert (await c.hr.post(path, json={**body, **bad})).status_code == 422
        assert not attempts
        assert (await c.hr.post(path, json=body)).status_code == 503
        assert len(attempts) == 1
        original = (await _requests(c.hr))[0]
        assert original["version"] == body["version"] and not original["ratings"]["hr"]["note"]
        saved = await _act_ok(c.hr, c.rid, body["version"], "score", levels=["良好"] * 4,
                              ratingNote="本人填写", submit=True)
        body["version"] = saved["version"]
        assert (await c.hr.post(path, json=body)).status_code == 409
        assert len(attempts) == 1 and "本人填写" not in str(await _requests(c.tech))


async def test_guide_completion_is_scoped_to_authenticated_identity(jobs_db, tmp_path, monkeypatch):
    async with live_invitation(jobs_db, tmp_path, monkeypatch) as c:
        path = f"{API}/users/me/guide"
        scope = f"{await _user_id(c.hr)}:{c.job['enterpriseId']}:hr"
        assert (await c.hr.get(path)).json()["data"] is False
        assert (await c.tech.put(path, params={"scope": scope})).status_code == 409
        for _ in range(2):
            assert (await c.hr.put(path, params={"scope": scope})).json()["data"] is True
        assert (await c.hr.get(path)).json()["data"] is True
        for user in (c.tech, c.student):
            assert (await user.get(path)).json()["data"] is False
