"""Project authorized frozen judgments into per-requirement candidate buckets."""

import hashlib
import json
from collections.abc import AsyncIterable

from app.tools.requirement_versions import requirement_fields

BUCKETS = ("supported", "claimed", "gap", "unsupported", "unrecorded", "rejected", "corrected")


def requirement_key(fields: dict, current_keys: dict[tuple, str] | None = None) -> str | None:
    if not all(
        isinstance(fields[k], str) and fields[k].strip() for k in ("id", "要求内容", "技能")
    ):
        return None
    if type(fields["权重"]) is not int or type(fields["是否必需"]) is not bool:
        return None
    # Validate before lookup: 1, 1.0 and True compare equal as dictionary keys.
    values = tuple(fields.values())
    if current_keys and values in current_keys:
        return current_keys[values]
    return hashlib.sha256(json.dumps(values, ensure_ascii=False).encode()).hexdigest()


def judgment_bucket(item: dict | None) -> str:
    if item is None:
        return "unrecorded"
    review = item.get("confirmationStatus")
    if review in ("rejected", "corrected"):
        return review
    return {
        "supported": "supported",
        "verified": "supported",
        "claimed_only": "claimed",
        "partial": "gap",
        "gap": "gap",
        "unsupported": "unsupported",
    }.get(item.get("verdict"), "unrecorded")


async def application_evidence_counts(
    requirements: list[dict], applications: AsyncIterable
) -> dict:
    rows: dict[str, dict] = {}
    people: dict[str, dict] = {}
    unplaced: list[str] = []

    def row_for(key, fields, basis):
        if key not in rows:
            rows[key] = {
                "key": key,
                "requirementId": fields["id"] or "",
                "title": fields["要求内容"] or fields["技能"] or "岗位要求",
                "basis": basis,
                "buckets": {bucket: [] for bucket in BUCKETS},
            }
        return rows[key]

    # Only index this job's current versions, never the stream of historical snapshots.
    current_keys: dict[tuple, str] = {}
    for requirement in requirements:
        fields = requirement_fields(requirement)
        key = requirement_key(fields)
        if key:
            current_keys[tuple(fields.values())] = key
        row_for(key or fields["id"], fields, "current")

    async for (
        application_id,
        candidate_id,
        name,
        report_id,
        status,
        saved,
        items,
        has_summary,
    ) in applications:
        candidate_id = str(candidate_id)
        if (
            report_id is None
            or (saved is None and items is None and not has_summary)
            or candidate_id in people
        ):
            continue
        application_id = str(application_id)
        people[candidate_id] = {
            "id": application_id,
            "candidateId": candidate_id,
            "candidateName": name,
            "reportId": str(report_id),
            "status": status,
        }
        by_requirement: dict[str, tuple[list[dict], list[tuple[dict, dict]]]] = {}
        for kind, entries in enumerate((saved or [], items or [])):
            for index, entry in enumerate(entries):
                fields = requirement_fields(entry)
                identifier = fields["id"] or f":{kind}:{index}"
                bases, judgments = by_requirement.setdefault(identifier, ([], []))
                if kind == 0:
                    bases.append(fields)
                else:
                    judgments.append((fields, entry))

        for index, (bases, judgments) in enumerate(by_requirement.values()):
            basis = bases[0] if bases else None
            item_fields, judgment = judgments[0] if len(judgments) == 1 else (None, None)
            conflict = bool(
                basis
                and item_fields
                and any(
                    supplied is not None and basis[field] is not None and supplied != basis[field]
                    for field, supplied in item_fields.items()
                )
            )
            fields = basis or judgments[0][0]
            ambiguous = len(bases) > 1 or conflict
            key = None if ambiguous else requirement_key(fields, current_keys)
            target = row_for(
                key or f"{application_id}:unconfirmed:{index}",
                fields,
                "historical" if key else "unconfirmed",
            )
            bucket = judgment_bucket(None if ambiguous else judgment)
            target["buckets"][bucket].append(application_id)
        if not by_requirement:
            unplaced.append(application_id)

    return {
        "people": list(people.values()),
        "requirements": list(rows.values()),
        "unplaced": unplaced,
    }
