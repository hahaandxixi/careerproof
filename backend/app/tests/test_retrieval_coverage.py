"""Local, bounded context selection never changes the rating of a requirement."""

from uuid import UUID

import pytest

from app.services import matching_materials
from app.services.analysis import _build_retrieval_summary, _normalize_retrieval_summary
from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.evidence_context import enrich_evidence
from app.tools.evidence_quota import EvidenceQuotaPolicy
from app.tools.hybrid_retrieval import retrieval_caveat, retrieve_requirement_candidates
from app.tools.matcher import RequirementInput, match_candidate
from app.tools.semantic_retrieval import MAX_REQUIREMENTS, retrieve_semantic_candidates


class Similar:
    def embed(self, documents):
        for doc in documents:
            yield [1, 0] if "告警" in doc else [0.8, 0.2]


REQ = RequirementInput(UUID(int=1), "支持告警分级", "监控", 4)
TEXT = "当连续三轮延时超过阈值，标为严重并发送给值班经理。"


@pytest.mark.parametrize(
    "text",
    [
        "告警分级的开发计划中包含三档策略。",
        "当前未接入告警分级，仅展示静态样式。",
        "告警分级属于下周待上线事项。",
        "告警分级验收未通过。",
        "告警分级部署失败。",
        "告警分级 TODO: trigger rules",
        "告警分级 not yet implemented",
        "告警分级原型已废弃。",
    ],
)
def test_negative_matches_remain_accessible_without_displacing_a_description(text):
    files = [
        ProjectFileSnapshot("detail.md", "# 策略\n" + TEXT),
        ProjectFileSnapshot("spec.md", "# 告警分级的版本审查与交付记录\n" + text),
    ]
    semantic, _ = retrieve_semantic_candidates([REQ], files, Similar())
    assert [(e.file_path, e.line_start) for e in semantic[REQ.id]] == [
        ("detail.md", 2),
        ("spec.md", 2),
    ]
    result = match_candidate([REQ], [], files, semantic_candidates=semantic)
    item = enrich_evidence(result, files).items[0]
    desc, caution = EvidenceQuotaPolicy().select(item.evidence_list)
    assert TEXT in desc.snippet and text in caution.snippet
    assert caution.explanation.startswith("反证线索")
    assert item.evidence is None and item.rule_base_score == 0


def test_lexical_candidates_do_not_promote_a_failed_test_or_plan():
    files = [
        ProjectFileSnapshot("plan.md", "Redis 缓存更新尚未实现。"),
        ProjectFileSnapshot("run.log", "Redis 缓存更新测试失败。"),
        ProjectFileSnapshot("design.md", "Redis 更新前先校验版本。"),
    ]
    candidates = retrieve_requirement_candidates("缓存更新", "Redis", files)
    assert candidates[0].file_path == "design.md"
    assert all(c.explanation.startswith("反证线索") for c in candidates[1:])
    req = RequirementInput(UUID(int=1), "缓存更新", "Redis", 4)
    item = match_candidate([req], [], files).items[0]
    assert item.verdict == "gap" and item.rule_base_score == 0


def test_negative_business_predicates_do_not_imply_failed_delivery():
    for text in [
        "未签到的人员不能进入系统。",
        "发送失败后重新排队，计数加一。",
        "撤销交易后释放库存。",
        "收到了 0 failed 的测试汇总。",
    ]:
        assert retrieval_caveat(text) == ""


def _worker(monkeypatch, requirements, files, available=True):
    monkeypatch.setattr(matching_materials.settings, "semantic_retrieval_enabled", True)

    def load(_):
        if not available:
            raise FileNotFoundError
        return Similar()

    monkeypatch.setattr(matching_materials, "load_local_model", load)
    materials = matching_materials.MatchMaterials("", [{"path": f.path} for f in files], [])
    result = matching_materials._analyze_snapshots(requirements, materials, files, True)
    summary = _build_retrieval_summary(result.retrieval_steps, semantic_enabled=True)
    normalized = _normalize_retrieval_summary({"retrievalSummary": summary})
    return result, normalized["steps"][-1]


def test_ninth_requirement_is_marked_skipped_not_no_match(monkeypatch):
    reqs = [RequirementInput(UUID(int=i), f"故障分级 {i}", "监控", 4) for i in range(1, 10)]
    files = [ProjectFileSnapshot("doc.md", TEXT)]
    result, step = _worker(monkeypatch, reqs, files)
    assert step["semanticRequirementLimit"] == MAX_REQUIREMENTS == 8
    assert step["searchedRequirementIds"] == [str(req.id) for req in reqs[:8]]
    assert step["skippedRequirementIds"] == [str(reqs[-1].id)]
    assert step["skipReason"] == "requirement_limit"
    assert not result.items[-1].evidence_list


def test_gap_gets_priority_over_a_fully_verified_item_without_changing_report_order(monkeypatch):
    reqs = [
        RequirementInput(UUID(int=i), "按门店汇总订单金额总和", "SQL", 4) for i in range(2, 10)
    ] + [REQ]
    files = [
        ProjectFileSnapshot("doc.md", TEXT),
        ProjectFileSnapshot(
            "query.sql", "SELECT store_id, SUM(amount) FROM orders GROUP BY store_id"
        ),
    ]
    result, step = _worker(monkeypatch, reqs, files)
    assert step["searchedRequirementIds"][0] == str(REQ.id)
    assert step["skippedRequirementIds"] == [str(reqs[7].id)]
    assert [item.requirement_id for item in result.items] == [req.id for req in reqs]
    assert all(item.verdict == "supported" for item in result.items[:-1])
    assert result.items[-1].evidence_list[0].snippet == TEXT
    assert result.items[-1].rule_base_score == 0


def test_unavailable_model_and_historical_absence_are_not_a_quota_skip(monkeypatch):
    files = [ProjectFileSnapshot("doc.md", TEXT)]
    _, step = _worker(monkeypatch, [REQ], files, available=False)
    assert step["searchedRequirementIds"] == []
    assert step["skippedRequirementIds"] == [str(REQ.id)]
    assert step["skipReason"] == "unavailable"
    legacy = {"retrievalSummary": {"steps": [{"name": "from history", "status": "active"}]}}
    assert _normalize_retrieval_summary(legacy)["steps"] == legacy["retrievalSummary"]["steps"]
