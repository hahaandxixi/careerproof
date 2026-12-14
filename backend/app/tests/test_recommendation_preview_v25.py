"""Recommendation previews and historical plans. All inputs are synthetic."""

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest
from fastapi import APIRouter
from fastapi.openapi.utils import get_openapi

from app.schemas.analysis import CareerPlanResult, JobRecommendationRequest, JobRecommendationResult
from app.schemas.common import ApiResponse
from app.services import recommendations as service
from app.tests.test_recommendation_contract_v25 import _recommend


@pytest.mark.asyncio
@pytest.mark.parametrize("extra_requirement", [False, True])
@pytest.mark.parametrize("extra_citation", [False, True])
async def test_independent_preview_limits(monkeypatch, extra_requirement, extra_citation):
    rows = [
        ("supported", 4, True),
        ("partial", 5, True),
        ("supported", 3, True),
        ("partial" if extra_citation else "gap", 2, True),
        *(("gap", 1, True) for _ in range(8)),
    ]
    if extra_requirement:
        rows.append(("supported", 5, False))  # Counts for the job, never for this preview.
    result = await _recommend(monkeypatch, rows)
    (job,) = result["recommendations"]
    assert result["skippedProjectCount"] == 0
    assert job["requirementCount"] == 12 + extra_requirement
    assert job["supportedCount"] == 2 + extra_requirement
    assert job["partialCount"] == 1 + extra_citation
    assert job["claimedCount"] == 0
    assert len(job["requirements"]) == 12
    assert job["requirementsTruncated"] is extra_requirement
    assert job["evidenceTruncated"] is extra_citation
    assert {r["skill"] for r in job["requirements"]} == {"Python"}
    assert [e["requirementId"] for e in job["evidence"]] == [str(UUID(int=i)) for i in (2, 1, 3)]
    assert [r["requirementId"] for r in job["requirements"][:4]] == [
        str(UUID(int=i)) for i in (2, 1, 3, 4)
    ]
    assert job["requirements"][3]["ruleVerdict"] == rows[3][0]


@pytest.mark.asyncio
async def test_empty_preview_with_hidden_support_is_not_a_citation_overflow(monkeypatch):
    result = await _recommend(monkeypatch, [("gap", 1, True)] * 12 + [("partial", 5, False)])
    (job,) = result["recommendations"]
    assert job["requirementsTruncated"] is True
    assert job["evidenceTruncated"] is False
    assert job["evidence"] == []
    assert (job["supportedCount"], job["partialCount"], job["claimedCount"]) == (0, 1, 0)


@pytest.mark.asyncio
async def test_no_source_or_ineligible_sources_do_not_count_as_overflow(monkeypatch):
    invalid = [
        ("supported", 5, True, flag) for flag in ("no_source", "clue", "reference_file", "skipped")
    ]
    result = await _recommend(monkeypatch, invalid + [("gap", 1, True)])
    (job,) = result["recommendations"]
    assert result["skippedProjectCount"] == 1
    assert job["requirementsTruncated"] is False and job["evidenceTruncated"] is False
    assert job["evidence"] == []
    assert (job["supportedCount"], job["partialCount"], job["claimedCount"]) == (0, 0, 0)


@pytest.mark.asyncio
@pytest.mark.parametrize("with_job", [False, True])
async def test_empty_results_count_only_skipped_project_versions(monkeypatch, with_job):
    ready, skipped = UUID(int=2), UUID(int=3)
    snapshots = [
        dict(kind=kind, id=str(uid), title=kind, versionNumber=1, contentHash="synthetic")
        for kind, uid in (("resume", UUID(int=1)), ("project", ready))
    ]
    monkeypatch.setattr(
        service, "resolve_materials", AsyncMock(return_value=SimpleNamespace(snapshots=snapshots))
    )
    job = SimpleNamespace(
        id=UUID(int=4), title="工程师", company_name="甲", category="A",
        city="广州", employment_type="intern",
    )
    monkeypatch.setattr(
        service.JobRepository, "recommendation_candidates",
        AsyncMock(return_value=[job] if with_job else []),
    )
    result = await service.recommend_jobs(
        SimpleNamespace(scalars=AsyncMock(return_value=[])),
        JobRecommendationRequest(
            resume_version_id=UUID(int=1), project_version_ids=[ready, skipped]
        ),
        SimpleNamespace(),
    )
    assert result.recommendations == []
    assert result.skipped_project_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("explicit_null", [False, True])
async def test_legacy_unknowns_are_not_zero_false_or_inferred_from_array_size(
    monkeypatch, explicit_null,
):
    data = await _recommend(monkeypatch, [("supported", 1, True)] * 3)
    (job,) = data["recommendations"]
    for obj, field in [
        (data, "skippedProjectCount"), (job, "partialCount"), (job, "requirementsTruncated"),
        (job, "evidenceTruncated"),
        *((row, "requirementId") for row in job["requirements"] + job["evidence"]),
    ]:
        if explicit_null:
            obj[field] = None
        else:
            obj.pop(field, None)
    for schema in (JobRecommendationResult, CareerPlanResult):
        result = schema.model_validate(data)
        (saved,) = result.recommendations
        assert result.skipped_project_count is None
        assert saved.partial_count is None and saved.supported_count == 3
        assert saved.requirements_truncated is None and saved.evidence_truncated is None
        assert all(r.requirement_id is None for r in [*saved.requirements, *saved.evidence])
        assert len(saved.evidence) == 3


def test_recommendation_openapi_properties_match_response_schemas():
    router = APIRouter()
    for model in (JobRecommendationResult, CareerPlanResult):
        router.add_api_route("/" + model.__name__, lambda: None, response_model=ApiResponse[model])
    generated = get_openapi(title="test", version="test", routes=router.routes)
    contract = Path(__file__).resolve().parents[3] / "contracts/openapi-3.1.json"
    stored = json.loads(contract.read_bytes())["components"]["schemas"]
    for name, fields in {
        "JobRecommendationResult": ["skippedProjectCount"],
        "CareerPlanResult": ["skippedProjectCount"],
        "JobRecommendationView": ["partialCount", "requirementsTruncated", "evidenceTruncated"],
        "RecommendationRequirement": ["requirementId"],
        "RecommendationEvidence": ["requirementId"],
    }.items():
        response = generated["components"]["schemas"][name]
        for key in fields:
            assert stored[name]["properties"][key] == response["properties"][key]
            assert key not in stored[name].get("required", [])
