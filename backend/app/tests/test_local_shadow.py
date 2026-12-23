"""Only isolated matching_db fixtures. No remote API or GPU."""

import pytest
from httpx import ASGITransport, AsyncClient

from app.agents import local_shadow
from app.agents.contracts import AIRequirementAnalysis, EvidenceAnalysis, ModelUsage
from app.agents.evidence_workflow import EvidenceWorkflowOutcome, build_evidence_contexts
from app.services import analysis
from app.tests.test_real_matching import (
    create_job,
    match_report,
    register,
    upload_materials,
)
from app.tests.test_real_matching import (
    matching_db as matching_db,
)


@pytest.mark.asyncio
@pytest.mark.parametrize("consent", [True, False])
async def test_committed_report_remains_authoritative(matching_db, monkeypatch, consent):  # noqa: F811
    app, _factory = matching_db
    called = []

    async def simulate(result, **kwargs):
        contexts = build_evidence_contexts(result)
        ctx = contexts[0]
        reply = EvidenceAnalysis(
            summary="已核对课程项目片段。",
            model="synthetic-local-shadow",
            usage=ModelUsage(),
            items=[
                AIRequirementAnalysis(
                    requirement_id=ctx.requirement_id,
                    explanation="有可定位的代码。",
                    citation_ids=[ctx.evidence[0].citation_id],
                    confidence=0.8,
                )
            ],
        )
        return EvidenceWorkflowOutcome(contexts, reply, "deepseek", reply.model, False, None)

    def observe(workflow):
        called.append(local_shadow.build_requests(workflow))
        return False  # A full queue must not change the user-visible result.

    monkeypatch.setattr(analysis, "run_evidence_workflow", simulate)
    monkeypatch.setattr(analysis, "schedule_shadow", observe)
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as hr,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(hr, "local-shadow-owner@example.com")
        job = await create_job(hr)
        await register(student, "local-shadow-student@example.com", "student")
        resume, _, version = await upload_materials(student)
        report = await match_report(student, job, resume, version, externalAiConsent=consent)
    assert len(called) == int(consent)
    assert report["summary"] == "已核对课程项目片段。"
    assert report["aiModel"] == "synthetic-local-shadow"
    if consent:
        assert called[0] and called[0][0]["evidence"]


def test_shadow_is_opt_in(monkeypatch):
    monkeypatch.delenv("CAREERPROOF_EVIDENCE_V3", raising=False)
    assert local_shadow.schedule_shadow(None) is False
