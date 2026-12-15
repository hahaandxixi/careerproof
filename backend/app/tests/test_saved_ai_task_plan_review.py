"""Fixed synthetic model replies through the actual workflow and disposable SQLite reports."""

import copy
import io
import json
import zipfile
from uuid import UUID, uuid4

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select

from app.agents.evidence_workflow import run_evidence_workflow
from app.core.config import settings
from app.models.analysis import MatchItem, MatchReport
from app.models.evidence_growth import EvidenceGrowthTask
from app.schemas.analysis import CareerTaskPlan
from app.services.report_comparison import task_plan_warning, usable_advice
from app.services.report_presentation import project_report_item
from app.services.task_plan_review import reread_ai_task_plan_warning
from app.tests.test_directed_retrieval import enable_offline_planner
from app.tests.test_evidence_growth import plan as growth_plan
from app.tests.test_jobs_api import organization, register
from app.tests.test_real_matching import match_report, upload_materials
from app.tests.test_report_comparison import evidence
from app.tests.test_task_plan_boundary_fallback import BoundaryPlanProvider
from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.evidence_context import enrich_evidence
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.resume_parser import parse_resume
from evals.run_plan_guard_holdout import HOLDOUT_SUITE, V1_INPUT, V1_REVIEW

CASES = {row["id"]: row for row in json.loads(V1_INPUT.read_bytes())["cases"]}
REVIEW = {row["caseId"]: row["scores"] for row in json.loads(V1_REVIEW.read_bytes())["cases"]}
HOLDOUT = json.loads(HOLDOUT_SUITE.read_bytes())["cases"]


@pytest.fixture(autouse=True)
def isolate_storage_and_provider(monkeypatch):
    # matching_db must always create a temporary SQLite fixture, including on CI.
    monkeypatch.delenv("CAREERPROOF_TEST_DATABASE_URL", raising=False)
    monkeypatch.setattr(settings, "semantic_retrieval_enabled", False)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", True)
    monkeypatch.setattr(settings, "ai_skip_when_no_evidence", True)


def fixed_plan(case_id):
    draft = CASES[case_id]["draft"]
    return {
        "deliverable": draft["deliverable"],
        "steps": draft["steps"],
        "acceptance_checks": draft["acceptanceChecks"],
    }


@pytest.mark.parametrize("case", HOLDOUT, ids=lambda case: case["id"])
def test_reread_rejects_defective_plans_and_preserves_independent_alternatives(case):
    sources = [evidence(snippet=text) for text in case["personalSourceTexts"]]
    for name in ("badDraft", "goodDraft"):
        plan = CareerTaskPlan.model_validate(case[name])
        warning = reread_ai_task_plan_warning(
            plan, requirement_title=case["requirementTitle"], evidence_list=sources,
        )
        assert bool(warning) is (name == "badDraft")
        assert plan.model_dump(by_alias=True) == case[name]


def test_only_personal_frozen_sources_establish_whether_history_is_attributable():
    row = CASES["09fb4e82f3"]
    title = row["requirement"]["title"]
    plan = CareerTaskPlan.model_validate(row["draft"])
    reference = evidence(snippet=row["personalFiles"][0]["content"], provenance="reference")
    resolved = evidence(snippet="此前共用账号，历史记录无法区分作者，现已改用个人账号")
    assert reread_ai_task_plan_warning(
        plan, requirement_title=title, evidence_list=[reference, resolved],
    ) is None
    missing = reread_ai_task_plan_warning(
        plan, requirement_title=title, evidence_list=[reference],
    )
    assert "缺少" in missing and "共用账号" not in missing
    personal = evidence(snippet=reference.snippet)
    warning = reread_ai_task_plan_warning(
        plan, requirement_title=title, evidence_list=[personal],
    )
    assert warning and warning != missing and reference.snippet not in warning
    # Old snapshots with just a primary reference must not be mistaken for empty ones.
    saved = MatchItem(
        requirement_id=uuid4(), verdict="partial", weight=5, rule_base_score=0, final_score=0,
        explanation="合成记录", formula_version="fixture", evidence_snapshot={
            "requirementTitle": title, "skill": "Python", "evidence": resolved.model_dump(),
            "ai": {"status": "validated", "taskPlan": row["draft"]},
        },
    )
    projected = project_report_item(saved)
    assert projected.ai_task_plan_warning is None and task_plan_warning(projected) is None
    assert projected.evidence == resolved and not projected.evidence_list


@pytest.mark.parametrize("step", [
    "说明无法从版本历史筛出本人署名的提交，改为提交书面分工确认",
    "独立账号提交新模块后整理具名提交清单",
])
def test_missing_snippets_do_not_invalidate_future_or_alternative_proof(step):
    plan = CareerTaskPlan(
        deliverable="模块分工核对记录", steps=[step], acceptance_checks=["核验前保持待确认"],
    )
    assert reread_ai_task_plan_warning(
        plan, requirement_title="说明模块分工", evidence_list=[],
    ) is None


def test_absent_plan_is_normal_but_a_blank_step_is_unusable():
    assert reread_ai_task_plan_warning(None, requirement_title="", evidence_list=[]) is None
    plan = CareerTaskPlan(deliverable="核对记录", steps=[" "], acceptance_checks=["附输入输出"])
    assert "格式无效" in reread_ai_task_plan_warning(plan, requirement_title="", evidence_list=[])


@pytest.mark.parametrize("case_id", CASES)
async def test_original_drafts_on_generation_and_legacy_reread(case_id):
    row = CASES[case_id]
    passed_review = all(value == 2 for value in REVIEW[case_id].values())
    req = RequirementInput(id=uuid4(), **row["requirement"])
    own = [ProjectFileSnapshot(**source) for source in row["personalFiles"]]
    references = [ProjectFileSnapshot(**source) for source in row["referenceFiles"]]
    result = enrich_evidence(
        match_candidate([req], parse_resume(row["resume"]), own, reference_files=references),
        [*own, *references],
    )
    provider = BoundaryPlanProvider([fixed_plan(case_id)])
    outcome = await run_evidence_workflow(result, provider_override=provider)
    if passed_review:
        assert provider.calls == 1 and not outcome.fallback_used
        assert outcome.analysis.items[0].task_plan.model_dump() == fixed_plan(case_id)
    elif case_id == "09fb4e82f3":
        # No selected evidence here. Do not misreport this as a model rejection.
        assert not outcome.contexts[0].evidence and outcome.skipped_reason == "no_evidence"
        assert provider.calls == 0 and outcome.analysis is None
    else:
        assert provider.calls == 2 and provider.feedback[1]
        assert outcome.failure_stage == "repair" and outcome.fallback_used
        assert outcome.analysis is None

    # Independently simulate a pre-guard snapshot. No write of a rejected model reply.
    sources = [
        {
            **source.model_dump(), "skill": req.skill, "explanation": "待核对",
            "content_hash": next(
                original.content_hash for original in result.items[0].evidence_list
                if original.file_path == source.file_path
                and original.provenance == source.provenance
            ),
        }
        for source in outcome.contexts[0].evidence
    ]
    snapshot = {
        "skill": req.skill, "requirementTitle": req.title, "evidenceList": sources,
        "ai": {"status": "validated", "suggestion": "复核后补充记录", "taskPlan": row["draft"]},
    }
    original = copy.deepcopy(snapshot)
    saved = MatchItem(
        requirement_id=req.id, verdict=result.items[0].verdict, weight=req.weight,
        rule_base_score=0, final_score=0, explanation="待核对", formula_version="fixture",
        evidence_snapshot=snapshot,
    )
    projected = project_report_item(saved)
    assert saved.evidence_snapshot == original
    assert projected.ai_task_plan.model_dump(by_alias=True) == row["draft"]
    assert (projected.ai_task_plan_warning is None) is passed_review
    # Fixed growth snapshots may predate the warning field altogether.
    legacy = projected.model_copy(update={"ai_task_plan_warning": None})
    warning = task_plan_warning(legacy)
    assert warning == projected.ai_task_plan_warning
    suggestion, plan = usable_advice(legacy, warning)
    assert suggestion == "复核后补充记录"
    assert (plan is not None) is passed_review


@pytest.mark.parametrize("repair_valid", [False, True])
async def test_real_match_request_repair_save_and_reread(matching_db, monkeypatch, repair_valid):
    app, factory = matching_db
    good_id, bad_id = "37882b616f", "b294018f1c"
    provider = BoundaryPlanProvider([
        fixed_plan(bad_id), fixed_plan(good_id if repair_valid else bad_id),
    ])
    enable_offline_planner(monkeypatch, provider)
    transport = ASGITransport(app=app)
    async with (
        AsyncClient(transport=transport, base_url="http://test") as owner,
        AsyncClient(transport=transport, base_url="http://test") as student,
    ):
        await register(owner, "fixture-owner@example.com")
        org = await organization(owner)
        row = CASES[good_id]
        requirement = row["requirement"]
        job = await owner.post("/api/v1/jobs", json={
            "enterpriseId": org["id"], "companyName": org["name"], "title": "离线计划核对",
            "status": "published", "requirements": [{
                "rawText": requirement["title"], "skillName": requirement["skill"],
                "weight": requirement["weight"],
            }],
        })
        assert job.status_code == 201
        await register(student, "fixture-applicant@example.com", "student")
        with io.BytesIO() as payload:
            with zipfile.ZipFile(payload, "w") as archive:
                for source in row["personalFiles"]:
                    archive.writestr(source["path"], source["content"])
            resume, _, version = await upload_materials(student, source_zip=payload.getvalue())
        report = await match_report(
            student, job.json()["data"], resume, version, externalAiConsent=True,
        )
        assert provider.calls == 2 and "too vague" in provider.feedback[1]
        expected = row["draft"] if repair_valid else None
        item = report["items"][0]
        assert item["aiStatus"] == ("validated" if repair_valid else "fallback")
        assert item["aiTaskPlan"] == expected and item["aiTaskPlanWarning"] is None
        assert report["aiFallbackUsed"] is not repair_valid
        assert item["evidenceList"] and "return sum" in item["evidenceList"][0]["snippet"]
        async with factory() as session:
            report_id = UUID(report["id"])
            saved = await session.scalar(select(MatchItem).where(MatchItem.report_id == report_id))
            stored = await session.get(MatchReport, report_id)
            assert stored.analysis_metadata["repairUsed"] is repair_valid
            assert saved.evidence_snapshot["ai"]["taskPlan"] == expected
            assert CASES[bad_id]["draft"]["deliverable"] not in str(saved.evidence_snapshot)
        reopened = await student.get(f"/api/v1/match-reports/{report_id}")
        assert reopened.status_code == 200 and reopened.json()["data"] == report
        if repair_valid:
            await check_legacy_report_and_frozen_growth(
                student, factory, report, CASES[bad_id]["draft"],
            )
        assert provider.calls == 2


async def check_legacy_report_and_frozen_growth(student, factory, report, legacy_draft):
    # Seed a pre-guard report only in this test's disposable SQLite database.
    report_id = UUID(report["id"])
    async with factory() as session:
        item = await session.scalar(select(MatchItem).where(MatchItem.report_id == report_id))
        old_snapshot = copy.deepcopy(item.evidence_snapshot)
        old_snapshot["ai"]["taskPlan"] = legacy_draft
        item.evidence_snapshot = old_snapshot
        await session.commit()

    url = f"/api/v1/match-reports/{report_id}"
    response = await student.get(url)
    assert response.status_code == 200
    legacy = response.json()["data"]
    warning = legacy["items"][0]["aiTaskPlanWarning"]
    assert warning
    expected = copy.deepcopy(report)
    expected["items"][0].update(aiTaskPlan=legacy_draft, aiTaskPlanWarning=warning)
    assert legacy == expected

    submitted = growth_plan(report)
    created = await student.post(url + "/growth-tasks", json=submitted)
    assert created.status_code == 201
    task_id = UUID(created.json()["data"]["id"])
    async with factory() as session:
        task = await session.get(EvidenceGrowthTask, task_id)
        old_base = copy.deepcopy(task.base_snapshot)
        # A growth task saved before warning fields existed must also be reviewed.
        old_base["report"]["items"][0].pop("aiTaskPlanWarning")
        task.base_snapshot = old_base
        await session.commit()
    reread = await student.get(f"/api/v1/growth-tasks/{task_id}")
    assert reread.status_code == 200
    task_view = reread.json()["data"]
    assert task_view["taskPlanWarning"] == warning
    assert task_view["actionNeedsRecheck"] and task_view["taskPlanNeedsRecheck"]
    assert task_view["plan"] == submitted
    async with factory() as session:
        task = await session.get(EvidenceGrowthTask, task_id)
        item = await session.scalar(select(MatchItem).where(MatchItem.report_id == report_id))
        assert task.base_snapshot == old_base
        assert item.evidence_snapshot == old_snapshot
