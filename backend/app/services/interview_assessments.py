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
    if entry.get("formulaVersion") == "resume-coverage-v1":
        return score if entry.get("quote") and score in (25, 60, 100) else None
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
            "base": _material_base(entry),
        })
    return axes


def _axes(item, role):
    if role == "hr":
        return [{"label": label, "base": None} for label in HR_AXES]
    return technical_axes(item.report_snapshot)


def uses_two_cards(item, slot):
    # Keep already recorded pre-upgrade scores under their historical contract.
    return item.consent_version == TEAM_CONSENT and slot.scores is None


def _finished(card):
    # Older signed evaluations remain valid. Unsigned drafts still need confirmation.
    return card.get("status") == "submitted" or card.get("interviewFinished") is True


def has_finished_interview(slot):
    return any(_finished(card) for card in (slot.assessments or {}).values())


def finish_interview(slot, actor_id, role):
    cards = dict(slot.assessments or {})
    card = cards.get(role, {})
    if has_finished_interview(slot):
        raise AppError("本轮面试已确认结束，请刷新后评分", status_code=409, code=4098)
    if card and card.get("actorId") != str(actor_id):
        raise AppError("本轮负责人已变更，请刷新", status_code=409, code=4098)
    cards[role] = {
        "status": "pending", **card, "actorId": str(actor_id), "interviewFinished": True,
    }
    slot.assessments = cards


def rating_view(item, slot, viewer_id=None):
    if slot.status == "cancelled" or not uses_two_cards(item, slot):
        return None
    cards = slot.assessments or {}
    # Also used by the HR list with no viewer. Never reveal a peer's signed
    # card or its values until both authors have committed their evaluations.
    shared = slot.status == "submitted" and all(
        cards.get(role, {}).get("status") == "submitted" for role in ROLES
    )
    finished = has_finished_interview(slot)
    result = {}
    for role in ROLES:
        card = cards.get(role, {})
        own = viewer_id is not None and card.get("actorId") == str(viewer_id)
        if shared or (own and card["status"] in ("draft", "submitted")):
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
        result[role]["interviewFinished"] = finished
        if own and not shared and card.get("reminderAvailableAt"):
            result[role]["reminderAvailableAt"] = card["reminderAvailableAt"]
    return result


def discard_draft(slot, role):
    cards = dict(slot.assessments or {})
    if not cards:
        return
    # An ownership change invalidates the reminder and the outgoing author's
    # draft, never the fact that the meeting has already ended.
    if role in cards and cards[role]["status"] in {"draft", "pending"}:
        del cards[role]
        if has_finished_interview(slot) and not any(_finished(c) for c in cards.values()):
            cards[role] = {"status": "pending", "interviewFinished": True}
        editing = any(c["status"] != "pending" for c in cards.values())
        slot.status = "draft" if editing else "pending"
    slot.assessments = {
        key: {k: v for k, v in card.items() if k not in {"reminderType", "reminderAvailableAt"}}
        for key, card in cards.items()
    } or None


def save_card(item, slot, actor_id, role, values, note, submit):
    cards = dict(slot.assessments or {})
    if role in cards and cards[role]["status"] == "submitted":
        raise AppError("本方评分已提交，不可重复提交", status_code=409, code=4098)
    card = cards.get(role, {})
    if not has_finished_interview(slot):
        raise AppError("请先确认面试结束，再填写本轮评分", status_code=409, code=4098)
    if card and card.get("actorId") != str(actor_id) and not (
        card.get("status") == "pending" and "actorId" not in card
    ):
        raise AppError("本轮负责人已变更，请刷新", status_code=409, code=4098)
    axes = _axes(item, role)
    if len(values) != len(axes) or not axes:
        raise AppError("评分项与本轮要求不符，请刷新后重试", status_code=409, code=4098)
    key = "levels" if role == "hr" else "scores"
    cards[role] = {
        "actorId": str(actor_id), "interviewFinished": True, "axes": axes, key: values,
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
