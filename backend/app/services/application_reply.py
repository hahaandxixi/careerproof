"""Validate and read reply citations against the application that received them."""

import re
from uuid import UUID

from app.models.recruitment import Application


def _reply_has_citation(text: str, citation_id: str) -> bool:
    # A saved R1-E1 link must not survive when the text only says R1-E10.
    return bool(re.search(rf"(?<![A-Za-z0-9_-]){re.escape(citation_id)}(?![A-Za-z0-9_-])", text))


_REPLY_MARKER = re.compile(r"(?m)^(【第[1-9]\d*项：[^\r\n]+】)[ \t]*\r?$")


def _reply_blocks(text: str, marker: str) -> list[str]:
    markers = list(_REPLY_MARKER.finditer(text))
    return [
        text[match.end() : markers[index + 1].start() if index + 1 < len(markers) else len(text)]
        for index, match in enumerate(markers)
        if match.group(1) == marker
    ]


def validate_reply_references(snapshot: dict, text: str, references: list[dict]) -> list[dict]:
    """Accept only links named in the human reply and its frozen requirement."""
    if not isinstance(references, list):
        raise ValueError("Invalid reply references")
    rows = snapshot.get("items", [])
    items = {
        str(row.get("requirementId")): (index, row)
        for index, row in enumerate(rows)
        if isinstance(row, dict) and row.get("requirementId")
    }
    safe = []
    seen = set()
    for reference in references:
        if not isinstance(reference, dict):
            raise ValueError("Invalid reply reference")
        requirement_id = str(reference.get("requirementId", ""))
        indexed_row = items.get(requirement_id)
        if not indexed_row or requirement_id in seen:
            raise ValueError("Reply requirement is outside the frozen report")
        seen.add(requirement_id)
        index, row = indexed_row
        title = row.get("requirementTitle") or row.get("skill") or "岗位要求"
        marker = f"【第{index + 1}项：{title}】"
        blocks = _reply_blocks(text, marker)
        legacy_unique = (
            f"【{title}】" in text
            and sum(
                (other.get("requirementTitle") or other.get("skill") or "岗位要求") == title
                for other in rows
                if isinstance(other, dict)
            ) == 1
        )
        if not blocks and not legacy_unique:
            raise ValueError("Reply no longer contains the linked requirement")
        citation_ids = reference.get("citationIds", [])
        if not isinstance(citation_ids, list) or len(citation_ids) > 6:
            raise ValueError("Invalid reply citations")
        evidence = row.get("evidenceList") or ([row["evidence"]] if row.get("evidence") else [])
        allowed = {
            entry.get("citationId") for entry in evidence if isinstance(entry, dict)
        }
        if (
            len(citation_ids) != len(set(citation_ids))
            or any(
                not isinstance(cid, str)
                or cid not in allowed
                or not any(_reply_has_citation(block, cid) for block in blocks or [text])
                for cid in citation_ids
            )
        ):
            raise ValueError("Reply citation is outside its frozen requirement")
        safe.append({"requirementId": requirement_id, "citationIds": citation_ids})
    return safe


def read_reply_references(item: Application) -> list[dict]:
    try:
        return validate_reply_references(
            item.report_snapshot or {}, item.reply_text or "", item.reply_references or []
        )
    except (KeyError, TypeError, ValueError):
        return []


def reply_context_for_requirement(item: Application, requirement_id: UUID) -> dict | None:
    """Extract only the student's own linked human-reply block from a frozen application."""
    reference = next(
        (
            value
            for value in read_reply_references(item)
            if value["requirementId"] == str(requirement_id)
        ),
        None,
    )
    if reference is None:
        return None
    rows = item.report_snapshot.get("items", [])
    indexed = next(
        (
            (index, row)
            for index, row in enumerate(rows)
            if isinstance(row, dict) and row.get("requirementId") == str(requirement_id)
        ),
        None,
    )
    if indexed is None:
        return None
    index, row = indexed
    title = row.get("requirementTitle") or row.get("skill") or "岗位要求"
    blocks = _reply_blocks(item.reply_text or "", f"【第{index + 1}项：{title}】")
    excerpt = "\n\n".join(block.strip() for block in blocks if block.strip())
    if not excerpt:
        return None
    return {
        "applicationId": str(item.id),
        "reportId": str(item.report_id),
        "requirementId": str(requirement_id),
        "replyKind": item.reply_kind,
        "text": excerpt,
        "citationIds": reference["citationIds"],
    }
