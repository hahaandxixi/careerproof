"""Generate an optional draft only from the current interviewer's selected tags."""
import asyncio
import re
from datetime import UTC, datetime

from sqlalchemy import select

from app.agents.evidence_workflow import _model_semaphore
from app.agents.provider import OpenAICompatibleProvider, get_ai_provider
from app.core.config import settings
from app.core.exceptions import AppError
from app.models.analysis import AnalysisTask
from app.models.enums import MembershipRole, TaskStatus
from app.models.recruitment import HiringRound
from app.models.scheduling import SchedulingRequest
from app.services.application_scope import TEAM_CONSENT
from app.services.budget.usage import _daily_ai_budget
from app.services.interview_assessments import has_finished_interview, uses_two_cards
from app.services.model_usage import add_usage
from app.services.workspace import require_workspace

TAGS = {
    "hr": {"乐观", "内向", "表达清晰", "善于倾听", "应变灵活", "主动学习", "有责任心", "需要引导"},
    "technical": {
        "思路清晰",
        "熟悉实现",
        "能讲取舍",
        "考虑边界",
        "定位问题",
        "测试明确",
        "原理待深入",
        "测试待补",
    },
}

PROMPT = """你为一位面试官整理其本人选中的评价标签。\
只返回 JSON 对象 {"comment":"一段简洁自然的中文面试评语"}。
仅改写所选标签，合并相关内容，保留每项含义和程度，不列清单，不原样罗列。不写标题。
只描述本次面试给人的印象，不能虚构具体事件、问答、项目、经历、工具、数字、原因、他人意见、录用建议或改进方案。
不要把内向解释成沟通能力差，不推断性格成因。仅选一项也只表达该项。最多一百二十字。"""


async def _authorize(service, application_id, number, actor, payload):
    session = service.session
    role = MembershipRole.HR if payload.side == "hr" else MembershipRole.REVIEWER
    if (await require_workspace(session, actor))[1] != role:
        raise AppError("请使用本人评分身份", status_code=403, code=4033)
    item, job = await service._locked(application_id, actor, payload, role)
    denied = AppError("本轮无法继续起草，请刷新评分页", status_code=409, code=4098)
    slot = await session.scalar(select(HiringRound).where(
        HiringRound.application_id == application_id, HiringRound.round_number == number,
        HiringRound.enterprise_id == job.enterprise_id,
    ).execution_options(populate_existing=True))
    if (
        not slot
        or slot.status not in ("pending", "draft")
        or item.hr_archived_at
        or item.review_decision
    ):
        raise denied
    if item.consent_version != TEAM_CONSENT:
        if role != MembershipRole.HR or slot.scores is not None:
            raise denied
        await service._check_request(item, legacy=True)
        return
    meeting = await session.scalar(
        select(SchedulingRequest)
        .where(
            SchedulingRequest.application_id == application_id,
            SchedulingRequest.round_number == number,
            SchedulingRequest.enterprise_id == job.enterprise_id,
            SchedulingRequest.status.in_(("invited", "confirmed")),
        )
        .execution_options(populate_existing=True)
    )
    if not meeting or not uses_two_cards(item, slot) or not has_finished_interview(slot):
        raise denied
    if role == MembershipRole.HR:
        if meeting.assignee_hr_id != actor.id or item.assigned_hr_id != actor.id:
            raise denied
    elif meeting.interviewer_id != actor.id or slot.interviewer_id != actor.id:
        raise denied
    card = (slot.assessments or {}).get(payload.side, {})
    if card.get("status") == "submitted" or card.get("actorId", str(actor.id)) != str(actor.id):
        raise denied


async def rating_comment(service, application_id, number, actor, payload):
    if not payload.external_ai_consent or not set(payload.tags) <= TAGS[payload.side]:
        raise AppError("请确认仅发送本人的评语标签", status_code=422, code=4221)
    session = service.session
    await _authorize(service, application_id, number, actor, payload)
    allowed, _, _ = await _daily_ai_budget(session, actor.id)
    if not allowed:
        raise AppError("今日模型用量已达上限，可手写评语", status_code=429, code=4292)
    task = AnalysisTask(
        created_by=actor.id,
        task_type="rating_comment",
        status=TaskStatus.RUNNING,
        input_snapshot={
            "applicationId": str(application_id),
            "round": number,
            "side": payload.side,
        },
        started_at=datetime.now(UTC),
        current_step="起草面试评语",
    )
    session.add(task)
    await session.commit()
    provider = None
    comment = ""
    try:
        provider = get_ai_provider()
        if not isinstance(provider, OpenAICompatibleProvider):
            raise ValueError("model unavailable")
        async with asyncio.timeout(settings.ai_workflow_timeout_seconds), _model_semaphore():
            raw = await provider.generate_bounded_json(
                system=PROMPT,
                data={"tags": list(dict.fromkeys(payload.tags))},
                single_attempt=True,
                input_token_limit=settings.ai_per_report_input_token_limit,
                max_tokens=min(600, settings.ai_per_report_output_token_limit),
            )
        value = raw.get("comment")
        if (
            provider.usage_records
            and provider.usage_records[-1].usage_present
            and isinstance(value, str)
            and 3 <= len(value.strip()) <= 160
            and not re.search(
                r"[0-9a-zA-Z\n]|录用|淘汰|通过面试|项目|曾经|举例|例如|比如|公司|实习|工作经历",
                value.strip(),
            )
        ):
            comment = value.strip()
    except Exception:
        # Never turn a model failure into a saved note or a simulated response.
        comment = ""
    finally:
        add_usage(session, provider, task)
        task.status = TaskStatus.COMPLETED if comment else TaskStatus.FAILED
        task.completed_at = datetime.now(UTC)
        task.progress = 100
        task.current_step = "评语已起草" if comment else "评语生成失败"
        await session.commit()
    if not comment:
        raise AppError("AI 生成失败，可重试或手写评语", status_code=503, code=5031)
    await _authorize(service, application_id, number, actor, payload)
    return {"comment": comment, "model": provider.model, "taskId": str(task.id)}
