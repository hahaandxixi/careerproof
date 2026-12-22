"""Tests for Task #4 retrieval summary exposure and guard interception auditing."""

from __future__ import annotations

import json
from uuid import uuid4

import httpx
import pytest

from app.agents.evidence_workflow import run_evidence_workflow
from app.agents.provider import DeepSeekProvider
from app.services.analysis import (
    _build_retrieval_summary,
    _derive_guard_audit,
    _normalize_retrieval_summary,
)
from app.tools.code_analyzer import CodeEvidence
from app.tools.matcher import MatchItemResult, MatchResult
from app.tools.semantic_retrieval import VERSION as SEMANTIC_VERSION


def test_build_retrieval_summary_honestly_distinguishes_all_modes_and_invalid_values():
    active = _build_retrieval_summary(
        [
            {"engine": "hybrid-lexical-v1", "candidateCount": 2},
            {
                "engine": SEMANTIC_VERSION,
                "status": "active",
                "semanticEmbedding": True,
                "windowCount": 4,
                "candidateCount": 1,
            },
        ],
        semantic_enabled=True,
        model_installed=True,
    )
    assert active["mode"] == "detector_lexical_semantic"
    assert active["windowCount"] == 4
    assert active["candidateCount"] == 1
    assert active["lexicalCandidateCount"] == 2

    # String "false" must NEVER look active.
    string_false = _build_retrieval_summary(
        [
            {
                "engine": SEMANTIC_VERSION,
                "status": "active",
                "semanticEmbedding": "false",
                "windowCount": 2,
            }
        ]
    )
    assert string_false["mode"] == "lexical_fallback"

    # Grounding error overrides ready state.
    failed = _build_retrieval_summary(
        [], semantic_enabled=True, model_installed=True, grounding_error=True
    )
    assert failed["mode"] == "grounding_failed"

    degraded = _build_retrieval_summary(
        [{"engine": SEMANTIC_VERSION, "status": "unavailable", "semanticEmbedding": False}],
        semantic_enabled=True,
        model_installed=False,
    )
    assert degraded["mode"] == "lexical_fallback"
    assert degraded["candidateCount"] == 0

    ready_no_docs = _build_retrieval_summary([], semantic_enabled=True, model_installed=True)
    assert ready_no_docs["mode"] == "detector_lexical_semantic_ready"

    disabled = _build_retrieval_summary([], semantic_enabled=False, model_installed=True)
    assert disabled["mode"] == "lexical_disabled"

    legacy = _build_retrieval_summary([], semantic_enabled=None, model_installed=None)
    assert legacy["mode"] == "lexical_only"

    # Non-numeric / null stored counts never crash report reads.
    malformed = _normalize_retrieval_summary(
        {
            "retrievalSummary": {
                "mode": "detector_lexical_semantic",
                "windowCount": None,
                "candidateCount": "bad",
                "lexicalCandidateCount": True,
            }
        }
    )
    assert malformed["windowCount"] is None
    assert malformed["candidateCount"] is None
    assert malformed["lexicalCandidateCount"] is None


def test_partial_guard_history_distinguishes_blocked_items_from_repairs():
    stored = {
        "mode": "ai_evidence", "fallbackUsed": True,
        "guardAudit": {"status": "repaired", "repaired": False, "interceptions": [
            {"action": "blocked_fallback", "requirementId": "sql", "reasonCode": "overclaim"},
        ]},
    }
    projected = _derive_guard_audit(stored, {"sql"})
    assert projected["status"] == "partial_fallback"
    assert not projected["repaired"] and projected["interceptionCount"] == 1
    assert stored["guardAudit"]["status"] == "repaired"
    assert _derive_guard_audit({"mode": "ai_evidence", "fallbackUsed": True})[
        "status"
    ] == "partial_fallback"
    assert _derive_guard_audit({**stored, "mode": "rules"})["status"] == "blocked_fallback"


def test_derive_guard_audit_strips_free_text_and_validates_requirement_ids():
    req_id = str(uuid4())
    stored = {
        "guardAudit": {
            "status": "repaired",
            "repaired": True,
            "interceptionCount": 2,
            "interceptions": [
                {
                    "requirementId": req_id,
                    "reasonCode": "overclaim",
                    "rejectedExcerpt": "SECRET_PASSWORD_123",
                    "reason": "raw prose with secret",
                    "action": "repaired",
                },
                {
                    "requirementId": "unrecognized-id",
                    "reasonCode": "vague_plan",
                    "action": "salvaged",
                },
            ],
        }
    }
    projected = _derive_guard_audit(stored, allowed_requirement_ids={req_id})
    assert projected["interceptionCount"] == 2
    serialized = json.dumps(projected)
    assert "SECRET_PASSWORD_123" not in serialized
    assert "rejectedExcerpt" not in serialized
    assert "raw prose" not in serialized
    assert projected["interceptions"][0] == {
        "requirementId": req_id,
        "reasonCode": "overclaim",
        "action": "repaired",
    }
    assert projected["interceptions"][1]["requirementId"] is None
    assert _derive_guard_audit({"mode": "ai_evidence", "repairUsed": False})["status"] == "passed"
    assert _derive_guard_audit({"mode": "rules", "fallbackUsed": True})["status"] == "fallback"
    assert _derive_guard_audit({"mode": "rules", "fallbackUsed": False})["status"] == "not_run"


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid_repair", [False, True])
async def test_workflow_captures_structured_guard_code_without_exposing_raw_secrets(invalid_repair):
    req_id = uuid4()
    ev = CodeEvidence(
        skill="Python",
        evidence_type="python_function",
        file_path="metrics.py",
        line_start=1,
        line_end=3,
        snippet="def total(xs):\n    return sum(xs)\n",
        strength="high",
        explanation="函数定义",
        content_hash="abc",
        context_complete=False,
    )
    item = MatchItemResult(
        requirement_id=req_id,
        requirement_title="实现 Python 数值汇总函数",
        skill="Python",
        weight=5,
        claimed=True,
        claim_text="熟悉 Python",
        evidence=ev,
        evidence_list=[ev],
        ai_confidence=None,
        rule_base_score=0.65,
        final_score=0.65,
        verdict="supported",
        explanation="找到函数定义",
        formula_version="v1",
    )
    result = MatchResult(
        overall_score=0.65,
        summary="找到实现",
        gaps=[],
        claimed_only=[],
        items=[item],
    )

    calls = {"count": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["count"] += 1
        if calls["count"] == 1:
            payload = {
                "summary": "材料展示了数值汇总函数片段。",
                "items": [
                    {
                        "requirement_id": str(req_id),
                        "explanation": "片段展示了 total(xs) 函数定义 (R1-E1)。",
                        "citation_ids": ["R1-E1"],
                        "information_gap": "测试和运行记录尚未提供。",
                        "suggestion": "运行 total(xs) 并保存输入输出。",
                        "task_plan": {
                            "deliverable": "证明候选人具备Python能力",
                            "steps": ["使用 secret_token_xyz_999 运行 total"],
                            "acceptance_checks": ["输出可复算"],
                        },
                        "confidence": 0.7,
                        "rating": {
                            "level": 1,
                            "reason": "展示函数相关线索。",
                            "criteria": [
                                {
                                    "criterion": "relevance",
                                    "supported": True,
                                    "citation_ids": ["R1-E1"],
                                    "reason": "相关实现线索。",
                                },
                                {
                                    "criterion": "operation",
                                    "supported": False,
                                    "citation_ids": [],
                                    "reason": "缺实质操作。",
                                },
                                {
                                    "criterion": "task",
                                    "supported": False,
                                    "citation_ids": [],
                                    "reason": "缺运行输出。",
                                },
                            ],
                        },
                    }
                ],
            }
        else:
            payload = {
                "summary": "材料展示了数值汇总函数片段。",
                "items": [
                    {
                        "requirement_id": str(req_id),
                        "explanation": "片段展示了 total(xs) 函数定义 (R1-E1)。",
                        "citation_ids": ["R1-E1"],
                        "information_gap": "测试和运行记录尚未提供。",
                        "suggestion": "运行 total(xs) 并保存输入输出。",
                        "task_plan": {
                            "deliverable": "total(xs) 函数输入输出与异常记录",
                            "steps": ["使用正常数组与空数组运行 total(xs) 并保存结果"],
                            "acceptance_checks": ["返回结果可人工复算"],
                        },
                        "confidence": 0.7,
                        "rating": {
                            "level": 1,
                            "reason": "存在相关线索，缺运行结果。",
                            "criteria": [
                                {
                                    "criterion": "relevance",
                                    "supported": True,
                                    "citation_ids": ["R1-E1"],
                                    "reason": "相关实现线索。",
                                },
                                {
                                    "criterion": "operation",
                                    "supported": False,
                                    "citation_ids": [],
                                    "reason": "缺实质操作。",
                                },
                                {
                                    "criterion": "task",
                                    "supported": False,
                                    "citation_ids": [],
                                    "reason": "缺运行输出。",
                                },
                            ],
                        },
                    }
                ],
            }
        if calls["count"] == 2 and invalid_repair:
            payload["items"][0]["citation_ids"] = ["R9-E9"]
        return httpx.Response(
            200,
            json={
                "model": "deepseek-flash",
                "choices": [{"message": {"content": json.dumps(payload, ensure_ascii=False)}}],
                "usage": {"prompt_tokens": 100, "completion_tokens": 80},
            },
        )

    provider = DeepSeekProvider(
        api_key="test-key",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=10.0,
        transport=httpx.MockTransport(handler),
    )
    outcome = await run_evidence_workflow(result, provider_override=provider)
    if invalid_repair:
        assert outcome.fallback_used and outcome.analysis is None
        assert [
            (i["phase"], i["requirementId"], i["reasonCode"])
            for i in outcome.guard_interceptions
        ] == [
            ("analysis", str(req_id), "overclaim"),
            ("repair", str(req_id), "citation_bound"),
        ]
        return
    assert outcome.repaired is True
    assert outcome.analysis is not None
    assert len(outcome.guard_interceptions) == 1
    row = outcome.guard_interceptions[0]
    assert row == {
        "phase": "analysis",
        "requirementId": str(req_id),
        "reasonCode": "overclaim",
        "action": "repaired",
    }
    assert "secret_token_xyz_999" not in json.dumps(row)
