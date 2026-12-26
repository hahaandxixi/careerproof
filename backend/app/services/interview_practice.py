"""Text interview practice bound to one saved report requirement.

Scope of the first release: one requirement, one first question, at most one
follow-up, two answers, one summary. The service reuses the existing provider
admission, usage ledger and budget gates; it never writes report verdicts, skill
levels, growth drafts or application snapshots.

The pure prompt/parse/validate layer lives in
:mod:`app.services.interview.contracts` and is re-exported here, so every
existing ``from app.services.interview_practice import ...`` keeps working.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from contextlib import suppress
from datetime import UTC, datetime
from uuid import UUID

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.agents.evidence_workflow import _model_semaphore, _response_format_kind
from app.agents.provider import (
    OpenAICompatibleProvider,
    ProviderOutputTruncatedError,
    get_ai_provider,
)
from app.core.config import settings
from app.core.database import async_session_factory
from app.core.exceptions import AppError
from app.knowledge.technical_seed import GENERATION_FIELDS
from app.models.analysis import AiUsageLog, AnalysisTask, MatchItem, MatchReport
from app.models.enums import TaskStatus, UserRole
from app.models.identity import StudentProfile, User
from app.models.knowledge import TechnicalKnowledgeEntry
from app.models.portfolio import InterviewAnswer, InterviewSession
from app.services.budget.usage import _daily_ai_budget
from app.services.interview.contracts import (
    ASKS,
    CODE_CLAIM,
    CONSENT_SCOPE,
    FEEDBACK_PROMPT,
    FILE_HINT,
    LINE_CLAIM,
    MAX_ANSWER_CHARS,
    MAX_TURNS,
    PROMPT_VERSION,
    QUESTION_PROMPT,
    PracticeOutputError,
    QuestionQualityError,
    _answer_quote,
    _clean_ids,
    _clean_items,
    _Evidence,
    _failure_reason,
    _issue_records,
    _pick,
    _public_knowledge,
    _reject_unsupported_code_claims,
    _snapshot_knowledge,
    build_summary,
    parse_evidence,
    validate_feedback,
    validate_question,
)
from app.services.task_lifecycle import claim_task, finish_task, heartbeat_task, reset_failed_task
from app.services.technical_knowledge import search_technical_knowledge

__all__ = (
    "ASKS",
    "CODE_CLAIM",
    "CONSENT_SCOPE",
    "FEEDBACK_PROMPT",
    "FILE_HINT",
    "LINE_CLAIM",
    "MAX_ANSWER_CHARS",
    "MAX_TURNS",
    "PROMPT_VERSION",
    "QUESTION_PROMPT",
    "InterviewPracticeService",
    "PracticeOutputError",
    "_Evidence",
    "_answer_quote",
    "_clean_ids",
    "_clean_items",
    "_failure_reason",
    "_issue_records",
    "_pick",
    "_public_knowledge",
    "_reject_unsupported_code_claims",
    "_snapshot_knowledge",
    "build_summary",
    "execute_interview_task",
    "parse_evidence",
    "validate_feedback",
    "validate_question",
)

logger = logging.getLogger(__name__)


class InterviewPracticeService:
    def __init__(self, session: AsyncSession):
        self.session = session

    async def _student(self, user: User) -> StudentProfile:
        if user.role is not UserRole.STUDENT:
            raise AppError("只有学生可以练习模拟面试", code=4034, status_code=403)
        profile = await self.session.scalar(
            select(StudentProfile).where(StudentProfile.user_id == user.id)
        )
        if not profile:
            raise AppError("学生资料不存在", code=4044, status_code=404)
        return profile

    async def list_sessions(
        self, user: User, page: int, page_size: int, *, status: str, skill: str | None
    ):
        profile = await self._student(user)
        scoped = (
            select(
                InterviewSession.id,
                InterviewSession.report_id,
                InterviewSession.requirement_id,
                InterviewSession.job_id,
                InterviewSession.job_title,
                InterviewSession.requirement_title,
                InterviewSession.skill,
                InterviewSession.status,
                InterviewSession.failure_reason.is_not(None).label("needs_attention"),
                InterviewSession.updated_at,
            )
            .join(MatchReport, MatchReport.id == InterviewSession.report_id)
            .join(AnalysisTask, AnalysisTask.id == MatchReport.analysis_task_id)
            .where(
                InterviewSession.student_id == profile.id,
                AnalysisTask.created_by == user.id,
                MatchReport.candidate_ref == str(user.id),
            )
        )
        if status == "pending":
            scoped = scoped.where(InterviewSession.status.in_(("draft", "in_progress")))
        elif status == "completed":
            scoped = scoped.where(InterviewSession.status == "completed")
        scope_rows = scoped.subquery()
        skills = list(await self.session.scalars(
            select(scope_rows.c.skill)
            .where(scope_rows.c.skill.is_not(None), scope_rows.c.skill != "")
            .distinct().order_by(scope_rows.c.skill)
        ))
        if skill:
            scoped = scoped.where(InterviewSession.skill == skill)
        total = await self.session.scalar(select(func.count()).select_from(scoped.subquery()))
        effective_page = min(page, max(1, (total + page_size - 1) // page_size))
        if total == 0:
            return [], total, skills, effective_page
        rows = await self.session.execute(
            scoped.order_by(InterviewSession.updated_at.desc(), InterviewSession.id.desc())
            .offset((effective_page - 1) * page_size)
            .limit(page_size)
        )
        return rows.mappings().all(), total, skills, effective_page

    async def _owned_session(self, session_id: UUID, user: User, *, lock: bool = False):
        profile = await self._student(user)
        criteria = (
            InterviewSession.id == session_id,
            InterviewSession.student_id == profile.id,
            InterviewSession.report_id.is_not(None),
        )
        query = select(InterviewSession).where(*criteria)
        if lock:
            if self.session.get_bind().dialect.name == "sqlite":
                # SQLite has no row-level FOR UPDATE. Take its write lock before
                # inspecting the task association, without changing saved metadata.
                await self.session.execute(
                    update(InterviewSession)
                    .where(*criteria)
                    .values(
                        version=InterviewSession.version, updated_at=InterviewSession.updated_at
                    )
                )
            else:
                query = query.with_for_update()
        row = await self.session.scalar(query.execution_options(populate_existing=True))
        if not row:
            raise AppError("练习不存在或无权访问", code=4046, status_code=404)
        return row

    async def _knowledge_outdated(self, session_row: InterviewSession) -> bool:
        """A saved practice must not keep generating against an old knowledge card.

        Historical questions, answers and feedback stay untouched; only new
        questions/feedback are blocked until the student starts a new session.
        """
        snapshot = list(session_row.knowledge_snapshot or [])
        ids = {str(item.get("knowledgeId")) for item in snapshot if item.get("knowledgeId")}
        if not ids:
            return False
        current = {
            row.knowledge_id: row
            for row in await self.session.scalars(
                select(TechnicalKnowledgeEntry).where(TechnicalKnowledgeEntry.knowledge_id.in_(ids))
            )
        }
        for item in snapshot:
            if not item.get("knowledgeId"):
                continue
            row = current.get(str(item["knowledgeId"]))
            if row is None:
                return True
            # Old snapshots did not retain sourceUrl. Compare the saved fields
            # directly so a digest algorithm upgrade cannot expire a practice.
            if any(
                item[name] != getattr(row, field)
                for field, name in GENERATION_FIELDS.items()
                if name in item
            ):
                return True
        return False

    async def _require_current_knowledge(self, session_row: InterviewSession) -> None:
        if await self._knowledge_outdated(session_row):
            raise AppError(
                "知识依据已更新，请重新开始练习；已保存的旧题目、回答和点评不会被改写。",
                code=4095,
                status_code=409,
            )

    async def _owned_report(self, report_id: UUID, user: User, *, lock: bool = False):
        query = (
            select(MatchReport)
            .join(AnalysisTask, AnalysisTask.id == MatchReport.analysis_task_id)
            .where(
                MatchReport.id == report_id,
                AnalysisTask.created_by == user.id,
                MatchReport.candidate_ref == str(user.id),
            )
        )
        if lock:
            query = query.with_for_update(of=MatchReport)
        report = await self.session.scalar(query)
        if not report:
            raise AppError("报告不存在或无权访问", code=4042, status_code=404)
        return report

    async def _turns(self, session_id: UUID) -> list[InterviewAnswer]:
        rows = list(
            await self.session.scalars(
                select(InterviewAnswer)
                .where(InterviewAnswer.session_id == session_id)
                .order_by(InterviewAnswer.turn_index.asc())
            )
        )
        return rows

    async def create_or_resume(
        self, report_id: UUID, requirement_id: UUID, user: User, *, restart: bool = False
    ) -> tuple[InterviewSession, bool]:
        profile = await self._student(user)
        report = await self._owned_report(report_id, user, lock=True)
        item = await self.session.scalar(
            select(MatchItem).where(
                MatchItem.report_id == report.id,
                MatchItem.requirement_id == requirement_id,
            )
        )
        if not item:
            raise AppError("报告中没有这项要求", code=4047, status_code=404)

        if not restart:
            existing = await self.session.scalar(
                select(InterviewSession)
                .where(
                    InterviewSession.student_id == profile.id,
                    InterviewSession.report_id == report.id,
                    InterviewSession.requirement_id == requirement_id,
                )
                .order_by(InterviewSession.created_at.desc())
                .limit(1)
            )
            if existing:
                return existing, True

        snapshot = item.evidence_snapshot or {}
        evidence = [
            item for item in parse_evidence(snapshot)
            if item.provenance == "portfolio" and item.citation_id.strip()
        ]
        skill = str(snapshot.get("skill") or "")
        knowledge = await search_technical_knowledge(
            self.session, skill=skill, text=str(snapshot.get("requirementTitle") or ""), limit=3
        )
        row = InterviewSession(
            student_id=profile.id,
            job_id=report.job_id,
            status="draft",
            report_id=report.id,
            requirement_id=requirement_id,
            requirement_title=str(snapshot.get("requirementTitle") or ""),
            skill=skill,
            job_title=str((report.job_snapshot or {}).get("title") or ""),
            materials_snapshot=list(report.materials_snapshot or []),
            evidence_snapshot=[entry.public() for entry in evidence],
            knowledge_snapshot=[_snapshot_knowledge(entry) for entry in knowledge],
            current_turn=0,
            max_turns=MAX_TURNS,
        )
        self.session.add(row)
        await self.session.commit()
        await self.session.refresh(row)
        return row, False

    async def _queue(self, session_row, user, operation, turn=None) -> AnalysisTask:
        task = AnalysisTask(
            created_by=user.id,
            task_type="interview_practice",
            status=TaskStatus.PENDING,
            current_step="等待生成练习内容",
            input_snapshot={
                "sessionId": str(session_row.id),
                "turnIndex": turn.turn_index if turn is not None else 0,
                "operation": operation,
                "requirementId": str(session_row.requirement_id),
                "promptVersion": PROMPT_VERSION,
            },
        )
        self.session.add(task)
        await self.session.flush()
        return task

    async def _linked_task(self, task_id: UUID | None) -> AnalysisTask | None:
        if task_id is None:
            return None
        return await self.session.get(AnalysisTask, task_id, populate_existing=True)

    @staticmethod
    def _personal_evidence(row):
        # Existing sessions may include reference projects. They stay readable
        # in history, but cannot supply personal project questions.
        return [
            item for item in row.evidence_snapshot or []
            if item.get("provenance") == "portfolio" and item.get("citationId")
        ]

    def _question_data(self, session_row: InterviewSession) -> tuple[dict, bool]:
        evidence = self._personal_evidence(session_row)
        knowledge = list(session_row.knowledge_snapshot or [])
        data = {
            "jobTitle": session_row.job_title or "",
            "requirement": session_row.requirement_title or "",
            "skill": session_row.skill or "",
            "materials": [
                {
                    "kind": item.get("kind"),
                    "title": item.get("title"),
                    "versionNumber": item.get("versionNumber"),
                }
                for item in (session_row.materials_snapshot or [])
            ],
            "evidence": [
                {
                    "citationId": item.get("citationId"),
                    "filePath": item.get("filePath"),
                    "lineStart": item.get("lineStart"),
                    "lineEnd": item.get("lineEnd"),
                    "snippet": item.get("snippet"),
                }
                for item in evidence
            ],
            "knowledge": [
                {
                    "knowledgeId": item.get("knowledgeId"),
                    "title": item.get("title"),
                    "principle": item.get("principle"),
                    "questionAngles": item.get("questionAngles") or [],
                }
                for item in knowledge
            ],
        }
        return data, bool(evidence)

    async def start(self, session_id: UUID, user: User, *, consent: bool) -> InterviewSession:
        session_row = await self._owned_session(session_id, user, lock=True)
        turns = await self._turns(session_row.id)
        if turns:
            return session_row
        task = await self._linked_task(session_row.question_task_id)
        if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
            return session_row
        await self._require_current_knowledge(session_row)
        if not consent and not session_row.consent_at:
            raise AppError("请先确认允许发送的内容", code=4224, status_code=422)
        if not session_row.knowledge_snapshot and not self._personal_evidence(session_row):
            raise AppError("这项要求缺少出题依据，请先在报告中核对材料", code=4225, status_code=422)
        if session_row.consent_at is None:
            session_row.consent_at = datetime.now(UTC)
            session_row.consent_scope = CONSENT_SCOPE
        session_row.status = "in_progress"
        session_row.failure_reason = None
        await self.session.flush()

        if task:
            await reset_failed_task(self.session, task.id, user)
        else:
            task = await self._queue(session_row, user, "question")
            session_row.question_task_id = task.id
        await self.session.commit()
        return session_row

    async def _turn(self, session_id: UUID, turn_index: int) -> InterviewAnswer | None:
        return await self.session.scalar(
            select(InterviewAnswer)
            .where(
                InterviewAnswer.session_id == session_id,
                InterviewAnswer.turn_index == turn_index,
            )
            .execution_options(populate_existing=True)
        )

    def _feedback_data(self, session_row, turn, previous):
        evidence = self._personal_evidence(session_row)
        # Keep the original question's basis first, without expanding consent.
        focus = set(turn.basis_citation_ids or [])
        evidence.sort(key=lambda item: item["citationId"] not in focus)
        knowledge = list(session_row.knowledge_snapshot or [])
        data = {
            "jobTitle": session_row.job_title or "",
            "requirement": session_row.requirement_title or "",
            "question": turn.question_text or "",
            "answer": turn.answer_text,
            "materials": [
                {"title": item.get("title"), "versionNumber": item.get("versionNumber")}
                for item in (session_row.materials_snapshot or [])
            ],
            "evidence": [
                {
                    "citationId": item.get("citationId"),
                    "filePath": item.get("filePath"),
                    "lineStart": item.get("lineStart"),
                    "lineEnd": item.get("lineEnd"),
                    "snippet": item.get("snippet"),
                    "provenance": item.get("provenance"),
                }
                for item in evidence
            ],
            "knowledge": [
                {
                    "knowledgeId": item.get("knowledgeId"),
                    "title": item.get("title"),
                    "principle": item.get("principle"),
                    "referencePoints": item.get("referencePoints") or [],
                }
                for item in knowledge
            ],
        }
        data["questionCitations"] = [
            item["citationId"] for item in evidence
            if item["citationId"] in (turn.basis_citation_ids or [])
        ]
        data["needsFollowUp"] = turn.turn_index < (session_row.max_turns or MAX_TURNS) - 1
        # Historical consent covered only the current question and answer.
        if session_row.consent_scope != CONSENT_SCOPE:
            previous = []
        data["previousIssues"] = [issue for item in previous for issue in _issue_records(item)]
        data["previousTurns"] = [
            {"question": item.question_text, "answer": item.answer_text} for item in previous
        ]
        return data

    async def _save_feedback(self, session_row, turn, feedback, model_name):
        turn.feedback = feedback
        turn.feedback_citation_ids = feedback["citationIds"]
        turn.feedback_knowledge_ids = feedback["knowledgeIds"]
        turn.feedback_at = datetime.now(UTC)
        turn.state = "feedback"
        turn.failure_reason = None
        turn.ai_model = model_name
        session_row.failure_reason = None

        next_index = (turn.turn_index or 0) + 1
        if next_index >= (session_row.max_turns or MAX_TURNS):
            await self._complete(session_row)
            return
        if not feedback["followUp"] or await self._turn(session_row.id, next_index) is not None:
            return
        self.session.add(
            InterviewAnswer(
                session_id=session_row.id,
                turn_index=next_index,
                kind="follow_up",
                question_text=feedback["followUp"],
                question_focus="追问",
                basis_citation_ids=turn.basis_citation_ids or [],
                basis_knowledge_ids=turn.basis_knowledge_ids or [],
                answer_text="",
                state="question",
                ai_model=model_name,
            )
        )
        session_row.current_turn = next_index

    async def _complete(self, session_row: InterviewSession) -> None:
        turns = await self._turns(session_row.id)
        if any(turn.state != "feedback" for turn in turns):
            return
        session_row.summary = build_summary(turns)
        session_row.status = "completed"
        session_row.completed_at = datetime.now(UTC)
        session_row.current_turn = len(turns)

    async def submit_answer(
        self,
        session_id: UUID,
        turn_index: int,
        answer_text: str,
        client_token: str,
        user: User,
    ) -> InterviewSession:
        session_row = await self._owned_session(session_id, user, lock=True)
        text = (answer_text or "").strip()
        if not text:
            raise AppError("请先输入回答", code=4226, status_code=422)
        if len(text) > MAX_ANSWER_CHARS:
            raise AppError("回答过长，请压缩到 4000 字以内", code=4227, status_code=422)

        duplicate = await self.session.scalar(
            select(InterviewAnswer).where(
                InterviewAnswer.session_id == session_row.id,
                InterviewAnswer.client_token == client_token,
            )
        )
        if duplicate:
            return session_row

        turn = await self._turn(session_row.id, turn_index)
        if not turn:
            raise AppError("这轮问题不存在", code=4048, status_code=404)
        if turn.state != "question" or turn.answer_text:
            # Already answered or already critiqued: never call the model twice.
            return session_row
        if session_row.status != "in_progress":
            raise AppError("本次练习已结束，请查看小结或重新开始", code=4090, status_code=409)
        if turn_index != session_row.current_turn:
            raise AppError("请按顺序回答当前问题", code=4091, status_code=409)

        await self._require_current_knowledge(session_row)
        if session_row.consent_at is None:
            raise AppError("请先确认允许发送的内容", code=4224, status_code=422)
        task = await self._queue(session_row, user, "feedback", turn)
        turn.feedback_task_id = task.id
        turn.answer_text = text
        turn.answered_at = datetime.now(UTC)
        turn.client_token = client_token
        turn.state = "answered"
        turn.version += 1
        await self.session.commit()

        return session_row

    async def retry_feedback(
        self, session_id: UUID, turn_index: int, user: User
    ) -> InterviewSession:
        session_row = await self._owned_session(session_id, user, lock=True)
        turn = await self._turn(session_row.id, turn_index)
        if not turn or not turn.answer_text:
            raise AppError("这轮还没有保存的回答", code=4049, status_code=404)
        if turn.state == "feedback":
            return session_row
        task = await self._linked_task(turn.feedback_task_id)
        if task and task.status in (TaskStatus.PENDING, TaskStatus.RUNNING):
            return session_row
        await self._require_current_knowledge(session_row)
        if session_row.consent_at is None:
            raise AppError("请先确认允许发送的内容", code=4224, status_code=422)
        if task:
            await reset_failed_task(self.session, task.id, user)
        else:
            task = await self._queue(session_row, user, "feedback", turn)
            turn.feedback_task_id = task.id
        turn.state = "answered"
        turn.failure_reason = None
        session_row.failure_reason = None
        await self.session.commit()
        return session_row

    async def view(self, session_id: UUID, user: User) -> dict:
        session_row = await self._owned_session(session_id, user)
        knowledge_outdated = await self._knowledge_outdated(session_row)
        turns = await self._turns(session_row.id)
        evidence_by_id = {
            item.get("citationId"): item for item in (session_row.evidence_snapshot or [])
        }
        knowledge_by_id = {
            item.get("knowledgeId"): item for item in (session_row.knowledge_snapshot or [])
        }

        def citations(ids: list[str]) -> list[dict]:
            return [evidence_by_id[key] for key in ids if key in evidence_by_id]

        def knowledge(ids: list[str]) -> list[dict]:
            return [
                _public_knowledge(knowledge_by_id[key]) for key in ids if key in knowledge_by_id
            ]

        ids = [
            task_id
            for task_id in [
                session_row.question_task_id,
                *(turn.feedback_task_id for turn in turns),
            ]
            if task_id
        ]
        tasks = (
            {
                task.id: task
                for task in await self.session.scalars(
                    select(AnalysisTask).where(AnalysisTask.id.in_(ids))
                )
            }
            if ids
            else {}
        )

        def generation(task):
            return (
                {"id": task.id, "status": task.status, "errorMessage": task.error_message}
                if task
                else None
            )

        question_task = tasks.get(session_row.question_task_id)
        turn_views = []
        for turn in turns:
            feedback = turn.feedback or {}
            task = tasks.get(turn.feedback_task_id)
            failed = task and task.status in {TaskStatus.FAILED, TaskStatus.CANCELLED}
            turn_views.append(
                {
                    "turnIndex": turn.turn_index,
                    "kind": turn.kind or "first",
                    "question": turn.question_text or "",
                    "focus": turn.question_focus or "",
                    "state": "failed" if failed else turn.state or "question",
                    "feedbackTask": generation(task),
                    "answerText": turn.answer_text or None,
                    "answeredAt": turn.answered_at,
                    "failureReason": task.error_message if failed else turn.failure_reason,
                    "citations": citations(turn.basis_citation_ids or []),
                    "knowledge": knowledge(turn.basis_knowledge_ids or []),
                    "feedback": (
                        {
                            "covered": feedback.get("covered") or [],
                            "inconsistent": feedback.get("inconsistent") or [],
                            "conflictDetails": feedback.get("conflictDetails") or [],
                            "missing": feedback.get("missing") or [],
                            "reviewSuggestion": feedback.get("reviewSuggestion") or "",
                            "citations": citations(feedback.get("citationIds") or []),
                            "knowledge": knowledge(feedback.get("knowledgeIds") or []),
                        }
                        if feedback
                        else None
                    ),
                }
            )
        return {
            "id": session_row.id,
            "status": session_row.status,
            "reportId": session_row.report_id,
            "jobId": session_row.job_id,
            "requirementId": session_row.requirement_id,
            "requirementTitle": session_row.requirement_title or "",
            "skill": session_row.skill or "",
            "jobTitle": session_row.job_title or "",
            "materials": session_row.materials_snapshot or [],
            "evidence": session_row.evidence_snapshot or [],
            "knowledge": [
                _public_knowledge(item) for item in (session_row.knowledge_snapshot or [])
            ],
            "knowledgeOutdated": knowledge_outdated,
            "consentAt": session_row.consent_at,
            "consentScope": session_row.consent_scope,
            "currentTurn": session_row.current_turn or 0,
            "maxTurns": session_row.max_turns or MAX_TURNS,
            "summary": (
                {**session_row.summary, **build_summary(turns)}
                if session_row.summary is not None
                and any("issueRecords" in (turn.feedback or {}) for turn in turns)
                else session_row.summary
            ),
            "failureReason": (question_task.error_message if question_task else None)
            or session_row.failure_reason,
            "questionTask": generation(question_task),
            "createdAt": session_row.created_at,
            "updatedAt": session_row.updated_at,
            "turns": turn_views,
        }


async def _call_model(
    factory, task_id, token, provider, *, system, data, max_tokens, input_limit, sequence,
):
    """Persist one priceable request even if parsing or validation fails."""
    start = len(provider.usage_records)
    try:
        raw = await provider.generate_bounded_json(
            system=system, data=data, max_tokens=max_tokens, single_attempt=True,
            input_token_limit=input_limit,
        )
        if len(provider.usage_records) != start + 1 or not provider.usage_records[-1].usage_present:
            raise ValueError("missing provider usage")
        return raw
    finally:
        if len(provider.usage_records) > start and provider.usage_records[start].usage_present:
            usage = provider.usage_records[start].usage
            async with factory() as session:
                session.add(
                    AiUsageLog(
                        analysis_task_id=task_id,
                        model=provider.model,
                        input_tokens=usage.input_tokens,
                        output_tokens=usage.output_tokens,
                        cache_hit_tokens=usage.cache_hit_tokens,
                        latency_ms=usage.latency_ms,
                        unit_price_snapshot={"provider": provider.name, "priceVerified": False},
                        run_token=token,
                        request_seq=sequence,
                    )
                )
                await session.commit()


def _checked_practice(raw, data, first):
    snippets = {item["citationId"]: item["snippet"] for item in data["evidence"]}
    basis = {
        "allowed_citations": set(snippets),
        "allowed_knowledge": {item["knowledgeId"] for item in data["knowledge"]},
        "has_evidence": bool(snippets),
    }
    if first:
        return validate_question(raw, **basis, snippets=snippets)
    return validate_feedback(
        raw, **basis, answer=data["answer"], previous_issues=data["previousIssues"],
        question=data["question"], needs_follow_up=data["needsFollowUp"],
        source_ids=set(data["questionCitations"]), snippets=snippets,
    )


async def execute_interview_task(task_id: UUID, session_factory=None) -> None:
    factory = session_factory or async_session_factory
    async with factory() as session:
        token = await claim_task(session, task_id, step="生成面试练习内容")
    if token is None:
        return
    heartbeat = asyncio.create_task(heartbeat_task(task_id, token, factory))
    try:
        await _run_interview_task(factory, task_id, token)
    finally:
        heartbeat.cancel()
        with suppress(asyncio.CancelledError):
            await heartbeat


async def _run_interview_task(factory, task_id: UUID, token: UUID) -> None:
    async with factory() as session:
        task = await session.get(AnalysisTask, task_id)
        identity = task.input_snapshot
        user_id = task.created_by
    session_id = UUID(identity["sessionId"])
    turn_index = identity["turnIndex"]
    first = identity["operation"] == "question"
    error = None
    diagnostic = None
    stage = "preflight"
    result = None
    model_name = None
    try:
        async with factory() as session:
            service = InterviewPracticeService(session)
            user = await session.get(User, user_id)
            row = await service._owned_session(session_id, user)
            turn = None if first else await service._turn(row.id, turn_index)
            if (
                not row.consent_at
                or (row.question_task_id if first else turn.feedback_task_id) != task_id
            ):
                raise ValueError("任务与练习不一致")
            await service._require_current_knowledge(row)
            allowed, _reason, _stats = await _daily_ai_budget(session, user_id)
            if not allowed:
                raise AppError("今日模型用量已达上限，请稍后重试", code=4292, status_code=429)
            if first:
                data, _ = service._question_data(row)
            else:
                previous = [
                    item for item in await service._turns(row.id) if item.turn_index < turn_index
                ]
                data = service._feedback_data(row, turn, previous)
            data_hash = hashlib.sha256(
                json.dumps(data, ensure_ascii=False, sort_keys=True).encode("utf-8")
            ).hexdigest()
            claimed = await session.execute(
                update(AnalysisTask)
                .where(
                    AnalysisTask.id == task_id,
                    AnalysisTask.run_token == token,
                    AnalysisTask.status == TaskStatus.RUNNING,
                )
                .values(
                    input_snapshot={
                        **identity,
                        "dataHash": data_hash,
                        "promptVersion": PROMPT_VERSION,
                    }
                )
            )
            if claimed.rowcount != 1:
                return
            await session.commit()
        stage = "provider_setup"
        provider = get_ai_provider()
        if not isinstance(provider, OpenAICompatibleProvider):
            raise AppError("模型服务未启用，请联系管理员", code=5032, status_code=503)
        model_name = provider.model
        prompt = QUESTION_PROMPT if first else FEEDBACK_PROMPT
        inputs = settings.ai_per_report_input_token_limit
        outputs = settings.ai_per_report_output_token_limit
        async with asyncio.timeout(settings.ai_workflow_timeout_seconds), _model_semaphore():
            for attempt in (1, 2):
                stage = "provider"
                before = len(provider.usage_records)
                try:
                    raw = await _call_model(
                        factory, task_id, token, provider, system=prompt, data=data,
                        max_tokens=min((720 if first else 1800) * attempt, outputs),
                        input_limit=inputs, sequence=attempt,
                    )
                    stage = "output_validation"
                    result = _checked_practice(raw, data, first)
                    break
                except ValueError as flaw:
                    if isinstance(flaw, QuestionQualityError):
                        hint = str(flaw)
                    elif isinstance(flaw, ProviderOutputTruncatedError):
                        hint = "上次输出超长，每项用短句，写完所有必填字段。"
                    elif not first and str(flaw) == "遗漏项缺少本轮题目原文":
                        hint = (
                            "只检查本轮明确问到又未回应的内容，missing.questionQuote 必须逐字"
                            "连续引用本轮题目至少6个字符。未问及的延伸不列遗漏，可写在复习建议中"
                        )
                    elif _response_format_kind(flaw) or str(flaw) in {
                        "题目格式无效", "题目长度不合适", "题目焦点过长",
                        "点评格式无效", "点评项目格式无效",
                    }:
                        hint = "按指定字段输出完整JSON对象，注意字段类型和长度。"
                    else:
                        raise
                    if (len(provider.usage_records) != before + 1
                            or not provider.usage_records[-1].usage_present):
                        raise
                    usage = provider.usage_records[-1].usage
                    inputs -= usage.input_tokens
                    outputs -= usage.output_tokens
                    if attempt == 2 or min(
                        inputs, outputs, usage.input_tokens, usage.output_tokens
                    ) <= 0:
                        raise
                    async with factory() as session:
                        active = await session.scalar(select(AnalysisTask.id).where(
                            AnalysisTask.id == task_id, AnalysisTask.run_token == token,
                            AnalysisTask.status == TaskStatus.RUNNING,
                        ))
                        if not active:
                            return
                    prompt += f"\n上次没有采用。请重新生成完整 JSON，修正这一点：{hint}。"
                    if first:
                        prompt += (
                            "请从引用中挑一个细节，其他条件保持不变。"
                            "只问一个变化对一个结果的影响，限一句话。"
                        )
    except Exception as exc:
        if stage == "provider_setup" and isinstance(exc, ValueError):
            error = "模型服务配置有误，请联系管理员"
        else:
            error = (exc.message if isinstance(exc, AppError)
                     else _failure_reason(exc, feedback=not first))
        diagnostic = str(exc) if isinstance(exc, PracticeOutputError) else type(exc).__name__

    async with factory() as session:
        service = InterviewPracticeService(session)
        user = await session.get(User, user_id)
        row = await service._owned_session(session_id, user, lock=True)
        turn = None if first else await service._turn(row.id, turn_index)
        linked_id = row.question_task_id if first else turn.feedback_task_id
        if linked_id != task_id:
            return
        if not await finish_task(
            session,
            task_id,
            token,
            status=TaskStatus.FAILED if error else TaskStatus.COMPLETED,
            step="练习生成失败" if error else "练习内容已保存",
            error_message=error,
        ):
            return
        if error:
            row.failure_reason = error
            if turn is not None:
                turn.state = "failed"
                turn.failure_reason = error
        elif first:
            session.add(
                InterviewAnswer(
                    session_id=row.id,
                    turn_index=0,
                    kind="first",
                    question_text=result["question"],
                    question_focus=result["focus"],
                    basis_citation_ids=result["citationIds"],
                    basis_knowledge_ids=result["knowledgeIds"],
                    answer_text="",
                    state="question",
                    ai_model=model_name,
                )
            )
            row.failure_reason = None
        else:
            await service._save_feedback(row, turn, result, model_name)
        await session.commit()
        if diagnostic is not None:
            logger.warning(
                "Interview task failed task_id=%s operation=%s stage=%s reason=%s",
                task_id,
                identity["operation"],
                stage,
                diagnostic,
            )
