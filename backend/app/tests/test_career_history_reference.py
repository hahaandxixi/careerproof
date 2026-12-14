from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid4

from httpx import ASGITransport, AsyncClient

from app.models.analysis import AnalysisTask
from app.models.enums import TaskStatus
from app.schemas.analysis import CareerPlanResult
from app.services.career_planning import PLAN_HISTORY_PAGE_SIZE
from app.tests.test_career_change_attribution import plan, result
from app.tests.test_real_matching import register


async def test_last_valid_plan_is_earlier_owned_rechecked_and_separate_from_comparison(matching_db):
    app, factory = matching_db
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        owner = UUID((await register(client, "owned@example.com", "student"))["id"])
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as other:
            stranger = UUID((await register(other, "other@example.com", "student"))["id"])
        start = datetime(2026, 10, 18, 12, 0, tzinfo=UTC)
        async with factory() as session:

            def seed(
                n,
                who=owner,
                *,
                valid=True,
                model="test-provider",
                invalid=False,
                previous=None,
                wrapper=None,
            ):
                ident = uuid4()
                data = CareerPlanResult.model_validate(
                    {
                        **result().model_dump(),
                        "planId": ident,
                        "previousPlanId": previous,
                        "aiStatus": "validated" if valid else "model_output_schema_invalid",
                        "aiPlan": plan() if valid else None,
                        "aiFallbackUsed": not valid,
                        "aiModel": model,
                    }
                ).model_dump(mode="json", by_alias=True)
                # Old data has no date or navigation fields.
                data.pop("planCreatedAt")
                data.pop("previousSuccessfulPlan")
                if invalid:
                    data["aiPlan"]["advice"][0]["citationIds"] = ["foreign"]
                when = start + timedelta(minutes=n)
                body = {"result": data}
                if wrapper:
                    body.update(
                        mode="async", resultId=str(ident), careerPlan={"sourcePlanId": None}
                    )
                session.add(
                    AnalysisTask(
                        id=ident,
                        created_by=who,
                        task_type="career_plan",
                        status=TaskStatus.COMPLETED,
                        created_at=when,
                        completed_at=when + timedelta(seconds=5),
                        input_snapshot=body,
                    )
                )
                return ident

            oldest = seed(-1, valid=False)
            good = seed(0)
            seed(1, model=None)
            seed(2, invalid=True)
            seed(3, wrapper=True)
            seed(4, stranger)
            prior = good
            for n in range(PLAN_HISTORY_PAGE_SIZE + 1):
                prior = seed(5 + n, valid=False, previous=prior)
            target = seed(10 + PLAN_HISTORY_PAGE_SIZE, valid=False, previous=prior)
            later = seed(11 + PLAN_HISTORY_PAGE_SIZE)
            await session.commit()

        async def read(link):
            response = await client.get("/api/v1/career-plans/" + str(link))
            assert response.status_code == 200
            return response.json()["data"]

        assert (await read("latest"))["planId"] == str(later)
        assert (await read(oldest))["previousSuccessfulPlan"] is None
        failed = await read(target)
        assert failed["previousPlanId"] == str(prior)
        assert failed["aiPlan"] is None and failed["aiFallbackUsed"] is True
        ref = failed["previousSuccessfulPlan"]
        assert ref["planId"] == str(good)
        assert datetime.fromisoformat(ref["createdAt"]) == start + timedelta(seconds=5)
        historical = await read(ref["planId"])
        assert historical["planCreatedAt"] == ref["createdAt"]
        assert historical["aiPlan"] and historical["previousSuccessfulPlan"] is None
