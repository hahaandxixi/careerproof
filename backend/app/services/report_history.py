"""Read bounded, owner-scoped historical context, never current evidence."""

import re
from uuid import UUID

from sqlalchemy import select

from app.models.analysis import AnalysisTask, MatchItem, MatchReport


def _materials_changed(previous: list[dict], current: list[dict] | None) -> bool:
    if current is None or len(previous) != len(current):
        return True
    # Match complete frozen rows, including repeated rows, without changing selection order.
    unmatched = previous.copy()
    for material in current:
        try:
            unmatched.remove(material)
        except ValueError:
            return True
    return False


def _historical_value(value):
    """Keep report-local citation labels out of every historical text field."""
    if isinstance(value, str):
        return re.sub(r"R\d+-E\d+", "[历史引用]", value)
    if isinstance(value, dict):
        return {key: _historical_value(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_historical_value(item) for item in value]
    return value


def _owner_history_query(owner_id, job_id):
    return (
        select(MatchReport)
        .join(AnalysisTask, AnalysisTask.id == MatchReport.analysis_task_id)
        .where(
            AnalysisTask.created_by == owner_id,
            MatchReport.job_id == UUID(str(job_id)),
            MatchReport.candidate_ref == str(owner_id),
        )
    )


async def select_history_report_id(session, owner_id, job_id, *, before: MatchReport | None = None):
    query = _owner_history_query(owner_id, job_id)
    if before is not None:
        # Use the same version ordering as the report list, even for an older source.
        query = query.where(
            (MatchReport.created_at < before.created_at)
            | ((MatchReport.created_at == before.created_at) & (MatchReport.id < before.id))
        )
    report_id = await session.scalar(
        query
        .with_only_columns(MatchReport.id)
        .order_by(MatchReport.created_at.desc(), MatchReport.id.desc())
        .limit(1)
    )
    return str(report_id) if report_id is not None else None


async def prepare_history_tool(
    session,
    task,
    current_requirements,
    *,
    session_factory,
):
    query = _owner_history_query(task.created_by, task.input_snapshot["jobId"]).where(
        MatchReport.created_at < task.created_at
    )
    # New tasks freeze the source when submitted; old snapshots retain bounded lookup.
    if "previousReportId" in task.input_snapshot:
        previous_id = task.input_snapshot["previousReportId"]
        if previous_id is None:
            return None
        query = query.where(MatchReport.id == UUID(previous_id))
    report = await session.scalar(
        query.order_by(MatchReport.created_at.desc(), MatchReport.id.desc()).limit(1)
    )
    if report is None:
        return None
    old_requirements = {
        str(r["id"]): r for r in (report.job_snapshot or {}).get("requirements", [])
    }
    current = {str(r["id"]): r for r in current_requirements}
    previous_snapshot = report.materials_snapshot or []
    previous_materials = [
        {key: material.get(key) for key in ("kind", "id", "versionNumber", "contentHash")}
        for material in previous_snapshot[:11]
    ]
    # Plain values only: the closure must not depend on the borrowing session
    # or on ORM instances staying alive after the caller's transaction ends.
    report_id = report.id
    created_at_iso = report.created_at.isoformat()
    metadata_snapshot = report.analysis_metadata or {}

    def historical_text(text, limit):
        return _historical_value(text or "")[:limit]

    async def read(requirement_id):
        if requirement_id not in current:
            raise ValueError("History tool targeted an unknown current requirement")
        # A short independent session: the read transaction is released on
        # return, never carried into the model HTTP call on a borrowed session.
        async with session_factory() as read_session:
            row = await read_session.scalar(
                select(MatchItem).where(
                    MatchItem.report_id == report_id,
                    MatchItem.requirement_id == UUID(requirement_id),
                )
            )
        snapshot = (row.evidence_snapshot or {}) if row else {}
        ai = snapshot.get("ai") or {}
        # Historical citation IDs are deliberately excluded, including rating criteria.
        return _historical_value(
            {
                "scope": "same-owner-same-job-before-current-task",
                "historicalOnly": True,
                "previousReportId": str(report_id),
                "previousCreatedAt": created_at_iso,
                "requirementId": requirement_id,
                "requirementChanged": old_requirements.get(requirement_id)
                != current[requirement_id],
                "previousItemAvailable": row is not None,
                "previousRequirement": old_requirements.get(requirement_id),
                "previousExplanation": historical_text(
                    ai.get("explanation") or (row.explanation if row else ""), 400
                ),
                "previousGap": historical_text(ai.get("informationGap"), 250),
                "previousSuggestion": historical_text(ai.get("suggestion"), 250),
                "savedAiLevel": (ai.get("rating") or {}).get("level"),
                "previousAiStatus": ai.get("status"),
                "formulaVersion": row.formula_version if row else None,
                "retrievalVersion": metadata_snapshot.get("evidenceContextVersion"),
                "previousMaterials": previous_materials,
                "previousEvidence": [
                    {
                        "historicalReference": f"history-{index}",
                        "file": evidence.get("filePath", evidence.get("file_path", "")),
                        "lineStart": evidence.get("lineStart", evidence.get("line_start")),
                        "lineEnd": evidence.get("lineEnd", evidence.get("line_end")),
                        "contentHash": evidence.get("contentHash", evidence.get("content_hash")),
                        "snippet": evidence.get("snippet", "")[:180],
                    }
                    for index, evidence in enumerate(snapshot.get("evidenceList", [])[:2], 1)
                ],
                "boundary": "历史判断可能错误；旧片段不是本轮引用，不能支持当前评级或证明提升。",
            }
        )

    read.planning_hint = {
        "requirementsChanged": old_requirements != current,
        "historicalOnly": True,
        "materialsChanged": _materials_changed(
            previous_snapshot, task.input_snapshot.get("materials", [])
        ),
    }
    return read
