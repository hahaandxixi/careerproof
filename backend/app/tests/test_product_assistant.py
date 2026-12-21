"""In-process API and temporary SQLite. No real provider or business data."""

import json

import httpx
import pytest
from sqlalchemy import select

from app.agents.provider import DeepSeekProvider
from app.core.config import settings
from app.models.analysis import AiUsageLog, AnalysisTask
from app.models.enums import TaskStatus
from app.services import product_assistant
from app.tests.test_jobs_api import organization, register

URL = "/api/v1/assistant/answer"
QUESTION = {"question": "这个网站有什么用", "externalAiConsent": True}
ANSWER = "职证可以帮你找出目标岗位需要哪些证据。先选一个岗位，看看简历和项目能支持哪些要求。"


def mock_provider(monkeypatch, handler):
    monkeypatch.setattr(product_assistant, "get_ai_provider", lambda: DeepSeekProvider(
        api_key="offline-test", base_url="https://api.deepseek.com", model="deepseek-flash",
        timeout_seconds=2, transport=httpx.MockTransport(handler), max_attempts=1,
    ))


def completion(reply):
    return httpx.Response(200, json={
        "choices": [{"message": {"content": json.dumps(reply, ensure_ascii=False)}}],
        "usage": {"prompt_tokens": 37, "completion_tokens": 21},
    })


async def test_login_consent_private_context_and_daily_limit(jobs_db, monkeypatch):
    app, factory = jobs_db
    calls = []

    async def handler(request):
        calls.append(json.loads(request.content))
        return completion({"answer": ANSWER, "featureIds": ["purpose", "jobs"]})

    mock_provider(monkeypatch, handler)
    monkeypatch.setattr(settings, "ai_daily_report_limit", 1)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test",
    ) as client:
        assert (await client.post(URL, json=QUESTION)).status_code == 401
        user = await register(client, "private-owner@example.com", "student")
        for body in [
            {"question": "用途"}, {**QUESTION, "externalAiConsent": False},
            {**QUESTION, "externalAiConsent": 1}, {**QUESTION, "externalAiConsent": "true"},
            {**QUESTION, "question": "   "}, {**QUESTION, "question": "问" * 501},
            {**QUESTION, "reportId": "private"}, {**QUESTION, "history": []},
        ]:
            assert (await client.post(URL, json=body)).status_code == 422
        assert not calls

        question = "这个网站有什么用？ 13800138000 abc@example.com 姓名：小林 password=secret12"
        response = await client.post(URL, json={**QUESTION, "question": question})
        assert response.status_code == 200, response.text
        assert response.json()["data"] == {"answer": ANSWER}
        assert (await client.post(URL, json=QUESTION)).status_code == 429

    assert len(calls) == 1
    messages = calls[0]["messages"]
    assert [item["role"] for item in messages] == ["system", "user"]
    data = json.loads(messages[1]["content"])
    assert set(data) == {"question", "features"}
    assert data["features"] == product_assistant._FEATURES
    assert "这个网站有什么用" in data["question"]
    for private in (user["id"], "private-owner", "13800138000", "abc@", "小林", "secret12"):
        assert private not in str(messages)
    async with factory() as session:
        task = (await session.scalars(select(AnalysisTask))).one()
        usage = (await session.scalars(select(AiUsageLog))).one()
        assert str(task.created_by) == user["id"] and task.status == TaskStatus.COMPLETED
        assert task.input_snapshot == {"externalAiConsent": True}
        assert usage.analysis_task_id == task.id
        assert (usage.input_tokens, usage.output_tokens) == (37, 21)


async def test_unavailable_provider_and_rejected_output_never_return_local_answers(
    jobs_db, monkeypatch,
):
    app, factory = jobs_db
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test",
    ) as client:
        await register(client, "enterprise@example.com")
        assert (await client.post(URL, json=QUESTION)).status_code == 403
        await organization(client)
        # conftest sets the mock provider.
        assert (await client.post(URL, json=QUESTION)).status_code == 503
        monkeypatch.setattr(settings, "deepseek_api_key", None)
        monkeypatch.setattr(settings, "ai_external_enabled", True)
        monkeypatch.setattr(settings, "ai_provider", "deepseek")
        assert (await client.post(URL, json=QUESTION)).status_code == 503

        async def unavailable(request):
            raise httpx.ReadTimeout("private diagnostic")

        mock_provider(monkeypatch, unavailable)
        response = await client.post(URL, json=QUESTION)
        assert response.status_code == 503 and "private diagnostic" not in response.text

        async def missing_receipt(request):
            body = completion({"answer": ANSWER, "featureIds": ["purpose"]}).json()
            del body["usage"]
            return httpx.Response(200, json=body)

        mock_provider(monkeypatch, missing_receipt)
        assert (await client.post(URL, json=QUESTION)).status_code == 503

        async def unsafe(request):
            return completion({"answer": "我已读取你的简历", "featureIds": ["materials"]})

        mock_provider(monkeypatch, unsafe)
        response = await client.post(URL, json=QUESTION)
        assert response.status_code == 503 and "answer" not in response.json()["data"]
    async with factory() as session:
        assert (await session.scalars(select(AnalysisTask))).one().status == TaskStatus.FAILED
        assert (await session.scalars(select(AiUsageLog))).one().input_tokens == 37


@pytest.mark.parametrize("reply", [
    {"answer": ANSWER, "featureIds": ["fake"]},
    {"answer": ANSWER, "featureIds": []},
    {"answer": ANSWER, "featureIds": ["jobs", "jobs"]},
    {"answer": "https://example.org", "featureIds": ["purpose"]},
    {"answer": "打开 /jobs", "featureIds": ["jobs"]},
    {"answer": "你的报告显示缺少 SQL", "featureIds": ["reports"]},
    {"answer": "根据你的简历，你适合开发岗。", "featureIds": ["materials"]},
    {"answer": "我看过你的报告，建议重写。", "featureIds": ["reports"]},
    {"answer": "我已经帮你投递了。", "featureIds": ["apply"]},
    {"answer": "职" * 221, "featureIds": ["jobs"]},
    {"answer": ANSWER, "featureIds": ["jobs"], "url": "other"},
])
def test_reject_invalid_references_links_and_private_claims(reply):
    with pytest.raises(ValueError):
        product_assistant._validate(reply)


def test_product_instructions_may_refer_to_the_report_page():
    text = "你可以在「我的报告」查看你的材料来源，核对支持每项要求的项目证据。"
    assert product_assistant._validate({"answer": text, "featureIds": ["reports"]}) == text
