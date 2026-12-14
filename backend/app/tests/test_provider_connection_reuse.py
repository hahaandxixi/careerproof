"""Connection reuse must never leak across injected transports or event loops."""

from __future__ import annotations

import asyncio
import json
import threading
from dataclasses import replace

import httpx
import pytest

from app.agents import provider as provider_module
from app.agents.evidence_workflow import build_evidence_contexts, run_evidence_workflow
from app.agents.provider import DeepSeekProvider
from app.core.config import settings
from app.tests.test_ai_evidence_workflow import evidenced_result
from app.tests.test_report_input_budget import response


def deepseek(transport=None):
    return DeepSeekProvider(
        api_key="synthetic-not-real",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        max_attempts=1,
        transport=transport,
    )


def summary_handler():
    async def handler(_request):
        return httpx.Response(
            200,
            json={
                "model": "deepseek-flash",
                "choices": [{"message": {"content": json.dumps({"summary": "合成摘要"})}}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 3},
            },
        )

    return handler


@pytest.fixture
async def pooled_clients():
    before = dict(provider_module._SHARED_CLIENTS)
    yield
    for key, (client, _loop) in list(provider_module._SHARED_CLIENTS.items()):
        if key in before:
            continue
        provider_module._SHARED_CLIENTS.pop(key, None)
        if not client.is_closed:
            await client.aclose()


async def test_kept_alive_client_is_reused_within_one_event_loop(pooled_clients):
    instance = deepseek()
    first = instance._shared_client()

    assert instance._shared_client() is first
    assert deepseek()._shared_client() is first
    assert not first.is_closed


async def test_kept_alive_client_is_rebuilt_for_a_new_event_loop(pooled_clients):
    instance = deepseek()
    first = instance._shared_client()
    holder: dict[str, object] = {}

    def worker():
        async def grab():
            client = instance._shared_client()
            await client.aclose()
            return client

        holder["client"] = asyncio.run(grab())

    thread = threading.Thread(target=worker)
    thread.start()
    thread.join()

    second = holder["client"]
    assert second is not first
    # The current loop gets its own pool back, never the closed loop's sockets.
    assert instance._shared_client() is not second
    assert not first.is_closed


async def test_injected_transport_never_uses_the_shared_pool():
    before = dict(provider_module._SHARED_CLIENTS)
    instance = deepseek(httpx.MockTransport(summary_handler()))

    result = await instance.summarize_match(
        deterministic_summary="合成规则结果", job_title="合成岗位", candidate_name="不外发"
    )

    assert result.summary == "合成摘要"
    assert before == provider_module._SHARED_CLIENTS


async def test_report_without_retrieval_candidate_skips_the_planner_round(monkeypatch):
    result = evidenced_result()
    shown = result.items[0].evidence_list[0]
    # Only the already-shown source remains, so no round can add anything new.
    result = replace(result, items=[replace(result.items[0], evidence_list=[shown])])
    context = build_evidence_contexts(result)[0]
    calls: list[dict] = []

    def handler(request):
        body = json.loads(request.content)
        calls.append(body)
        assert "tools" not in body
        return response(context)

    instance = deepseek(httpx.MockTransport(handler))
    reserves: list[int] = []
    original_estimate = instance.estimate_evidence_input

    def counting_estimate(contexts):
        reserves.append(1)
        return original_estimate(contexts)

    instance.estimate_evidence_input = counting_estimate
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_provider", "deepseek")
    monkeypatch.setattr(settings, "ai_max_retrieval_calls", 2)
    monkeypatch.setattr(
        "app.agents.evidence_workflow.get_ai_provider", lambda: instance
    )

    outcome = await run_evidence_workflow(result)

    assert not outcome.fallback_used and outcome.analysis is not None
    assert len(calls) == outcome.request_count == 1
    assert outcome.tool_calls == ()
    assert reserves == []  # no prompt reservation for a planning round that cannot run
