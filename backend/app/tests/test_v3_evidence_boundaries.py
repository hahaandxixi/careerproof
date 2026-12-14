"""Offline V3 evidence-boundary regressions on the real evidence-level library.

No network, database, browser, provider or real AI is involved: snapshots are
plain dicts and the only subject is ``classify_evidence`` as used by report
presentation. The three tests pin distinct boundaries: unsupported is not the
same as missing, an unvalidated or overstated AI block never presents as a
current result, and a health stub or third-party reference cannot prove
personal work. Every snapshot carries its own interpretation version so a
historical report stays on the rule version it was saved with.
"""

from app.tools.evidence_levels import LEGACY_VERSION, VERSION, classify_evidence


def _implementation():
    return {
        "evidenceType": "python_code",
        "provenance": "portfolio",
        "file_path": "app/export.py",
        "line_start": 1,
        "line_end": 3,
        "snippet": "def export_csv(rows):\n    return ''.join(rows)\n",
        "unitComplete": True,
    }


def _snapshot(**overrides):
    snapshot = {
        "requirementTitle": "导出功能",
        "skill": "Python",
        "ruleClassificationVersion": VERSION,
    }
    snapshot.update(overrides)
    return snapshot


def _rating(level):
    return {
        "level": level,
        "reason": "离线草稿，仅用于解析边界检查。",
        "criteria": [
            {
                "criterion": key,
                "supported": level is not None,
                "reason": "离线测试。",
                "citation_ids": [],
            }
            for key in ("relevance", "operation", "task")
        ],
    }


def test_four_requirement_states_are_not_collapsed_into_missing():
    """Partial, resume-claim, not-mentioned and not-evaluated read differently."""
    partial = classify_evidence(_snapshot(evidenceList=[_implementation()]), "partial")
    claim = classify_evidence(_snapshot(claimed=True), "supported")
    missing = classify_evidence(_snapshot(), "supported")
    unsupported = classify_evidence(
        _snapshot(evidenceList=[_implementation()], claimed=True), "unsupported"
    )

    states = (partial, claim, missing, unsupported)
    labels = [row["evidence_level_label"] for row in states]
    assert len(set(labels)) == 4
    assert [row["evidence_level"] for row in states[1:]] == [None, None, None]
    assert partial["evidence_level"] == 2 and labels[0] == "局部操作"
    assert labels[1] == "仅有声明，未评级" and "自述" in claim["evidence_level_reason"]
    assert labels[2] == "未找到证据" and "不代表没有能力" in missing["evidence_level_reason"]
    assert labels[3] == "暂不支持评估" and "不覆盖" in unsupported["evidence_level_reason"]

    # One supported requirement beside four unevaluated ones must not be phrased
    # as four missing requirements.
    mixed = [classify_evidence(_snapshot(evidenceList=[_implementation()]), "supported")]
    mixed += [classify_evidence(_snapshot(), "unsupported") for _ in range(4)]
    assert sum(row["evidence_level_label"] == "未找到证据" for row in mixed) == 0
    assert sum(row["evidence_level_label"] == "暂不支持评估" for row in mixed) == 4


def test_unvalidated_or_overstated_ai_never_presents_as_a_current_result():
    """Only a validated rating within the structural ceiling replaces the rule read."""
    snapshot = _snapshot(evidenceList=[_implementation()])
    rule = classify_evidence(snapshot, "supported")
    assert rule["evidence_level"] == 3 and rule["evidence_level_source"] == "rules"

    for status in ("not_used", "model_output_schema_invalid", "fallback", "stale"):
        shown = classify_evidence(
            {
                **snapshot,
                "ai": {
                    "status": status,
                    "rating": _rating(1),
                    "informationGap": "旧建议，不代表本次结果。",
                },
            },
            "supported",
        )
        assert shown["evidence_level_source"] == "rules"
        assert shown["evidence_level"] == 3
        assert shown["evidence_level_version"] == VERSION
        assert shown["rating_criteria"] == []
        assert shown["evidence_level_reason"] == rule["evidence_level_reason"]

    current = classify_evidence(
        {**snapshot, "ai": {"status": "validated", "rating": _rating(2)}},
        "supported",
    )
    assert current["evidence_level_source"] == "ai_preliminary"
    assert current["evidence_level"] == 2
    assert current["evidence_level_version"] == "practice-evidence-v3-ai"

    candidate = _snapshot(evidenceList=[{**_implementation(), "evidenceType": "retrieved_context"}])
    overstated = classify_evidence(
        {**candidate, "ai": {"status": "validated", "rating": _rating(3)}},
        "supported",
    )
    assert overstated["evidence_level_source"] == "rules"
    assert overstated["evidence_level_label"] == "待核对检索候选"


def test_health_stub_and_reference_cannot_prove_personal_work():
    """A route stub or third-party source is not evidence of a finished personal task."""
    health = {
        **_implementation(),
        "evidenceType": "fastapi_route",
        "file_path": "app.py",
        "line_start": 1,
        "line_end": 4,
        "snippet": '@app.get("/health")\ndef health():\n    pass',
    }
    shown = classify_evidence(_snapshot(evidenceList=[health]), "supported")
    assert shown["evidence_level"] == 1
    assert shown["evidence_level_label"] == "基础线索"
    assert "空壳" in shown["evidence_level_reason"]

    reference = {**_implementation(), "provenance": "reference"}
    ref = classify_evidence(_snapshot(evidenceList=[reference]), "supported")
    assert ref["evidence_level"] is None
    assert ref["evidence_level_label"] == "仅有第三方参考"
    assert "不能证明本人实践" in ref["evidence_level_reason"]

    over_credit = classify_evidence(
        {
            **_snapshot(evidenceList=[reference]),
            "ai": {"status": "validated", "rating": _rating(3)},
        },
        "supported",
    )
    assert over_credit["evidence_level_source"] == "rules"
    assert over_credit["evidence_level_label"] == "仅有第三方参考"

    legacy = _snapshot(evidenceList=[_implementation()])
    del legacy["ruleClassificationVersion"]
    assert classify_evidence(legacy, "unsupported")["evidence_level_version"] == LEGACY_VERSION
    assert classify_evidence(_snapshot(), "unsupported")["evidence_level_version"] == VERSION
