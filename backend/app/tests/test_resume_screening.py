"""Resume analysis must stay grounded in the submitted text."""
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.schemas.applications import ResumeSubmission
from app.services.resume_screening import analysis_state, evaluate

CRITERIA = [
    dict(id="a", skill="Python", title="用 Python 处理预约冲突", weight=3),
    dict(id="b", skill="SQL", title="多表查询", weight=1),
]
TEXT = "用 Python 编写图书借阅测试。"
ROWS = [
    dict(index=1, level="direct", quote=TEXT, reason="实现了冲突检测", check="如何验证？"),
    dict(index=2, level="unknown", quote="", reason="待核对", check="怎样关联订单？"),
]


def test_experience_with_a_language_does_not_verify_a_specific_task():
    result = evaluate({"items": ROWS}, CRITERIA, TEXT)
    python, sql = result["items"]
    assert python["finalScore"] == 25 and "实现" not in python["reason"]
    assert "冲突" in python["check"] and python["quote"] == TEXT
    assert sql["finalScore"] is None and not sql["quote"]
    assert result["overallScore"] == 19


def test_no_evidence_no_rank_and_invalid_citations_fail_closed():
    unknown = dict(ROWS[1], index=1)
    assert evaluate({"items": [unknown]}, CRITERIA[:1], TEXT)["overallScore"] is None
    for rows in [ROWS[:1], ROWS[::-1], [dict(ROWS[0], quote="无关的测试"), ROWS[1]]]:
        with pytest.raises(ValueError):
            evaluate({"items": rows}, CRITERIA, TEXT)


def test_consent_defaults_and_recovery():
    payload = dict(jobId=uuid4(), requirementIds=[uuid4()], resumeVersionId=uuid4(),
                   shareConsent=True)
    payload["confirmedMaterialIds"] = [payload["resumeVersionId"]]
    req = ResumeSubmission.model_validate(payload)
    assert not req.external_ai_consent and not req.project_version_ids
    for override in [{"shareConsent": 1}, {"shareConsent": False}, {"externalAiConsent": "true"}]:
        with pytest.raises(ValidationError):
            ResumeSubmission.model_validate({**payload, **override})
    then = datetime.now(UTC) - timedelta(days=1)
    assert analysis_state({"analysisState": "running", "analysisAt": then.isoformat()}) == "failed"
    assert analysis_state({"analysisState": "manual"}) == "manual"
