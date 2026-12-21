"""One interview, two authors. Only the consented, frozen report supplies the axes."""

from math import floor
from typing import get_args

from app.core.exceptions import AppError
from app.schemas.scheduling import HrLevel
from app.services.application_report import fixed_requirements
from app.services.application_scope import TEAM_CONSENT

HR_AXES = ("沟通与协作", "压力与应变", "学习与适应", "责任与价值观")
HR_LEVELS = get_args(HrLevel)
ROLES = ("technical", "hr")


def complete_levels(values):
    return (
        isinstance(values, list)
        and len(values) == len(HR_AXES)
        and all(value in HR_LEVELS for value in values)
    )


def _material_base(entry):
    score = entry.get("finalScore")
    if (
        entry.get("formulaVersion") in {"evidence-v3", "evidence-v4", "evidence-v5", "evidence-v6"}
        and entry.get("verdict") in {"supported", "partial", "claimed_only", "verified"}
        and type(score) in (int, float)
        and 0 <= score <= 65
    ):
        return floor(score / 65 * 100 + 0.5)
    return None


def technical_axes(snapshot):
    items = {row["requirementId"]: row for row in snapshot.get("items", [])}
    axes = []
    for requirement in fixed_requirements(snapshot) or []:
        key = requirement.get("id") or requirement.get("requirementId")
        entry = items.get(key, {})
        title = requirement.get("title") or entry.get("requirementTitle") or "岗位要求"
        axes.append({
            "requirementId": key,
            "label": requirement.get("skill") or entry.get("skill") or title,
            "title": title,
            "base": None if snapshot.get("partialShare") else _material_base(entry),
        })
    return axes


def _axes(item, role):
    if role == "hr":
        return [{"label": label, "base": None} for label in HR_AXES]
    return technical_axes(item.report_snapshot)


def uses_two_cards(item, slot):
    # Keep already recorded pre-upgrade scores under their historical contract.
    return item.consent_version == TEAM_CONSENT and slot.scores is None


def rating_view(item, slot, viewer_id=None):
    if slot.status == "cancelled" or not uses_two_cards(item, slot):
        return None
    result = {}
    for role in ROLES:
        card = (slot.assessments or {}).get(role)
        if card and (card["status"] == "submitted" or card["actorId"] == str(viewer_id)):
            result[role] = {key: card[key] for key in ("status", "axes", "note")}
            result[role]["scores"] = card.get("scores")
            # Preserve recorded scores, but don't send the former HR default as evidence.
            if role == "hr":
                result[role]["axes"] = [{**axis, "base": None} for axis in card["axes"]]
                if "levels" in card:
                    result[role]["levels"] = card["levels"]
        else:
            result[role] = {
                "status": "pending", "axes": _axes(item, role), "scores": None, "note": "",
            }
    return result


def has_submission(slot):
    return any(card["status"] == "submitted" for card in (slot.assessments or {}).values())


def discard_draft(slot, role):
    cards = slot.assessments
    if cards and role in cards and cards[role]["status"] == "draft":
        slot.assessments = {key: val for key, val in cards.items() if key != role} or None
        slot.status = "draft" if slot.assessments else "pending"


def save_card(item, slot, actor_id, role, values, note, submit):
    cards = dict(slot.assessments or {})
    if role in cards and cards[role]["status"] == "submitted":
        raise AppError("本方评分已提交，不可重复提交", status_code=409, code=4098)
    axes = _axes(item, role)
    if len(values) != len(axes) or not axes:
        raise AppError("评分项与本轮要求不符，请刷新后重试", status_code=409, code=4098)
    key = "levels" if role == "hr" else "scores"
    cards[role] = {
        "actorId": str(actor_id), "axes": axes, key: values,
        "note": note.strip(), "status": "submitted" if submit else "draft",
    }
    slot.assessments = cards
    slot.status = "submitted" if both_submitted(cards) else "draft"


def both_submitted(cards):
    for role in ROLES:
        card = cards.get(role)
        if not card or card.get("status") != "submitted":
            return False
        if role == "hr" and len(card["axes"]) != len(HR_AXES):
            return False
        if "levels" in card:
            levels = card["levels"]
            if role != "hr" or card.get("scores") is not None or not complete_levels(levels):
                return False
            continue
        # Original submitted HR cards keep their numeric values as recorded.
        scores = card.get("scores")
        if not isinstance(scores, list) or not scores or len(scores) != len(card["axes"]):
            return False
        if any(type(score) is not int or not 0 <= score <= 100 for score in scores):
            return False
    return True
