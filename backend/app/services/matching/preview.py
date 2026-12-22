"""A small, owner-only projection while a match report is being assembled."""

from dataclasses import asdict
from uuid import UUID

from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.evidence_workflow import EvidenceWorkflowOutcome, citation_for_source
from app.agents.provider import redact_external_text
from app.models.analysis import AgentStep, AnalysisTask
from app.models.enums import TaskStatus
from app.schemas.analysis import CodeEvidenceView, MatchPreview, MatchPreviewItem
from app.services.matching_materials import MatchMaterials
from app.tools.credential_redaction import redact_credential_text
from app.tools.matcher import MatchResult

PREVIEW_EVENT = "match.preview"
MAX_REQUIREMENTS = 5
MAX_SOURCES = 3
MAX_EXCERPT_CHARS = 5000


def _safe_text(text: str, *, python_source: bool = False) -> str:
    text = redact_credential_text(text, python_source=python_source)
    return redact_external_text(text, python_source=python_source)


def match_preview_items(
    result: MatchResult,
    materials: MatchMaterials,
    workflow: EvidenceWorkflowOutcome | None,
    *,
    consent: bool,
) -> list[MatchPreviewItem]:
    files = {file["path"]: file for file in materials.files}
    contexts = {ctx.requirement_id: ctx for ctx in workflow.contexts} if workflow else {}
    accepted = (
        {item.requirement_id: item for item in workflow.analysis.items}
        if (
            workflow
            and consent
            and workflow.analysis
            and not workflow.fallback_used
            and workflow.provider not in {"mock", "rules"}
        )
        else {}
    )
    items = []
    for item in result.items[:MAX_REQUIREMENTS]:
        key = str(item.requirement_id)
        ai = accepted.get(key)
        cited = ai.citation_ids if ai else []
        candidates = []
        # Use the same source/citation mapping and evidence limit as the saved report.
        for evidence in item.evidence_list[:12]:
            file = files[evidence.file_path]
            if (
                len(evidence.snippet) > MAX_EXCERPT_CHARS
                or _safe_text(evidence.file_path) != evidence.file_path
                or _safe_text(
                    evidence.snippet,
                    python_source=evidence.file_path.endswith(".py"),
                )
                != evidence.snippet
            ):
                continue
            candidates.append(
                CodeEvidenceView(
                    **{
                        **asdict(evidence),
                        "content_hash": file["hash"],
                        "explanation": _safe_text(evidence.explanation),
                        "context_note": _safe_text(evidence.context_note),
                    },
                    citation_id=citation_for_source(contexts.get(key), evidence),
                    project_file_id=file["id"],
                    project_version_id=file["versionId"],
                )
            )
        # All the sources supporting the displayed explanation must be visible in this slice.
        candidates.sort(key=lambda src: src.citation_id not in cited)
        sources = candidates[:MAX_SOURCES]
        validated = bool(
            ai
            and cited
            and set(cited) <= {src.citation_id for src in sources}
            and _safe_text(ai.explanation) == ai.explanation
        )
        claim = _safe_text(item.claim_text) if item.claim_text else None
        items.append(
            MatchPreviewItem(
                requirement_id=item.requirement_id,
                requirement_title=item.requirement_title,
                claim_text=claim,
                verdict=item.verdict,
                evidence_list=sources,
                ai_status=(
                    "validated"
                    if validated
                    else "pending"
                    if not workflow and consent
                    else "fallback"
                    if workflow and workflow.fallback_used and sources
                    else "not_used"
                ),
                ai_explanation=ai.explanation if validated else None,
                ai_citation_ids=cited if validated else [],
            )
        )
    return items


async def discard_match_preview(session: AsyncSession, task_id: UUID) -> None:
    await session.execute(
        delete(AgentStep).where(
            AgentStep.analysis_task_id == task_id,
            AgentStep.event_type == PREVIEW_EVENT,
        )
    )


async def stage_match_preview(
    session: AsyncSession,
    task: AnalysisTask,
    result: MatchResult,
    materials: MatchMaterials,
    workflow: EvidenceWorkflowOutcome | None = None,
) -> None:
    """Caller holds the authorized task lock. Publish with the next progress commit."""
    consent = bool(task.input_snapshot.get("externalAiConsent"))
    items = match_preview_items(result, materials, workflow, consent=consent)
    await discard_match_preview(session, task.id)
    session.add(
        AgentStep(
            analysis_task_id=task.id,
            step_number=0,
            event_type=PREVIEW_EVENT,
            name="本次匹配依据",
            detail="",
            payload={
                "attempt": task.attempt,
                "items": [item.model_dump(mode="json", by_alias=True) for item in items],
                "provider": workflow.provider
                if workflow and any(item.ai_status == "validated" for item in items)
                else None,
                "fallbackUsed": bool(workflow and workflow.fallback_used),
            },
        )
    )


def read_match_preview(
    task: AnalysisTask, steps: list[AgentStep], user_id: UUID
) -> MatchPreview | None:
    if task.task_type != "job_match" or task.created_by != user_id:
        return None
    if task.status not in {TaskStatus.PENDING, TaskStatus.RUNNING}:
        return None
    snapshot = task.input_snapshot or {}
    title = (snapshot.get("job") or {}).get("title")
    if not title or not snapshot.get("materials"):
        return None
    payload = next(
        (
            step.payload
            for step in steps
            if task.status == TaskStatus.RUNNING
            and step.event_type == PREVIEW_EVENT
            and step.payload.get("attempt") == task.attempt
        ),
        {},
    )
    return MatchPreview(
        job_title=title,
        materials=snapshot["materials"],
        external_ai_consent=bool(snapshot.get("externalAiConsent")),
        **payload,
    )
