"""Recommendation contract tests with inert fixtures, no DB, files or model."""

from types import SimpleNamespace
from unittest.mock import AsyncMock
from uuid import UUID

import pytest

from app.schemas.analysis import CareerPlanResult, JobRecommendationRequest
from app.services import recommendations as service
from app.services.matching_materials import MatchMaterials
from app.tools.code_analyzer import CodeEvidence
from app.tools.matcher import MatchItemResult

JOB_ID = UUID(int=500)
VERSION_ID = UUID(int=600)
FILE_ID = UUID(int=700)


def test_major_reason_names_account_and_keeps_one_signal():
    job = SimpleNamespace(title="数据分析师", city="广州")
    fit, reasons = service._fit(job, "", "", "数据科学与大数据技术", [])
    assert fit == (0, 1)
    assert reasons == ["账号专业「数据科学与大数据技术」与岗位相关"]
    assert service._fit(job, "", "", None, []) == ((0, 0), [])


async def _recommend(monkeypatch, rows):
    """Use intentionally identical skill labels and shuffled match output."""
    job = SimpleNamespace(
        id=JOB_ID,
        version=1,
        title="软件工程师",
        company_name="云栈科技",
        category="software",
        city="广州",
        employment_type="intern",
    )
    requirements, items, files, snapshots, versions = [], [], [], [], []
    for n, (verdict, weight, required, *flags) in enumerate(rows, start=1):
        requirement_id = UUID(int=n)
        version_id = UUID(int=VERSION_ID.int + n)
        file_id = UUID(int=FILE_ID.int + n)
        path = f"{version_id}/service.py"
        text = f"岗位要求 {n}" + ("。" if n == 5 else "")
        requirements.append(
            SimpleNamespace(
                id=requirement_id,
                job_id=JOB_ID,
                raw_text=text,
                weight=weight,
                skill_name="Python",
                is_required=required,
            )
        )
        if verdict == "missing":
            continue
        source = None
        if verdict in {"supported", "partial"} and "no_source" not in flags:
            versions.append(version_id)
            if "skipped" not in flags:
                snapshots.append(
                    dict(
                        kind="project",
                        id=str(version_id),
                        title="预约服务",
                        versionNumber=n,
                        contentHash=f"package-{n}",
                        materialRole="reference" if "reference_version" in flags else "portfolio",
                    )
                )
            files.append(
                dict(
                    path=path,
                    id=str(file_id),
                    versionId=str(version_id),
                    materialRole="reference" if "reference_file" in flags else "portfolio",
                )
            )
            source = CodeEvidence(
                skill="Python",
                evidence_type="retrieved_context" if "clue" in flags else "python_code",
                file_path=path,
                line_start=n,
                line_end=n + 1,
                snippet=f"record {n}",
                explanation=text,
                strength="medium" if verdict == "partial" else "high",
                content_hash=f"hash-{n}",
                provenance="reference" if "reference_source" in flags else "portfolio",
            )
        score = {"supported": 0.65, "partial": 0.4, "claimed_only": 0.1}.get(verdict, 0.0)
        items.append(
            MatchItemResult(
                requirement_id=requirement_id,
                requirement_title=text,
                skill="Python",
                claimed=verdict == "claimed_only",
                claim_text=None,
                evidence=source,
                evidence_list=[source] if source else [],
                verdict=verdict,
                ai_confidence=None,
                rule_base_score=score,
                weight=weight,
                final_score=score * 100,
                explanation=text,
                formula_version="evidence-v4",
            )
        )

    materials = MatchMaterials("", files, snapshots)
    monkeypatch.setattr(service, "resolve_materials", AsyncMock(return_value=materials))
    monkeypatch.setattr(
        service.JobRepository, "recommendation_candidates", AsyncMock(return_value=[job])
    )
    monkeypatch.setattr(
        service,
        "run_isolated",
        AsyncMock(return_value=(SimpleNamespace(items=items[::-1]), snapshots)),
    )
    result = await service.recommend_jobs(
        SimpleNamespace(
            scalars=AsyncMock(return_value=requirements),
            execute=AsyncMock(return_value=[(job.id, job.version)]),
        ),
        JobRecommendationRequest(resume_version_id=UUID(int=1), project_version_ids=versions),
        SimpleNamespace(),
    )
    return result.model_dump(mode="json", by_alias=True)


@pytest.mark.asyncio
async def test_ordered_requirement_ids_survive_same_skill_and_two_independent_caps(monkeypatch):
    result = await _recommend(
        monkeypatch,
        [
            ("supported", 1, False),  # Not in the top twelve, even though eligible for scoring.
            ("supported", 4, True),
            ("partial", 5, True),
            ("supported", 4, True),
            ("supported", 2, True),
            ("claimed_only", 3, True),
            ("unsupported", 5, True),
            *(("gap", 2, True) for _ in range(6)),
        ],
    )
    (job,) = result["recommendations"]
    assert (job["requirementCount"], job["assessedCount"]) == (13, 12)
    assert (job["supportedCount"], job["partialCount"], job["claimedCount"]) == (4, 1, 1)
    requirements = job["requirements"]
    assert len(requirements) == 12
    ids = [r["requirementId"] for r in requirements]
    assert ids[:4] == [str(UUID(int=n)) for n in (3, 7, 2, 4)]
    assert str(UUID(int=1)) not in ids
    assert [e["requirementId"] for e in job["evidence"]] == [ids[0], ids[2], ids[3]]
    for index, (citation, n) in enumerate(zip(job["evidence"], (3, 2, 4), strict=True), 1):
        assert citation["citationId"] == f"J1-E{index}"
        assert citation["projectFileId"] == str(UUID(int=FILE_ID.int + n))
        assert citation["projectVersionId"] == str(UUID(int=VERSION_ID.int + n))
        assert citation["filePath"] == f"{citation['projectVersionId']}/service.py"
        assert (citation["lineStart"], citation["lineEnd"]) == (n, n + 1)
        assert citation["contentHash"] == f"hash-{n}"
    assert job["evidence"][0]["strength"] == "medium"


@pytest.mark.asyncio
async def test_hidden_requirement_cannot_fill_a_spare_citation_slot(monkeypatch):
    result = await _recommend(
        monkeypatch,
        [
            ("supported", 5, False),
            ("partial", 2, True),
            *(("gap", 1, True) for _ in range(11)),
        ],
    )
    (job,) = result["recommendations"]
    assert [e["requirementId"] for e in job["evidence"]] == [str(UUID(int=2))]
    assert job["requirementCount"] == 13


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("verdicts", "priority"),
    [
        (["partial", "partial"], "medium"),
        (["supported", "partial"], "medium"),  # weighted score > 70, only one full match
        (["supported", "supported"], "high"),
    ],
)
async def test_partial_retains_weight_and_citation_but_not_full_support(
    monkeypatch,
    verdicts,
    priority,
):
    result = await _recommend(monkeypatch, [(v, 5, True) for v in verdicts])
    (job,) = result["recommendations"]
    assert job["priority"] == priority
    assert job["supportedCount"] == verdicts.count("supported")
    assert job["partialCount"] == verdicts.count("partial")
    assert len(job["evidence"]) == 2
    assert len(job["gaps"]) == verdicts.count("partial")


@pytest.mark.asyncio
async def test_invalid_primary_evidence_cannot_raise_counts_or_claim_a_slot(monkeypatch):
    flags = [
        "reference_version",
        "reference_file",
        "reference_source",
        "clue",
        "skipped",
        "no_source",
    ]
    result = await _recommend(
        monkeypatch,
        [
            *(("supported", 5, True, flag) for flag in flags),
            ("missing", 5, True),
            ("partial", 4, True),
        ],
    )
    (job,) = result["recommendations"]
    assert job["requirementCount"] == 8
    assert (job["assessedCount"], job["supportedCount"], job["partialCount"]) == (1, 0, 1)
    assert result["skippedProjectCount"] == 1
    assert [r["ruleVerdict"] for r in job["requirements"]] == ["not_evaluated"] * 7 + ["partial"]
    assert [e["citationId"] for e in job["evidence"]] == ["J1-E1"]
    assert job["evidence"][0]["requirementId"] == str(UUID(int=8))


@pytest.mark.asyncio
async def test_saved_plan_without_requirement_ids_or_partial_count_is_not_relabelled(monkeypatch):
    result = await _recommend(monkeypatch, [("partial", 5, True)])
    (job,) = result["recommendations"]
    job["supportedCount"] = job.pop("partialCount")
    del job["evidence"][0]["requirementId"]
    del job["requirements"][0]["requirementId"]
    saved = CareerPlanResult.model_validate(result).recommendations[0]
    assert saved.supported_count == 1 and saved.partial_count is None
    assert saved.requirements[0].requirement_id is None
    assert saved.evidence[0].requirement_id is None
    assert saved.evidence[0].citation_id == "J1-E1"


@pytest.mark.asyncio
async def test_partial_items_cannot_hide_all_unsubstantiated_requirements(monkeypatch):
    result = await _recommend(
        monkeypatch, [("partial", 5, True)] * 3 + [("gap", 1, True), ("claimed_only", 1, True)]
    )
    (job,) = result["recommendations"]
    assert job["gaps"] == [
        "岗位要求 4",
        "岗位要求 5（简历中提到，可补充相关经历）",
        "岗位要求 1",
    ]
