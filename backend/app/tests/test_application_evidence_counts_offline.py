"""In-memory checks for the projection of already authorized application rows."""

import hashlib
import json
from unittest.mock import patch

from app.services import application_evidence_counts as grouping

CURRENT = {"id": "r", "title": "核对金额", "skill": "SQL", "weight": 1, "isRequired": True}
PARTIAL = {
    "requirementId": "r",
    "requirementTitle": "核对金额",
    "skillName": "SQL",
    "weight": 1,
    "is_required": True,
    "verdict": "partial",
}


def application(key, saved, items, *, person=None, report="report", summary=True):
    return key, person or key, "同名", report, "submitted", saved, items, summary


async def stream(*rows):
    for row in rows:
        yield row


def expected_row(key, basis, title="核对金额", **groups):
    buckets = {
        "supported": [],
        "claimed": [],
        "gap": [],
        "unsupported": [],
        "unrecorded": [],
        "rejected": [],
        "corrected": [],
    }
    return {
        "key": key,
        "requirementId": "r",
        "title": title,
        "basis": basis,
        "buckets": buckets | groups,
    }


def digest(title="核对金额", weight=1, required=True):
    data = json.dumps(["r", title, "SQL", weight, required], ensure_ascii=False)
    return hashlib.sha256(data.encode()).hexdigest()


async def test_versions_aliases_partial_reviews_and_duplicate_items_keep_their_order():
    old = CURRENT | {"title": "旧要求"}
    legacy = PARTIAL | {"requirementTitle": "旧要求", "verdict": "verified"}
    rows = stream(
        application("a", [CURRENT], [PARTIAL]),
        application("b", [old], [legacy]),
        application("c", None, [legacy, legacy]),
        application("d", [CURRENT], [legacy]),
        application("e", [CURRENT, CURRENT], [PARTIAL]),
        application("f", None, [PARTIAL | {"confirmationStatus": "corrected"}]),
        application("g", [CURRENT], [PARTIAL | {"confirmationStatus": "rejected"}]),
        application("h", [CURRENT], [PARTIAL, PARTIAL]),
        application("i", [CURRENT], None),
        application("j", [CURRENT | {"weight": 2}], None),
        application("k", [CURRENT | {"isRequired": False}], None),
    )
    counts = await grouping.application_evidence_counts([CURRENT], rows)
    assert counts["requirements"] == [
        expected_row(
            digest(), "current", gap=["a"], corrected=["f"], rejected=["g"], unrecorded=["h", "i"]
        ),
        expected_row(digest("旧要求"), "historical", "旧要求", supported=["b"], unrecorded=["c"]),
        expected_row("d:unconfirmed:0", "unconfirmed", unrecorded=["d"]),
        expected_row("e:unconfirmed:0", "unconfirmed", unrecorded=["e"]),
        expected_row(digest(weight=2), "historical", unrecorded=["j"]),
        expected_row(digest(required=False), "historical", unrecorded=["k"]),
    ]


async def test_invalid_or_incomplete_versions_never_hit_an_equal_looking_current_key():
    # True == 1 == 1.0 in Python. Neither a bool nor a float is a valid weight.
    changes = [
        {"weight": True},
        {"weight": 1.0},
        {"isRequired": 1},
        {"weight": None},
        {"weight": []},
        {"skill": None},
    ]
    rows = stream(
        *(application(str(i), [CURRENT | change], None) for i, change in enumerate(changes))
    )
    counts = await grouping.application_evidence_counts([CURRENT], rows)
    assert counts["requirements"] == [
        expected_row(digest(), "current"),
        *(
            expected_row(f"{i}:unconfirmed:0", "unconfirmed", unrecorded=[str(i)])
            for i in range(len(changes))
        ),
    ]


async def test_scoped_stream_refresh_cannot_reuse_people_or_buckets_after_withdrawal():
    selected = application("selected", [CURRENT], [PARTIAL], person="p")
    summary = application("summary", None, None)
    rows = stream(
        application("no-report", [CURRENT], [PARTIAL], person="p", report=None),
        application("empty", None, None, summary=False),
        selected,
        application("older", [CURRENT], [PARTIAL], person="p"),
        summary,
    )
    before = await grouping.application_evidence_counts([CURRENT], rows)
    # The caller applies ACL, consent and withdrawal filters before the projection.
    after = await grouping.application_evidence_counts([CURRENT], stream(summary))
    empty = await grouping.application_evidence_counts([CURRENT], stream())
    assert before == {
        "people": [
            {
                "id": "selected",
                "candidateId": "p",
                "candidateName": "同名",
                "reportId": "report",
                "status": "submitted",
            },
            {
                "id": "summary",
                "candidateId": "summary",
                "candidateName": "同名",
                "reportId": "report",
                "status": "submitted",
            },
        ],
        "requirements": [expected_row(digest(), "current", gap=["selected"])],
        "unplaced": ["summary"],
    }
    assert after == {
        "people": before["people"][1:],
        "requirements": [expected_row(digest(), "current")],
        "unplaced": ["summary"],
    }
    assert empty == {
        "people": [],
        "requirements": [expected_row(digest(), "current")],
        "unplaced": [],
    }


async def test_repeated_current_version_normalizes_each_input_once_and_hashes_once():
    rows = stream(*(application(str(i), [CURRENT.copy()], [PARTIAL.copy()]) for i in range(20)))
    with (
        patch.object(grouping, "requirement_fields", wraps=grouping.requirement_fields) as fields,
        patch.object(grouping, "hashlib", wraps=hashlib) as hashes,
    ):
        data = await grouping.application_evidence_counts([CURRENT], rows)
    assert data["requirements"][0]["buckets"]["gap"] == [str(i) for i in range(20)]
    assert fields.call_count == 41
    assert hashes.sha256.call_count == 1
