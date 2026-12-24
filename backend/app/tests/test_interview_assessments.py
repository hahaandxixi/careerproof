"""A material baseline is reproducible from the frozen, consented axes only."""

from types import SimpleNamespace

import pytest

from app.services.application_scope import TEAM_CONSENT
from app.services.interview_assessments import (
    both_submitted,
    discard_draft,
    rating_view,
    save_card,
    technical_axes,
)


@pytest.mark.parametrize(("verdict", "score", "expected"), [
    ("supported", 65, 100),
    ("partial", 40, 62),
    ("claimed_only", 10, 15),
    ("verified", 0, 0),
    ("gap", 0, None),
    ("unknown", 65, None),
    ("supported", 66, None),
    ("supported", -1, None),
    ("supported", True, None),
    ("supported", None, None),
])
def test_only_actual_scored_requirements_supply_a_baseline(verdict, score, expected):
    snapshot = {
        "requirementBasis": [
            {"id": "first", "skill": "SQL", "title": "事务"},
            {"id": "second", "skill": "SQL", "title": "索引"},
            {"id": "none", "skill": "Git"},
        ],
        "items": [
            {"requirementId": "second", "verdict": "supported", "finalScore": 65,
             "formulaVersion": "unrecognized"},
            {"requirementId": "first", "verdict": verdict, "finalScore": score,
             "formulaVersion": "evidence-v6"},
        ],
    }
    axes = technical_axes(snapshot)
    assert [row["base"] for row in axes] == [expected, None, None]
    assert [(row["label"], row["title"]) for row in axes[:2]] == [("SQL", "事务"), ("SQL", "索引")]
    snapshot["items"] = []
    assert [row["base"] for row in technical_axes(snapshot)] == [None, None, None]


def test_legacy_hr_defaults_stay_out_of_views_without_rewriting_signed_card():
    item = SimpleNamespace(consent_version=TEAM_CONSENT)
    hr = {
        "status": "submitted", "axes": [{"label": "沟通", "base": 60}],
        "scores": [60], "note": "已提交",
    }
    tech = {
        "status": "submitted", "axes": [{"label": "Python", "base": 100}],
        "scores": [0], "note": "",
    }
    slot = SimpleNamespace(
        status="submitted", scores=None, assessments={"hr": hr, "technical": tech},
    )
    view = rating_view(item, slot)
    assert view["hr"]["axes"] == [{"label": "沟通", "base": None}]
    assert view["hr"]["scores"] == [60]
    assert view["technical"]["axes"][0]["base"] == 100
    assert view["technical"]["scores"] == [0]
    assert all(card["interviewFinished"] for card in view.values())
    assert "interviewFinished" not in hr and "interviewFinished" not in tech
    assert hr["axes"][0]["base"] == 60


def test_historical_one_sided_submission_is_finished_but_only_its_author_can_read_it():
    item = SimpleNamespace(consent_version=TEAM_CONSENT, report_snapshot={})
    hr = {
        "actorId": "author", "status": "submitted", "axes": [{"label": "沟通", "base": 60}],
        "scores": [72], "note": "以前提交的评价",
    }
    slot = SimpleNamespace(status="draft", scores=None, assessments={"hr": hr})
    own = rating_view(item, slot, "author")["hr"]
    assert own["status"] == "submitted" and own["interviewFinished"] is True
    assert own["scores"] == [72] and own["note"] == hr["note"]
    for viewer in (None, "someone-else"):
        other = rating_view(item, slot, viewer)["hr"]
        assert other["interviewFinished"] is True and other["status"] == "pending"
        assert other["scores"] is None and other["note"] == "" and "actorId" not in other
    assert "interviewFinished" not in hr


def test_departure_removes_private_draft_and_keeps_shared_completion():
    item = SimpleNamespace(consent_version=TEAM_CONSENT, report_snapshot={})
    slot = SimpleNamespace(status="draft", scores=None, assessments={
        "hr": {
            "actorId": "former", "status": "draft", "interviewFinished": True,
            "note": "旧草稿", "levels": ["优秀"] * 4,
        },
    })
    discard_draft(slot, "hr")
    assert "former" not in str(slot.assessments) and "旧草稿" not in str(slot.assessments)
    views = rating_view(item, slot, "next")
    assert all(card["interviewFinished"] for card in views.values())
    assert views["hr"]["status"] == "pending" and "levels" not in views["hr"]
    save_card(item, slot, "next", "hr", ["正常"] * 4, "新的评价", True)
    assert slot.assessments["hr"]["actorId"] == "next"


def test_only_complete_levels_or_unchanged_historical_scores_finish_the_round():
    technical = {"status": "submitted", "axes": [{}], "scores": [0]}
    hr = {"status": "submitted", "axes": [{}] * 4}
    cards = {"technical": technical, "hr": hr}
    hr["scores"] = [0, 60, 95, 100]
    assert both_submitted(cards)
    hr["levels"] = ["优秀", "较差", "正常", "良好"]
    assert not both_submitted(cards)
    del hr["scores"]
    assert both_submitted(cards)
    for bad in [["正常"] * 3, ["优秀", "良好", "正常", None], ["未知"] * 4, [60] * 4]:
        assert not both_submitted({**cards, "hr": {**hr, "levels": bad}})
    assert not both_submitted({**cards, "technical": {**technical, "levels": ["优秀"] * 4}})
