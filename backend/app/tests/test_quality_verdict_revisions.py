"""Regress the reviewed label set and replay its frozen predecessor entirely offline."""

import copy
import hashlib
import json

import pytest

from evals import run_quality_dimensions as runner
from evals import run_quality_review_benchmark as benchmark

HEALTH = "实现 FastAPI 健康检查接口并说明响应"
TOTAL = "实现 Python 数值汇总函数"
REVIEWED = {
    "cit-valid-personal": True,
    "cit-cross-requirement": False,
    "cit-unknown-future": False,
    "cit-other-owner": False,
    "cit-old-report-reorder": False,
}
WITH_TOTAL = {"cit-cross-requirement", "cit-old-report-reorder"}


def test_revision_edits_only_the_five_reviewed_requirements():
    original = runner.DEFAULT_CASES.read_bytes()
    expected = json.loads(original)
    cases = runner.load_cases()
    audit = cases.pop("labelAudit")
    assert audit["version"] == "health-response-20261215-v1"
    assert [edit["caseId"] for edit in audit["edits"]] == list(REVIEWED)
    assert hashlib.sha256(audit["review"]["text"].encode()).hexdigest() == (
        "3eaee185174e93e3fc6697121759f969349806aed3d952770d9bf401c3ab47c4"
    )
    for case in expected["citationCases"]:
        if case["id"] in REVIEWED:
            titles = [r["title"] for r in case["requirements"]]
            assert titles == ([HEALTH, TOTAL] if case["id"] in WITH_TOTAL else [HEALTH])
            assert case["expectedVerdicts"] == ["supported"] * len(titles)
            case["expectedVerdicts"][0] = "partial"
    # Includes every draft, source, previous snapshot, non-reviewed case and other dimension.
    assert cases == expected
    assert runner.DEFAULT_CASES.read_bytes() == original
    frozen = runner.load_cases(frozen_labels=True)
    assert frozen.pop("labelAudit")["edits"] == []
    assert frozen == json.loads(original)


def test_frozen_replay_preserves_five_verdict_failures_and_all_contract_decisions():
    legacy = runner.evaluate(runner.load_cases(frozen_labels=True))
    current = runner.evaluate(runner.load_cases())
    assert not runner.suite_exit_ok(legacy)
    assert runner.suite_exit_ok(current)
    assert legacy["labelAudit"]["version"] == "frozen"
    assert "verdictRevisions" not in legacy["sourceHashes"]
    assert current["sourceHashes"]["verdictRevisions"] == hashlib.sha256(
        runner.VERDICT_REVISIONS.read_bytes()
    ).hexdigest()
    assert legacy["sourceHashes"]["fixture"] == current["sourceHashes"]["fixture"]
    assert legacy["metrics"]["requirementVerdict"]["failures"] == [
        {"caseId": cid, "requirementIndex": 0, "requirementTitle": HEALTH,
         "expected": "supported", "observed": "partial"}
        for cid in REVIEWED
    ]
    assert current["metrics"]["requirementVerdict"] == {
        "requirementCount": 10, "matched": 10, "accuracy": 1.0, "failures": [],
    }
    citations = current["metrics"]["citation"]
    assert citations == legacy["metrics"]["citation"]
    assert citations["failures"] == []
    assert citations["validCitationAccepted"] == citations["validCitationGoldAccept"] == 2
    assert citations["outOfBoundsRejected"] == citations["outOfBoundsGoldReject"] == 5
    assert citations["noSourceCaseIds"] == ["cit-no-source-downgrade"]
    for old, new in zip(legacy["results"]["citation"], current["results"]["citation"], strict=True):
        assert old["drafts"] == new["drafts"]
        assert old["verdictsObserved"] == new["verdictsObserved"]
        if new["id"] in REVIEWED:
            assert new["drafts"][0]["accepted"] is REVIEWED[new["id"]]
            assert new["sourceExact"] is True


@pytest.mark.parametrize("case_id", ["cit-valid-personal", "cit-other-owner"])
def test_contract_misclassification_fails_even_when_verdict_is_correct(case_id):
    cases = runner.select(runner.load_cases(), {case_id})
    draft = cases["citationCases"][0]["drafts"][0]
    draft["expectedContractRejection"] = not draft["expectedContractRejection"]
    report = runner.evaluate(cases)
    assert report["metrics"]["requirementVerdict"]["failures"] == []
    assert report["metrics"]["citation"]["failures"][0]["draftId"] == draft["id"]
    assert [edit["caseId"] for edit in report["labelAudit"]["edits"]] == [case_id]
    assert report["labelAudit"]["edits"][0]["reviewItem"] == list(REVIEWED).index(case_id) + 1
    assert not runner.suite_exit_ok(report)


def test_missing_required_source_and_unresolved_selector_fail_without_changing_denominators():
    cases = runner.select(runner.load_cases(), {"cit-valid-personal"})
    cases["citationCases"][0]["files"] = []
    report = runner.evaluate(cases)
    metric = report["metrics"]["citation"]
    assert metric["sourceMismatchCount"] == 1
    assert metric["validCitationGoldAccept"] == metric["unknownContractPredictions"] == 1
    assert metric["validCitationAcceptanceRate"] == 0
    assert report["metrics"]["requirementVerdict"]["failures"]
    assert not runner.suite_exit_ok(report)


def test_custom_fixtures_use_their_own_labels_and_fingerprint(tmp_path):
    fixture = tmp_path / runner.DEFAULT_CASES.name
    payload = json.loads(runner.DEFAULT_CASES.read_bytes())
    payload["citationCases"][0]["resume"] += "自定义材料"
    fixture.write_text(json.dumps(payload), encoding="utf-8")
    custom = runner.load_cases(fixture)
    assert custom["labelAudit"]["edits"] == []
    assert custom["citationCases"] == payload["citationCases"]
    with pytest.raises(ValueError, match="fixture fingerprint"):
        runner._apply_verdict_revision(payload, json.loads(runner.VERDICT_REVISIONS.read_bytes()))


@pytest.mark.parametrize("key", ["caseId", "requirementIndex", "requirementSha256",
                                 "oldVerdict", "newVerdict"])
def test_tampered_revision_cannot_change_the_label_set(key):
    payload = json.loads(runner.DEFAULT_CASES.read_bytes())
    manifest = json.loads(runner.VERDICT_REVISIONS.read_bytes())
    manifest["edits"][0][key] = 1 if key == "requirementIndex" else "wrong"
    with pytest.raises(ValueError, match="unapproved"):
        runner._apply_verdict_revision(payload, manifest)


@pytest.mark.parametrize("defect", ["duplicate", "index", "fingerprint", "prior", "review"])
def test_malformed_future_revisions_fail_even_if_new_digest_is_pinned(monkeypatch, defect):
    payload = json.loads(runner.DEFAULT_CASES.read_bytes())
    manifest = json.loads(runner.VERDICT_REVISIONS.read_bytes())
    edit = manifest["edits"][0]
    if defect == "duplicate":
        manifest["edits"].append(edit)
    elif defect == "index":
        edit["requirementIndex"] = False
    elif defect == "fingerprint":
        edit["requirementSha256"] = "0" * 64
    elif defect == "prior":
        edit["oldVerdict"] = "gap"
    else:
        manifest["review"]["text"] = "changed receipt"
    monkeypatch.setattr(runner, "REVISION_SHA256", runner._canonical_sha256(manifest))
    with pytest.raises(ValueError, match="duplicate|mismatch"):
        runner._apply_verdict_revision(payload, manifest)
    assert payload == json.loads(runner.DEFAULT_CASES.read_bytes())


def test_duplicate_or_incomplete_inputs_are_rejected(tmp_path):
    fixture = tmp_path / "cases.json"
    raw = runner.DEFAULT_CASES.read_text(encoding="utf-8")
    fixture.write_text(raw.replace('"suite":', '"suite": "shadow", "suite":', 1), encoding="utf-8")
    with pytest.raises(ValueError, match="duplicate JSON key"):
        runner.load_cases(fixture)
    payload = json.loads(raw)
    payload["citationCases"][1]["expectedVerdicts"].pop()
    fixture.write_text(json.dumps(payload), encoding="utf-8")
    with pytest.raises(ValueError, match="counts differ"):
        runner.load_cases(fixture)


def test_combined_replay_fails_even_if_a_cached_pass_flag_is_true():
    report = benchmark.build_report(frozen_labels=True)
    assert report["metrics"]["structuralSuitePass"] is False
    assert report["metrics"]["blindReviewStrictPass"] == {"count": 3, "rate": 0.375}
    report["metrics"]["structuralSuitePass"] = True
    assert not benchmark.benchmark_exit_ok(report)
    revised = benchmark.build_report()
    assert benchmark.benchmark_exit_ok(revised)
    assert revised["blindReviewReplay"] == report["blindReviewReplay"]
    broken = copy.deepcopy(revised)
    broken["structuralSuite"]["metrics"]["requirementVerdict"]["failures"].append({})
    assert not benchmark.benchmark_exit_ok(broken)


@pytest.mark.parametrize("module", [runner, benchmark])
def test_cli_replays_frozen_without_overwriting_any_output(module, tmp_path):
    out = tmp_path / "frozen.json"
    assert module.main(["--frozen-labels", "--output", str(out)]) == 1
    original = out.read_bytes()
    report = json.loads(original)
    structural = report.get("structuralSuite", report)
    assert structural["labelAudit"]["version"] == "frozen"
    assert len(structural["metrics"]["requirementVerdict"]["failures"]) == len(REVIEWED)
    with pytest.raises(SystemExit):
        module.main(["--output", str(out)])
    assert out.read_bytes() == original
