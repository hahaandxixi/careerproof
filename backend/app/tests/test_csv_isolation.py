"""Static checks for row isolation. None of the source strings are executed."""

import hashlib
from unittest.mock import patch
from uuid import UUID

import pytest

from app.tools.evidence_quota import EvidenceQuotaPolicy
from app.tools.matcher import ProjectFileSnapshot, RequirementInput, match_candidate

ORDER = RequirementInput(UUID(int=1), "解析订单数据并校验字段，隔离无效记录。", "Python", 1)
SOURCE = """import csv
def parse_orders(stream, errors):
    accepted = []
    for item in csv.DictReader(stream):
        if not item["id"]:
            errors.append(item)
            continue
        price = float(item["amount"])
        if price < 0:
            ACTION
        accepted.append(item)
    return accepted
"""
ARCHIVE = "errors.append(item)\n            continue"


def _assess(source, *, references=()):
    files = [ProjectFileSnapshot("orders.py", source)]
    with patch.object(EvidenceQuotaPolicy, "from_settings", return_value=EvidenceQuotaPolicy()):
        return match_candidate([ORDER], [], files, reference_files=list(references)).items[0]


@pytest.mark.parametrize(
    "action",
    [
        "raise ValueError()",
        "continue",
        "return accepted",
        "errors.append(item)",
        "errors.append(1); continue",
        "errors.append(price); continue",
        "accepted.append(item); continue",
        "errors.append(item); accepted.append(item); continue",
        "raise ValueError(); errors.append(item); continue",
    ],
)
def test_one_archived_branch_cannot_cover_another(action):
    item = _assess(SOURCE.replace("ACTION", action))
    assert item.verdict == "partial"
    assert "尚未确认隔离无效记录" in item.explanation


@pytest.mark.parametrize(
    "action, expected", [("raise ValueError()", "partial"), (ARCHIVE, "supported")]
)
def test_shows_parser_checks_and_both_outcomes(action, expected):
    source = SOURCE.replace("ACTION", action)
    item = _assess(source)
    assert item.verdict == expected
    direct = [e for e in item.evidence_list if e.evidence_type == "python_code"]
    assert len(direct) <= 3
    for evidence in direct:
        lines = source.splitlines()[evidence.line_start - 1 : evidence.line_end]
        assert evidence.snippet == "\n".join(lines).strip()
        assert evidence.content_hash == hashlib.sha256(source.encode()).hexdigest()
    text = "\n".join(e.snippet for e in direct)
    assert "csv.DictReader" in text and 'not item["id"]' in text
    assert 'price = float(item["amount"])' in text and "if price < 0:" in text
    assert ARCHIVE in text and action in text
    assert text.count("errors.append(item)") == (2 if expected == "supported" else 1)


@pytest.mark.parametrize("handler, expected", [("continue", "partial"), (ARCHIVE, "supported")])
def test_explicit_conversion_failure_is_a_separate_path(handler, expected):
    source = SOURCE.replace("ACTION", ARCHIVE).replace(
        'price = float(item["amount"])',
        'try:\n            price = float(item["amount"])\n        except ValueError:\n            '
        + handler,
    )
    assert _assess(source).verdict == expected


def test_only_field_alias_in_loop_with_named_reader():
    source = """import csv
def parse_orders(stream, errors):
    records = csv.DictReader(stream)
    for entry in records:
        cost = int(entry["amount"])
        if cost < 0:
            errors.append(entry)
            continue
        yield entry
"""
    assert _assess(source).verdict == "supported"


def test_another_loop_does_not_validate_the_parsed_data():
    source = SOURCE.replace("ACTION", ARCHIVE).replace(
        "for item in csv.DictReader(stream):",
        "parsed = csv.DictReader(stream)\n    for item in []:",
    )
    assert _assess(source).verdict == "partial"


def test_reference_cannot_supply_missing_handler():
    reference = ProjectFileSnapshot("reference.py", SOURCE.replace("ACTION", ARCHIVE))
    item = _assess(SOURCE.replace("ACTION", "continue"), references=[reference])
    assert item.verdict == "partial"


@pytest.mark.parametrize("terminal", ["continue", "return", "break", "raise ValueError()"])
@pytest.mark.parametrize("before", ["if not item", "price = float"])
def test_dead_handlers_do_not_count(terminal, before):
    source = SOURCE.replace("ACTION", ARCHIVE).replace(before, f"{terminal}\n        {before}")
    item = _assess(source)
    assert item.verdict == "partial"
    assert "if price" not in "\n".join(e.snippet for e in item.evidence_list)


def test_elif_and_alias_of_accepted_list_are_not_isolation():
    source = SOURCE.replace("ACTION", "misfiled.append(item); continue").replace(
        "accepted = []", "accepted = []\n    misfiled = accepted"
    )
    assert _assess(source).verdict == "partial"
    source = source.replace(
        'price = float(item["amount"])\n        if price', 'elif int(item["amount"])'
    )
    assert _assess(source).verdict == "partial"


def test_same_destination_on_the_normal_else_path():
    source = SOURCE.replace("ACTION", ARCHIVE).replace(
        "        accepted.append(item)", "        else:\n            accepted.append(item)"
    )
    assert _assess(source).verdict == "supported"
    assert _assess(source.replace("errors.append", "accepted.append")).verdict == "partial"


def test_rows_already_in_the_output_before_validation():
    source = SOURCE.replace("ACTION", ARCHIVE).replace("        accepted.append(item)\n", "")
    source = source.replace("        if not", "        accepted.append(item)\n        if not")
    assert _assess(source).verdict == "partial"


def test_long_function_prioritizes_the_failed_check_in_limited_citations():
    source = SOURCE.replace("ACTION", "raise ValueError('bad price')").replace(
        "        accepted.append(item)",
        "\n" * 6 + '        if not item["region"]:\n            ' + ARCHIVE,
    )
    source = source.replace("        if", "\n" * 6 + "        if")
    item = _assess(source)
    assert item.verdict == "partial"
    direct = [e for e in item.evidence_list if e.evidence_type == "python_code"]
    assert len(direct) == 3
    assert any("raise ValueError('bad price')" in e.snippet for e in direct)
