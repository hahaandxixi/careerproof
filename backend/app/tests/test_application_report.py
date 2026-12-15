from copy import deepcopy

import pytest

from app.services.application_report import project_application_report


def test_frozen_projection_preserves_dimensions_and_comparison_basis():
    snapshot = {
        "items": [
            {
                "requirementId": "z",
                "requirementTitle": "核查原文",
                "skill": "SQL",
                "weight": 3,
                "verdict": "supported",
                "finalScore": 67.5,
                "evidenceLevel": 2,
                "evidenceLevelSource": "rules",
                "evidenceLevelVersion": "practice-v1",
                "formulaVersion": "evidence-v1",
            },
            {"requirementId": "a", "skill": "Python"},
        ],
        "requirementBasis": [
            {"id": "z", "title": "核查原文", "skill": "SQL", "weight": 3, "isRequired": True},
            {
                "requirementId": "a", "requirementTitle": "Python", "skill": "Python",
                "weight": 1, "is_required": False,
            },
        ],
        "evidenceContextVersion": "context-old",
    }
    original = deepcopy(snapshot)
    dimensions = [
        {
            "requirementId": "z",
            "title": "核查原文",
            "skill": "SQL",
            "score": 67.5,
            "verdict": "supported",
            "weight": 3,
            "evidenceLevel": 2,
            "evidenceLevelSource": "rules",
            "evidenceLevelVersion": "practice-v1",
            "formulaVersion": "evidence-v1",
        },
        {
            "requirementId": "a",
            "title": "Python",
            "skill": "Python",
            "score": None,
            "verdict": None,
            "weight": 1,
            "evidenceLevel": None,
            "evidenceLevelSource": None,
            "evidenceLevelVersion": None,
            "formulaVersion": None,
        },
    ]
    # Capture the comparison ID produced by ApplicationService.view before extraction.
    expected = {
        "dimensions": dimensions,
        "fixedRequirementBasisComplete": True,
        "comparisonBasis": "180a866ac0f8270649b146efb92ece6bb3d877c833a943d9891ccfd30d3972ae",
    }
    assert project_application_report(snapshot) == expected
    assert snapshot == original
    reordered = {
        **snapshot,
        "items": snapshot["items"][::-1],
        "requirementBasis": snapshot["requirementBasis"][::-1],
    }
    assert project_application_report(reordered) == {**expected, "dimensions": dimensions[::-1]}
    assert project_application_report({**snapshot, "requirementBasis": None}) == {
        "dimensions": dimensions,
        "fixedRequirementBasisComplete": False,
        "comparisonBasis": "e0473b93337025789bd4ce3d807ea94b926a0f815dff99f9a7f481c6365a4607",
    }


@pytest.mark.parametrize(("snapshot", "complete"), [({}, False), ({"items": []}, True)])
def test_unrecorded_and_empty_historical_requirements_stay_distinct(snapshot, complete):
    assert project_application_report(snapshot) == {
        "dimensions": [],
        "fixedRequirementBasisComplete": complete,
        "comparisonBasis": "21c7adaded5bcf9db729709b5c5c744e91fdf375f93f98278d449595382bf2c1",
    }
