"""Recheck saved AI drafts against their own frozen evidence without changing the record."""

from app.agents.contracts import overclaim_flags, plan_deployment_outcome_error
from app.schemas.analysis import CareerTaskPlan, CodeEvidenceView
from app.tools.function_coverage import task_plan_redundant_source_request
from app.tools.task_boundaries import requests_attributed_history, task_boundary_error


def reread_ai_task_plan_warning(
    plan: CareerTaskPlan | None,
    *,
    requirement_title: str,
    evidence_list: list[CodeEvidenceView],
) -> str | None:
    if plan is None:
        return None
    texts = [plan.deliverable, *plan.steps, *plan.acceptance_checks]
    if any(not text.strip() for text in texts):
        return "AI任务草稿格式无效，请重新核对原建议。"
    if task_plan_redundant_source_request(
        plan.model_dump(mode="json", by_alias=True), evidence_list
    ):
        return "AI任务草稿重复要求提交已完整展示的源码，请重新核对。"
    if any(overclaim_flags(text, planned_execution=True) for text in texts) or (
        plan_deployment_outcome_error(plan.deliverable, plan.steps, plan.acceptance_checks)
    ):
        return "AI任务草稿包含未经核实的结论，请对照原始材料与运行记录重新核对。"
    personal = [
        source.snippet for source in evidence_list
        if source.provenance == "portfolio" and source.snippet.strip()
    ]
    # Some older snapshots have no supporting snippets. Do not infer that a shared
    # account existed, or that extracting a person's commits would be possible.
    if not personal and requests_attributed_history(plan.steps, explicit_history=True):
        return "缺少可核对的个人提交记录，请先确认能否区分作者，再采用这份任务草稿。"
    if task_boundary_error(
        deliverable=plan.deliverable,
        steps=plan.steps,
        acceptance_checks=plan.acceptance_checks,
        personal_source_texts=personal,
        requirement_title=requirement_title,
        enforce_completeness=True,
    ):
        return "请重新核对这份AI任务草稿的材料依据、岗位要求、操作步骤与验收条件。"
    return None
