"""Offline contract tests. Never submit a match or use a provider."""

from uuid import uuid4

import pytest
from pydantic import ValidationError

from app.schemas.analysis import MatchCreate
from app.schemas.evidence_growth import GrowthAnalyze


def selection():
    return {
        "jobId": str(uuid4()),
        "resumeVersionId": str(uuid4()),
        "projectVersionIds": [str(uuid4()), str(uuid4())],
    }


@pytest.mark.parametrize(
    "key", ["externalAiConsent", "external_ai_consent", "usePreviousReport", "use_previous_report"]
)
@pytest.mark.parametrize("invalid", [1, 0, "true", "false", "yes", "on", None])
def test_boolean_fields_must_be_explicit_booleans(key, invalid):
    with pytest.raises(ValidationError):
        MatchCreate.model_validate({**selection(), key: invalid})


@pytest.mark.parametrize(
    "key,value",
    [
        ("external_ai_consent", False),
        ("use_previous_report", False),
        ("job_id", str(uuid4())),
        ("resume_version_id", str(uuid4())),
        ("project_version_ids", []),
    ],
)
def test_ambiguous_scope_cannot_silently_prefer_one_spelling(key, value):
    with pytest.raises(ValidationError):
        MatchCreate.model_validate({
            **selection(), "externalAiConsent": True, "usePreviousReport": True, key: value
        })


def test_legacy_local_tasks_and_single_spelling_remain_readable():
    saved = {**selection(), "materials": [], "candidateId": str(uuid4())}
    original = MatchCreate.model_validate(saved)
    assert not original.external_ai_consent and not original.use_previous_report
    assert GrowthAnalyze.model_validate({}).matches_saved_selection(original)
    current = MatchCreate.model_validate({**saved, "externalAiConsent": True})
    assert current.external_ai_consent and not current.use_previous_report
    assert current == MatchCreate.model_validate(current.model_dump())


@pytest.mark.parametrize(
    "change", ["missing", "job", "resume", "project", "removed", "duplicate", "reordered"]
)
def test_old_growth_tab_cannot_authorize_the_newly_saved_scope(change):
    saved = selection()
    selected = {
        "targetJobId": saved["jobId"],
        "resumeVersionId": saved["resumeVersionId"],
        "projectVersionIds": list(saved["projectVersionIds"]),
    }
    if change == "job":
        selected["targetJobId"] = str(uuid4())
    elif change == "resume":
        selected["resumeVersionId"] = str(uuid4())
    elif change == "project":
        selected["projectVersionIds"][0] = str(uuid4())
    elif change == "removed":
        selected["projectVersionIds"].pop()
    elif change == "duplicate":
        selected["projectVersionIds"].append(selected["projectVersionIds"][0])
    elif change == "reordered":
        selected["projectVersionIds"].reverse()
    payload = {"externalAiConsent": True}
    if change != "missing":
        payload["expectedSelection"] = selected
    consent = GrowthAnalyze.model_validate(payload)
    request = MatchCreate.model_validate({**saved, "externalAiConsent": True})
    assert not consent.matches_saved_selection(request)


@pytest.mark.parametrize("resume_only", [False, True])
def test_exact_saved_selection_allows_one_explicit_request(resume_only):
    saved = selection()
    if resume_only:
        saved["projectVersionIds"] = []
    request = MatchCreate.model_validate({**saved, "externalAiConsent": True})
    consent = GrowthAnalyze.model_validate({
        "externalAiConsent": True,
        "expectedSelection": {
            "targetJobId": saved["jobId"],
            "resumeVersionId": saved["resumeVersionId"],
            "projectVersionIds": saved["projectVersionIds"],
        },
    })
    assert consent.matches_saved_selection(request)
