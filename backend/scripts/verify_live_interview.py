"""Explicit, billable CareerProof check using only fictional data.

From backend: python -m pytest -q -s scripts/verify_live_interview.py
Kept outside automatic test discovery so CI cannot spend a developer's quota.
"""

from uuid import UUID

from sqlalchemy import select

from app.agents.provider import DeepSeekProvider, get_ai_provider
from app.core.config import settings
from app.models.analysis import AiUsageLog
from app.models.portfolio import InterviewAnswer
from app.tests import test_jobs_api as jobs
from app.tests.test_interview_practice import PYTEST_ITEM, client_for, open_session, seed

jobs_db = jobs.jobs_db


async def test_real_question_feedback_and_readback(jobs_db):
    assert settings.ai_external_enabled, "站点未允许外部 AI 调用"
    assert isinstance(get_ai_provider(), DeepSeekProvider), "需要本机已配置的 DeepSeek"
    app, factory = jobs_db
    async with await client_for(app, factory) as student:
        user = await jobs.register(student, "practice-live@example.com", "student")
        report_id, requirement_id, _ = await seed(
            factory, user["id"], item_snapshot=PYTEST_ITEM, skill="pytest", verdict="supported"
        )
        session = await open_session(student, report_id, requirement_id)
        path = f"/api/v1/interview-sessions/{session['id']}"
        started = await student.post(f"{path}/start", json={"externalAiConsent": True})
        started.raise_for_status()
        first = started.json()["data"]
        await verify_usage(factory, "首问", first["questionTask"])
        assert first["turns"][0]["question"]
        answer = (
            "现有断言只检查字符串两侧去空格。我会用 pytest.mark.parametrize 补空列表、"
            "空白字符串和混合列表。先约定只去掉两侧空格并保留空串，"
            "例如输入 [' a ', ' ', 'b'] 应返回 ['a', '', 'b']。"
            "如果约定不接收 None，就用 pytest.raises(TypeError) 验证。"
        )
        response = await student.post(
            f"{path}/turns/0/answers",
            json={"answerText": answer, "clientToken": "live-practice-001"},
        )
        response.raise_for_status()
        turn = response.json()["data"]["turns"][0]
        await verify_usage(factory, "点评", turn["feedbackTask"])
        assert turn["state"] == "feedback" and turn["feedback"]
        assert turn["answerText"] == answer
        async with factory() as db:
            row = await db.scalar(
                select(InterviewAnswer).where(
                    InterviewAnswer.session_id == UUID(session["id"]),
                    InterviewAnswer.turn_index == 0,
                )
            )
            assert row and row.feedback and row.ai_model == settings.deepseek_model
        saved = await student.get(path)
        saved.raise_for_status()
        assert saved.json()["data"]["turns"][0] == turn


async def verify_usage(factory, stage, task):
    async with factory() as db:
        log = await db.scalar(
            select(AiUsageLog).where(AiUsageLog.analysis_task_id == UUID(task["id"]))
        )
        if log:
            print(
                f"{stage} {log.model} 输入 {log.input_tokens}，输出 {log.output_tokens}，"
                f"命中缓存 {log.cache_hit_tokens}，耗时 {log.latency_ms} ms"
            )
        assert task["status"] == "completed", (stage, task["status"], task.get("errorMessage"))
        assert log and log.unit_price_snapshot["provider"] == "deepseek", stage
        assert log.model == settings.deepseek_model and log.input_tokens and log.output_tokens
