from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

from httpx import ASGITransport, AsyncClient

from app.agents.contracts import AIRequirementAnalysis, EvidenceAnalysis, ModelUsage
from app.agents.evidence_workflow import EvidenceWorkflowOutcome, build_evidence_contexts
from app.models.enums import TaskStatus
from app.services import analysis as analysis_service
from app.services.matching.preview import PREVIEW_EVENT, match_preview_items, read_match_preview
from app.tests.test_real_matching import create_job, register, upload_materials
from app.tests.test_real_matching import matching_db as matching_db
from app.tools.code_analyzer import CodeEvidence
from app.tools.matcher import MatchItemResult, MatchResult


async def test_submission_publishes_owned_versions_then_evidence_then_validated_interpretation(
    matching_db,  # noqa: F811
    monkeypatch,
):
    app, _factory = matching_db
    callbacks = []

    class DeferredRunner:
        def submit(self, _background_tasks, callback, *args):
            callbacks.append((callback, args))

    explanation = "函数有输入校验，运行结果还需要实际记录。"

    async def fake_workflow(result, **_kwargs):
        contexts = build_evidence_contexts(result)
        item = AIRequirementAnalysis(
            requirement_id=contexts[0].requirement_id,
            explanation=explanation,
            citation_ids=[contexts[0].evidence[0].citation_id],
            confidence=0.8,
        )
        return EvidenceWorkflowOutcome(
            contexts=contexts,
            analysis=EvidenceAnalysis(
                items=[item],
                summary=explanation,
                model="test",
                usage=ModelUsage(),
            ),
            provider="deepseek",
            model="test",
            fallback_used=False,
            fallback_reason=None,
        )

    monkeypatch.setattr(analysis_service, "run_evidence_workflow", fake_workflow)
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "job@example.com")
        job = await create_job(owner)
        await register(student, "student@example.com", "student")
        resume, _, project = await upload_materials(student)
        monkeypatch.setattr("app.api.v1.analysis.FastAPIBackgroundTaskRunner", DeferredRunner)
        response = await student.post(
            "/api/v1/matches",
            json={
                "jobId": job["id"],
                "resumeVersionId": resume["versionId"],
                "projectVersionIds": [project["versionId"]],
                "externalAiConsent": True,
            },
        )
        assert response.status_code == 202
        endpoint = "/api/v1/analysis-tasks/" + response.json()["data"]["taskId"]
        queued = (await student.get(endpoint)).json()["data"]["matchPreview"]
        assert [m["id"] for m in queued["materials"]] == [resume["versionId"], project["versionId"]]
        assert queued["jobTitle"] == job["title"] and queued["items"] == []
        views = {}
        original = analysis_service.update_task_progress

        async def observe(session, tid, token, *, progress, step):
            ok = await original(session, tid, token, progress=progress, step=step)
            if progress in {55, 85}:
                view = (await student.get(endpoint)).json()["data"]
                assert view["status"] == "running"
                assert (await owner.get(endpoint)).status_code == 404
                assert not any(s["eventType"] == PREVIEW_EVENT for s in view["steps"])
                views[progress] = view["matchPreview"]
            return ok

        monkeypatch.setattr(analysis_service, "update_task_progress", observe)
        callback, args = callbacks[0]
        await callback(*args)
        done = (await student.get(endpoint)).json()["data"]
        assert done["status"] == "completed", done["errorMessage"]
        assert done["matchPreview"] is None
        initial, validated = views[55]["items"][0], views[85]["items"][0]
        assert initial["evidenceList"] and initial["aiStatus"] == "pending"
        assert not initial["aiExplanation"] and not initial["aiCitationIds"]
        assert validated["aiStatus"] == "validated" and validated["aiExplanation"] == explanation
        source = next(
            e for e in validated["evidenceList"] if e["citationId"] in validated["aiCitationIds"]
        )
        assert source["projectVersionId"] == project["versionId"]
        report = (await student.get("/api/v1/match-reports/" + done["reportId"])).json()["data"]
        saved = next(
            e for e in report["items"][0]["evidenceList"] if e["citationId"] == source["citationId"]
        )
        for field in (
            "snippet",
            "filePath",
            "lineStart",
            "lineEnd",
            "projectFileId",
            "contentHash",
        ):
            assert source[field] == saved[field]
        assert report["items"][0]["aiExplanation"] == validated["aiExplanation"]


def test_preview_never_attributes_uncited_or_rejected_text_and_never_replays_other_attempts():
    req, version, file_id = uuid4(), uuid4(), uuid4()
    e = CodeEvidence(
        skill="Python",
        evidence_type="function",
        file_path="original.py",
        line_start=2,
        line_end=2,
        snippet="def compute(x):",
        strength="high",
        explanation="具名函数",
        content_hash="ab",
    )
    item = MatchItemResult(
        req, "代码实现", "Python", False, None, e, [e], "supported", None, 1, 1, 1, "可定位", "v1"
    )
    result = MatchResult(100, [item], [], [], "已检索")
    materials = SimpleNamespace(
        files=[{"path": e.file_path, "id": str(file_id), "versionId": str(version), "hash": "ab"}]
    )
    contexts = build_evidence_contexts(result)
    ai = AIRequirementAnalysis(
        requirement_id=str(req),
        explanation="不应显示的解释",
        citation_ids=["unknown"],
        confidence=0.8,
    )
    workflow = EvidenceWorkflowOutcome(
        contexts=contexts,
        analysis=EvidenceAnalysis(
            items=[ai],
            summary="测试",
            model="test",
            usage=ModelUsage(),
        ),
        provider="deepseek",
        model="test",
        fallback_used=False,
        fallback_reason=None,
    )
    for output in [
        workflow,
        replace(workflow, fallback_used=True),
        replace(workflow, provider="mock"),
    ]:
        preview = match_preview_items(result, materials, output, consent=True)[0]
        assert preview.ai_explanation is None and not preview.ai_citation_ids
    sensitive = replace(e, snippet='password = "private-example-value"')
    protected = replace(result, items=[replace(item, evidence_list=[sensitive])])
    assert not match_preview_items(protected, materials, None, consent=True)[0].evidence_list
    task = SimpleNamespace(
        task_type="job_match",
        created_by=uuid4(),
        status=TaskStatus.RUNNING,
        attempt=2,
        input_snapshot={
            "job": {"title": "测试"},
            "materials": [
                {
                    "kind": "project",
                    "id": str(version),
                    "title": "项目",
                    "versionNumber": 1,
                    "contentHash": "ab",
                }
            ],
        },
    )
    previous = SimpleNamespace(event_type=PREVIEW_EVENT, payload={"attempt": 1, "items": ["stale"]})
    assert read_match_preview(task, [previous], task.created_by).items == []
    assert read_match_preview(task, [previous], uuid4()) is None
