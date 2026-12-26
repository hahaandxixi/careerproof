from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, replace

import httpx
from pydantic import ValidationError

from app.agents.contracts import (
    DRAFT_EXAMPLE_INVALID_PREFIX,
    EvidenceAnalysis,
    EvidenceCandidate,
    FileSourceCoverage,
    FunctionSourceCoverage,
    HistoryToolCall,
    ModelUsage,
    RequirementEvidenceContext,
    RetrievalToolCall,
    attach_bounded_facts,
    implementation_conflict,
    plan_verifier,
    validate_grounded_analysis,
)
from app.agents.evidence_scope import qualify_analysis
from app.agents.provider import (
    SALVAGE_FEEDBACK_PREFIX,
    OpenAICompatibleProvider,
    ProviderInputBudgetError,
    ProviderOutputBudgetError,
    ProviderOutputTruncatedError,
    get_ai_provider,
)
from app.core.config import settings
from app.services.ai_budget import BudgetAdmissionError
from app.tools.directed_retrieval import can_search_frozen_sources, search_frozen_sources
from app.tools.evidence_context import source_key
from app.tools.evidence_levels import _rule_classification
from app.tools.evidence_quota import EvidenceQuotaPolicy
from app.tools.evidence_selection import (
    assertion_relevance,
    relevant_sources,
    select_test_context,
)
from app.tools.function_coverage import file_coverage, function_coverage
from app.tools.matcher import MatchResult
from app.tools.skill_rubric import rubric_for

logger = logging.getLogger(__name__)

# A batch answer that fails locally on a few requirements is repaired item by
# item; a broadly broken answer still goes through the single full repair.
_SALVAGE_REASON_LIMIT = 160


@dataclass(frozen=True, slots=True)
class EvidenceWorkflowOutcome:
    contexts: list[RequirementEvidenceContext]
    analysis: EvidenceAnalysis | None
    provider: str
    model: str | None
    fallback_used: bool
    fallback_reason: str | None
    skipped_reason: str | None = None
    attempted_usage: ModelUsage | None = None
    failure_stage: str | None = None
    repaired: bool = False
    tool_calls: tuple[dict, ...] = ()
    request_count: int = 0
    json_repair_count: int = 0
    model_requirement_count: int = 0
    provider_finish_reason: str | None = None
    retrieval_result: MatchResult | None = None
    planning_skipped_reason: str | None = None
    input_budget_stop: dict | None = None
    input_preflights: tuple[dict, ...] = ()
    failure_type: str | None = None
    guard_interceptions: tuple[dict, ...] = ()


_MODEL_SEMAPHORE: asyncio.Semaphore | None = None
_MODEL_SEMAPHORE_SIZE: int | None = None
_MODEL_SEMAPHORE_LOOP: asyncio.AbstractEventLoop | None = None


def _model_semaphore() -> asyncio.Semaphore:
    """One process-wide model gate, rebuilt per event loop.

    A semaphore that starts waiting on a closed loop raises "Event loop is
    closed", which pytest hits when tests use separate loops. The gate is
    therefore bound to the loop that created it: a new loop gets a fresh gate
    (the last one is still exposed through the module globals).
    """
    global _MODEL_SEMAPHORE, _MODEL_SEMAPHORE_SIZE, _MODEL_SEMAPHORE_LOOP
    try:
        loop: asyncio.AbstractEventLoop | None = asyncio.get_running_loop()
    except RuntimeError:  # No loop yet: an unbound gate is still valid.
        loop = None
    stale = _MODEL_SEMAPHORE_LOOP is not None and _MODEL_SEMAPHORE_LOOP is not loop
    if (
        _MODEL_SEMAPHORE is None
        or settings.ai_model_concurrency != _MODEL_SEMAPHORE_SIZE
        or stale
    ):
        _MODEL_SEMAPHORE = asyncio.Semaphore(settings.ai_model_concurrency)
        _MODEL_SEMAPHORE_SIZE = settings.ai_model_concurrency
        _MODEL_SEMAPHORE_LOOP = loop
    return _MODEL_SEMAPHORE


async def _notify(progress: Callable[[str], Awaitable[None]] | None, message: str) -> None:
    if progress:
        await progress(message)


def build_evidence_contexts(
    result: MatchResult,
    *,
    max_evidence: int = 3,
    quota: EvidenceQuotaPolicy | None = None,
) -> list[RequirementEvidenceContext]:
    """One prompt-shaped context per requirement, under the shared quota.

    ``max_evidence`` caps direct detector evidence (the historical name is kept
    for callers and saved tests); retrieval candidates keep their reserved slot
    so a detector with two or more hits cannot starve semantic/lexical recall.
    """
    if max_evidence < 1 or max_evidence > 3:
        raise ValueError("max_evidence must be between 1 and 3")
    policy = quota or EvidenceQuotaPolicy.from_settings(max_evidence)
    contexts: list[RequirementEvidenceContext] = []
    for requirement_index, item in enumerate(result.items, 1):
        ordered = (
            select_test_context(
                item.evidence_list, max_evidence, requirement_title=item.requirement_title,
                direct_limit=quota.direct_limit if quota is not None else None,
            )
            if item.skill.lower() in {"pytest", "py.test"}
            else relevant_sources(item.evidence_list, item.requirement_title)
        )
        evidence = [
            EvidenceCandidate(
                citation_id=f"R{requirement_index}-E{evidence_index}",
                file_path=source.file_path,
                line_start=source.line_start,
                line_end=source.line_end,
                evidence_type=source.evidence_type,
                strength=source.strength,
                snippet=source.snippet,
                context_complete=source.context_complete,
                unit_complete=source.unit_complete,
                truncated_lines=source.truncated_lines,
                context_note=source.context_note,
                provenance=source.provenance,
                function_line_start=source.function_line_start,
                function_line_end=source.function_line_end,
                source_line_count=source.source_line_count,
            )
            for evidence_index, source in enumerate(policy.select(ordered), 1)
            if source.snippet.strip()
        ]
        # Check the complete personal snapshot locally, including hits omitted
        # by the three-source prompt quota. No additional text leaves the site.
        conflict = item.verdict in {"claimed_only", "gap"} and any(
            re.search(r"(?:未|没有)(?:实现|接入)", e.snippet)
            for e in item.evidence_list if e.provenance == "portfolio"
        ) and (
            any(implementation_conflict(item.skill, e.snippet)
                for e in item.evidence_list if e.provenance == "portfolio")
            or any(implementation_conflict(item.skill, src.file.content)
                   for src in result.retrieval_sources)
        )
        contexts.append(
            RequirementEvidenceContext(
                requirement_id=str(item.requirement_id),
                implementation_conflict=conflict,
                requirement_title=item.requirement_title,
                skill=item.skill,
                verdict=item.verdict,
                rule_score=item.rule_base_score,
                claimed=item.claimed,
                claim_text=item.claim_text[:500] if item.claim_text else None,
                evidence=evidence,
                rating_rubric=rubric_for(item.skill),
                function_source_coverage=function_coverage(evidence),
                file_source_coverage=file_coverage(evidence),
                rating_ceiling=_rule_classification(
                    {"skill": item.skill, "evidenceList": [e.model_dump() for e in evidence]},
                    item.verdict,
                    include_candidates=True,
                )["evidence_level"],
            )
        )
    return contexts


def citation_for_source(context: RequirementEvidenceContext | None, source) -> str | None:
    if context is None:
        return None
    return next(
        (
            e.citation_id
            for e in context.evidence
            if source_key(e) == source_key(source) and e.snippet == source.snippet
        ),
        None,
    )


def novel_source_lines(candidate, evidence: list[EvidenceCandidate]) -> int:
    """Count nonblank candidate lines absent from already shown source ranges."""
    covered = {
        line
        for entry in evidence
        if entry.file_path == candidate.file_path
        for line in range(entry.line_start, entry.line_end + 1)
    }
    return sum(
        bool(text.strip()) and line not in covered
        for line, text in enumerate(candidate.snippet.splitlines(), candidate.line_start)
    )


def execute_retrieval_tool(
    result: MatchResult,
    contexts: list[RequirementEvidenceContext],
    call: RetrievalToolCall,
) -> tuple[list[RequirementEvidenceContext], dict]:
    """Execute one model-selected lookup over the current upload's bounded candidates."""
    context_index = next(
        (
            index
            for index, context in enumerate(contexts)
            if context.requirement_id == call.requirement_id
        ),
        None,
    )
    if context_index is None:
        raise ValueError("retrieval tool targeted an unknown requirement")
    context = contexts[context_index]
    total_limit = EvidenceQuotaPolicy.from_settings().total_limit
    if len(context.evidence) >= total_limit:
        raise ValueError("retrieval tool cannot exceed three citations per requirement")
    result_index = next(
        (
            index
            for index, entry in enumerate(result.items)
            if str(entry.requirement_id) == call.requirement_id
        ),
        None,
    )
    item = result.items[result_index] if result_index is not None else None
    if item is None:
        raise ValueError("retrieval tool requirement is absent from the match result")
    existing = {source_key(entry) for entry in context.evidence}
    candidates = [
        entry
        for entry in relevant_sources(item.evidence_list, item.requirement_title)
        if source_key(entry) not in existing and novel_source_lines(entry, context.evidence)
    ]
    tokens = set(re.findall(r"[A-Za-z0-9_]+|[\u4e00-\u9fff]{2,}", call.query.lower()))

    seeks_test = bool(re.search(r"测试|用例|断言|\b(?:pytest|tests?|assert)\b", call.query, re.I))

    def relevance(candidate) -> tuple[int, int, int, int]:
        text = " ".join(
            (candidate.file_path, candidate.evidence_type, candidate.snippet, candidate.explanation)
        ).lower()
        return (
            (assertion_relevance(candidate, item.requirement_title) or 0) if seeks_test else 0,
            sum(token in text for token in tokens),
            novel_source_lines(candidate, context.evidence),
            len(candidate.snippet),
        )

    selected = max(candidates, key=relevance) if candidates else None
    event = {
        "tool": "retrieve_more_evidence",
        "requirementId": call.requirement_id,
        "query": call.query,
        "resultCount": 1 if selected else 0,
        "status": "completed" if selected else "no_result",
        "scope": "current-upload-index",
    }
    if selected is None:
        return contexts, event
    evidence = [
        *context.evidence,
        EvidenceCandidate(
            citation_id=f"R{result_index + 1}-E{len(context.evidence) + 1}",
            file_path=selected.file_path,
            line_start=selected.line_start,
            line_end=selected.line_end,
            evidence_type=selected.evidence_type,
            strength=selected.strength,
            snippet=selected.snippet,
            context_complete=selected.context_complete,
            unit_complete=selected.unit_complete,
            truncated_lines=selected.truncated_lines,
            context_note=selected.context_note,
            provenance=selected.provenance,
            function_line_start=selected.function_line_start,
            function_line_end=selected.function_line_end,
            source_line_count=selected.source_line_count,
        ),
    ]
    updated = context.model_copy(
        update={
            "evidence": evidence,
            "file_source_coverage": [
                FileSourceCoverage.model_validate(coverage) for coverage in file_coverage(evidence)
            ],
            "function_source_coverage": [
                FunctionSourceCoverage.model_validate(coverage)
                for coverage in function_coverage(evidence)
            ],
            "rating_ceiling": _rule_classification(
                {
                    "skill": context.skill,
                    "evidenceList": [entry.model_dump() for entry in evidence],
                },
                context.verdict,
                include_candidates=True,
            )["evidence_level"],
        }
    )
    copied = list(contexts)
    copied[context_index] = updated
    event["citationId"] = evidence[-1].citation_id
    return copied, event


def has_retrieval_candidate(
    result: MatchResult, contexts: list[RequirementEvidenceContext]
) -> bool:
    """Avoid paying for a planner call when the local index has nothing new to return."""
    by_requirement = {context.requirement_id: context for context in contexts}
    total_limit = EvidenceQuotaPolicy.from_settings().total_limit
    for item in result.items:
        context = by_requirement.get(str(item.requirement_id))
        if context is None or len(context.evidence) >= total_limit:
            continue
        existing = {source_key(entry) for entry in context.evidence}
        if can_search_frozen_sources(result.retrieval_sources, context.evidence) or any(
            source_key(entry) not in existing and novel_source_lines(entry, context.evidence)
            for entry in relevant_sources(item.evidence_list, item.requirement_title)
        ):
            return True
    return False


def eligible_retrieval_contexts(
    result: MatchResult, contexts: list[RequirementEvidenceContext]
) -> list[RequirementEvidenceContext]:
    return [context for context in contexts if has_retrieval_candidate(result, [context])]


def _fallback_reason(exc: Exception) -> str:
    if isinstance(exc, BudgetAdmissionError):
        return "budget_admission"
    if isinstance(exc, ProviderInputBudgetError):
        return "input_token_limit"
    if isinstance(exc, ProviderOutputBudgetError):
        return "output_token_limit"
    if isinstance(exc, ProviderOutputTruncatedError):
        return "output_token_limit"
    if isinstance(exc, TimeoutError | httpx.TimeoutException):
        return "timeout"
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        if status in {401, 403}:
            return "authentication"
        if status == 429:
            try:
                if str(exc.response.json().get("error", {}).get("code")) == "1305":
                    return "provider_busy"
            except (ValueError, AttributeError, TypeError):
                pass
            return "rate_limit"
        return "provider_http_error"
    if isinstance(exc, httpx.NetworkError):
        return "network"
    if isinstance(exc, ValidationError | ValueError | KeyError | TypeError):
        return "invalid_output_or_config"
    return "provider_error"


def _contexts_by_unique_id(
    contexts: list[RequirementEvidenceContext],
) -> dict[str, RequirementEvidenceContext]:
    by_id: dict[str, RequirementEvidenceContext] = {}
    for context in contexts:
        if context.requirement_id in by_id:
            raise ValueError("duplicate requirement ids in request")
        by_id[context.requirement_id] = context
    return by_id


_STRUCTURAL_ID_FAILURE_REASONS = frozenset(
    {
        "duplicate requirement ids in request",
        "duplicate requirement_id in answer",
        "unknown requirement_id",
    }
)


def item_validation_failures(
    contexts: list[RequirementEvidenceContext], analysis: EvidenceAnalysis,
    result: MatchResult | None = None,
) -> dict[str, str]:
    """Validate each answer item on its own so one bad item cannot sink a batch.

    The whole-batch validator stays authoritative; this only locates which
    requirements would fail it, including requirements the model omitted.
    Duplicate or unknown requirement IDs are structural failures: every copy
    is rejected rather than choosing one owner for the answer.
    """
    from app.agents.contracts import validate_grounded_analysis

    by_id = _contexts_by_unique_id(contexts)
    counts: dict[str, int] = {}
    for item in analysis.items:
        counts[item.requirement_id] = counts.get(item.requirement_id, 0) + 1
    failures: dict[str, str] = {}
    present: set[str] = set()
    for item in analysis.items:
        requirement_id = item.requirement_id
        present.add(requirement_id)
        if counts[requirement_id] > 1:
            failures[requirement_id] = "duplicate requirement_id in answer"
            continue
        context = by_id.get(requirement_id)
        if context is None:
            failures[requirement_id] = "unknown requirement_id"
            continue
        # The summary is validated once for the batch, independently of each answer.
        subset = analysis.model_copy(update={"items": [item], "summary": "逐项核验"})
        try:
            if result is not None:
                qualify_analysis(subset, result, [context])
            validate_grounded_analysis([context], subset, enforce_plan_completeness=True)
        except ValueError as exc:
            failures[requirement_id] = str(exc)[:_SALVAGE_REASON_LIMIT]
    for context in contexts:
        if context.requirement_id not in present:
            failures[context.requirement_id] = "the answer omitted this requirement"
    return failures


def merge_salvaged_analysis(
    contexts: list[RequirementEvidenceContext],
    original: EvidenceAnalysis,
    salvaged: EvidenceAnalysis,
    target_ids: set[str],
) -> EvidenceAnalysis:
    """Keep every validated item and replace only the repaired requirements.

    Duplicate or unowned IDs are rejected rather than dropped or merged, so a
    malformed repair cannot silently overwrite the valid part of a report.
    """
    context_ids = [context.requirement_id for context in contexts]
    if len(context_ids) != len(set(context_ids)):
        raise ValueError("duplicate requirement ids in request")
    expected = set(context_ids)
    if not set(target_ids) <= expected:
        raise ValueError("AI salvage targeted an unknown requirement")
    original_ids = [item.requirement_id for item in original.items]
    if len(original_ids) != len(set(original_ids)):
        raise ValueError("AI analysis contains duplicate requirement IDs")
    if not set(original_ids) <= expected:
        raise ValueError("AI analysis requirement IDs do not match the request")
    salvaged_ids = [item.requirement_id for item in salvaged.items]
    if len(salvaged_ids) != len(set(salvaged_ids)):
        raise ValueError("AI analysis contains duplicate requirement IDs")
    if set(salvaged_ids) != set(target_ids):
        raise ValueError("AI salvage requirement IDs do not match the failed requirements")
    patched = {item.requirement_id: item for item in salvaged.items}
    merged = []
    for item in original.items:
        if item.requirement_id in target_ids:
            merged.append(patched.pop(item.requirement_id))
        else:
            merged.append(item)
    merged.extend(patched.values())
    order = {context.requirement_id: index for index, context in enumerate(contexts)}
    merged.sort(key=lambda item: order.get(item.requirement_id, len(order)))
    merged_ids = [item.requirement_id for item in merged]
    if len(merged_ids) != len(set(merged_ids)):
        raise ValueError("AI analysis contains duplicate requirement IDs")
    if set(merged_ids) != expected:
        raise ValueError("AI analysis requirement IDs do not match the request")
    return original.model_copy(update={"items": merged})


def _add_usage(left: ModelUsage, right: ModelUsage) -> ModelUsage:
    return left.model_copy(
        update={
            "input_tokens": left.input_tokens + right.input_tokens,
            "output_tokens": left.output_tokens + right.output_tokens,
            "cache_hit_tokens": left.cache_hit_tokens + right.cache_hit_tokens,
            "latency_ms": left.latency_ms + right.latency_ms,
        }
    )


def _usage_since(
    provider: object,
    before_count: int,
    response: EvidenceAnalysis | None = None,
) -> ModelUsage | None:
    """Prefer the response's usage; fall back to ledger records for one call.

    The real provider reports both the returned usage and usage_records, so
    reading both would double count. Scripted providers may expose only one.
    """
    if isinstance(response, EvidenceAnalysis):
        return response.usage
    records = getattr(provider, "usage_records", None)
    if not isinstance(records, list) or len(records) <= before_count:
        return None
    total: ModelUsage | None = None
    for record in records[before_count:]:
        usage = getattr(record, "usage", None)
        if isinstance(usage, ModelUsage):
            total = usage if total is None else _add_usage(total, usage)
    return total


_REBUILD_FALLBACK_SUMMARY = (
    "模型输出未全部通过校验，已保留通过校验的要求项，其余要求采用本地规则结果。"
)


def _trusted_rule_summary(result: MatchResult) -> str:
    candidate = getattr(result, "summary", None)
    if isinstance(candidate, str):
        text = candidate.strip()
        if text and len(text) <= 2000:
            return text
    return _REBUILD_FALLBACK_SUMMARY


def _retained_valid_items(
    contexts: list[RequirementEvidenceContext],
    analysis: EvidenceAnalysis,
    result: MatchResult | None,
) -> list:
    """Return only uniquely owned items that pass per-item validation."""
    from app.agents.contracts import validate_grounded_analysis

    by_id = _contexts_by_unique_id(contexts)
    counts: dict[str, int] = {}
    for item in analysis.items:
        counts[item.requirement_id] = counts.get(item.requirement_id, 0) + 1
    retained = []
    for item in analysis.items:
        requirement_id = item.requirement_id
        if counts[requirement_id] != 1:
            continue
        context = by_id.get(requirement_id)
        if context is None:
            continue
        subset = analysis.model_copy(update={"items": [item], "summary": "逐项核验"})
        try:
            if result is not None:
                qualify_analysis(subset, result, [context])
            validate_grounded_analysis([context], subset, enforce_plan_completeness=True)
        except ValueError:
            continue
        retained.append(item)
    order = {context.requirement_id: index for index, context in enumerate(contexts)}
    retained.sort(key=lambda item: order[item.requirement_id])
    return retained


def _rebuild_partial_analysis(
    contexts: list[RequirementEvidenceContext],
    analysis: EvidenceAnalysis,
    result: MatchResult | None,
) -> EvidenceAnalysis | None:
    """Keep validated items and replace model prose with the trusted rule summary."""
    retained = _retained_valid_items(contexts, analysis, result)
    if not retained:
        return None
    summary = (
        _trusted_rule_summary(result)
        if result is not None
        else _REBUILD_FALLBACK_SUMMARY
    )
    return analysis.model_copy(update={"summary": summary, "items": retained})


def salvage_applicable(
    contexts: list[RequirementEvidenceContext], failures: dict[str, str]
) -> bool:
    """Keep validated siblings even when most of the other items need repair."""
    return (
        bool(failures)
        and len(failures) < len(contexts)
        and not any(reason in _STRUCTURAL_ID_FAILURE_REASONS for reason in failures.values())
    )


async def _salvage_failed_items(
    provider: OpenAICompatibleProvider,
    result: MatchResult,
    contexts: list[RequirementEvidenceContext],
    analysis: EvidenceAnalysis,
    validation_error: ValueError,
    failures: dict[str, str],
    *,
    input_token_limit: int,
    output_token_limit: int,
    observed_responses: list[EvidenceAnalysis] | None = None,
) -> EvidenceAnalysis | None:
    """Re-ask only for the failed requirements and merge the repaired items."""
    from app.agents.contracts import validate_grounded_analysis

    failed_contexts = [
        context for context in contexts if context.requirement_id in failures
    ]
    subset = analysis.model_copy(
        update={
            "items": [
                item for item in analysis.items if item.requirement_id in failures
            ]
        }
    )
    feedback = SALVAGE_FEEDBACK_PREFIX + "；".join(
        f"{requirement_id}: {reason} {_repair_hint(reason)}".rstrip()
        for requirement_id, reason in failures.items()
    )
    root = str(validation_error)
    if not (
        root.startswith(DRAFT_EXAMPLE_INVALID_PREFIX)
        and root in failures.values()
    ):
        feedback += f"。原始校验：{root[:_SALVAGE_REASON_LIMIT]}"
    salvaged = await provider.analyze_evidence(
        contexts=failed_contexts,
        validation_feedback=feedback,
        previous_analysis=subset,
        input_token_limit=input_token_limit,
        output_token_limit=output_token_limit,
    )
    if observed_responses is not None:
        observed_responses.append(salvaged)
    salvaged = qualify_analysis(salvaged, result, failed_contexts)
    validate_grounded_analysis(failed_contexts, salvaged, enforce_plan_completeness=True)
    merged = merge_salvaged_analysis(contexts, analysis, salvaged, set(failures))
    validate_grounded_analysis(contexts, merged, enforce_plan_completeness=True)
    return merged.model_copy(update={"usage": salvaged.usage})


_GUARD_REASON_MAP = (
    ("draft_example_invalid", "draft_example_invalid"),
    ("contradicted an explicit job requirement", "explicit_requirement"),
    ("omitted the information gap", "missing_gap"),
    ("omitted the evidence suggestion", "missing_suggestion"),
    ("absence claim exceeds the supplied evidence scope", "source_scope"),
    ("unsupported ability or execution claim", "overclaim"),
    ("overclaims", "overclaim"),
    ("substitutes group or reference", "source_substitution"),
    ("shared-account", "shared_account_extraction"),
    ("missing implementation", "missing_implementation"),
    ("deployment or runtime", "deployment_outcome"),
    ("without a runtime-record step", "deployment_outcome"),
    ("executed runtime or test proof", "deployment_outcome"),
    ("lru_cache", "cache_mechanism"),
    ("write/invalidation", "cache_mechanism"),
    ("too vague", "vague_plan"),
    ("generic filler", "vague_plan"),
    ("subjective", "vague_plan"),
    ("compound requirement", "compound_omission"),
    ("citation", "citation_bound"),
    ("exceeds evidence ceiling", "citation_bound"),
    ("disagrees with criterion", "citation_bound"),
    ("prerequisites are inconsistent", "citation_bound"),
)


def _guard_reason_code(reason: str) -> str:
    lowered = reason.lower()
    for needle, code in _GUARD_REASON_MAP:
        if needle in lowered:
            return code
    return "schema_or_scope"


_CLAIM_GUIDANCE = {
    "AI citation does not establish the numeric result": (
        "numeric_result", "所有字段只说测试检查什么或响应代表什么，不宣称函数输出。删去返回值数字。"
    ),
    "AI citation lacks the claimed database write": (
        "database_write", "请逐项核对引用，只有含直接写入语句的引用才能描述写入数据库。"
        "摘要、缺口和各判据理由都只写可见字段、查询或断言，不用入库、落库或写库描述测试。"
    ),
    "AI citation lacks the claimed null filter": (
        "null_filter", "区分空值替换、非法值校验与过滤，不能把处理空值说成删除记录。"
    ),
    "AI criterion citations cannot support this evidence tier": (
        "criterion_source", "每个成立的操作或任务都必须单独引用直接实现，只有候选时设为false。"
    ),
    "AI rating exceeds evidence ceiling": (
        "level_limit", "先核对本项上限，超过上限的判据设为false，理由只写还缺什么。"
    ),
    "AI rating cites evidence outside the item citations": (
        "item_sources", "将三个判据引用的编号去重后放入同一项citation_ids。"
    ),
}


def _guard_log_reason(reason: str) -> str:
    # Only fixed labels are safe here. Errors may carry excerpts and identifiers.
    return _CLAIM_GUIDANCE[reason][0] if reason in _CLAIM_GUIDANCE else _guard_reason_code(reason)


def _repair_hint(reason: str) -> str:
    """Describe a concrete repair without forwarding model prose or granting a new citation."""
    if reason in _CLAIM_GUIDANCE:
        return _CLAIM_GUIDANCE[reason][1]
    code = _guard_reason_code(reason)
    if code == "citation_bound":
        return (
            "只引用本要求允许的编号。每个成立的判据须单独引用，"
            "且引用必须也在该项引用内。无实证的判据设为不成立，"
            "等级取从相关性开始连续成立的项数且不得超过上限。"
        )
    if code == "draft_example_invalid":
        return (
            "按本地校验给出的原因修正 task_plan 的待测假设样例："
            "保留原有任务边界，只写真实函数调用、完整字面量参数和准确预期输出或异常类名，"
            "不写实测结论或多余解释。"
        )
    if code == "overclaim":
        return (
            "仅explanation能按当前无冲突的原文转述局限。其余字段不复述局限和否定，"
            "只写还需什么材料。"
            "未看到完整代码只能写“当前片段还不能确认”，不得据此断言功能未实现或求职者不会做。"
            "只写静态可见的操作与可核验的待测计划。删去已运行、已通过、运行成功、"
            "测试全部通过、已验证、已实现及本人负责、参与或贡献等能力或贡献断言；"
            "建议仅写待补充、待运行、待核验。补证草稿列出具体待测输入、手算预期、"
            "记录文件格式及输入、预期、实测、差异四字段，实测和差异留待核验；"
            "所有数字只作明确标注的待测假设，不写成现有证据或实际结果。"
        )
    return ""


_FORMAT_REPAIR_FEEDBACK = (
    "上一次输出未通过本地响应格式校验；不提供原始内容，只按固定格式重新生成。"
    "只返回一个合法JSON对象，不要Markdown代码围栏或额外文字；顶层含summary和items，"
    "每个items元素先写confidence、rating，最后写task_plan，三者同属该元素，"
    "不得把confidence或rating放进task_plan，字段层级与顺序按response_shape，不得添加未定义字段。"
)
_CONTENT_FORMAT_ERROR_PREFIXES = (
    "Provider message content is not valid JSON",
    "Provider message content must be a JSON object",
    "Provider message content must be a JSON string",
    "Provider response does not contain message content",
)


def _response_format_kind(exc: BaseException) -> str | None:
    """Classify only confirmed model-output contract failures, never transport/budget errors."""
    if isinstance(
        exc,
        ProviderInputBudgetError | ProviderOutputBudgetError | ProviderOutputTruncatedError,
    ):
        return None
    if isinstance(exc, ValidationError):
        return "schema"
    if isinstance(exc, ValueError) and any(
        str(exc).startswith(prefix) for prefix in _CONTENT_FORMAT_ERROR_PREFIXES
    ):
        return "json"
    return None


def _full_repair_feedback(validation_error: ValueError, failures: dict[str, str]) -> str:
    root = str(validation_error)
    if root.startswith(DRAFT_EXAMPLE_INVALID_PREFIX) and failures:
        lines = [f"{root}（{'、'.join(failures)}）"]
        if hint := _repair_hint(root):
            lines.append(hint)
        lines.extend(
            f"{key}: {reason}" for key, reason in failures.items()
            if reason != root
        )
        return "\n".join(lines)
    lines = [root]
    if hint := _repair_hint(root):
        lines.append(hint)
    lines.extend(f"{key}: {reason}" for key, reason in failures.items())
    return "\n".join(lines)


def _capture_guard_interceptions(
    contexts: list[RequirementEvidenceContext],
    failures: dict[str, str],
    validation_error: ValueError,
    action: str,
    phase: str,
) -> list[dict]:
    """Record allowlisted requirement IDs and fixed reason codes; never free-text drafts."""
    allowed_ids = {context.requirement_id for context in contexts}
    rows: list[dict] = []
    for requirement_id, reason in failures.items():
        rows.append(
            {
                "requirementId": requirement_id if requirement_id in allowed_ids else None,
                "phase": phase,
                "reasonCode": _guard_reason_code(reason),
                "action": action,
            }
        )
    if not rows:
        rows.append(
            {
                "requirementId": None,
                "phase": phase,
                "reasonCode": _guard_reason_code(str(validation_error)),
                "action": action,
            }
        )
    logger.info(
        "matching.guard phase=%s rejected=%d reasons=%s",
        phase, len(rows),
        ",".join(_guard_log_reason(r) for r in (failures.values() or [str(validation_error)])),
    )
    return rows


async def run_evidence_workflow(
    result: MatchResult,
    progress: Callable[[str], Awaitable[None]] | None = None,
    *,
    external_allowed: bool = True,
    external_skip_reason: str | None = None,
    history_loader: Callable[[str], Awaitable[dict]] | None = None,
    durable_observer_factory: Callable[[OpenAICompatibleProvider, str], object] | None = None,
    provider_override: OpenAICompatibleProvider | None = None,
) -> EvidenceWorkflowOutcome:
    contexts: list[RequirementEvidenceContext] = []
    configured_provider = settings.ai_provider if settings.ai_external_enabled else "rules"
    configured_model = (
        settings.deepseek_model
        if configured_provider == "deepseek"
        else settings.zhipu_model
        if configured_provider == "zhipu"
        else settings.bailian_model
        if configured_provider != "rules"
        else None
    )
    analysis = None
    repaired = False
    partial_fallback = False
    partial_reason: str | None = None
    partial_stage: str | None = None
    tool_calls: list[dict] = []
    planning_usage: ModelUsage | None = None
    request_count = 0
    planning_skipped_reason = None
    stage = "context"
    guard_interceptions: list[dict] = []

    def install_durable_observer(target: OpenAICompatibleProvider, step: str) -> None:
        # Durable mode exists only when an observer is actually installed on the
        # external provider right before a call; rules/mock and compat paths
        # that never reach the provider must not fabricate attempts by config.
        if durable_observer_factory is not None:
            target.durable_observer = durable_observer_factory(target, step)

    try:
        async with asyncio.timeout(settings.ai_workflow_timeout_seconds):
            if result.grounding_error:
                raise ValueError("source context validation failed")
            if len(result.items) > settings.ai_max_requirements:
                raise ValueError("requirement count exceeds AI_MAX_REQUIREMENTS")
            contexts = build_evidence_contexts(result)
            if not external_allowed:
                return EvidenceWorkflowOutcome(
                    contexts,
                    None,
                    "rules",
                    None,
                    False,
                    None,
                    skipped_reason=external_skip_reason or "usage_budget",
                )
            if settings.ai_skip_when_no_evidence and not any(
                context.evidence for context in contexts
            ):
                return EvidenceWorkflowOutcome(
                    contexts,
                    None,
                    "rules",
                    None,
                    False,
                    None,
                    skipped_reason="no_evidence",
                )
            stage = "configuration"
            provider = provider_override or get_ai_provider()
            if provider.name == "mock":
                return EvidenceWorkflowOutcome(contexts, None, "rules", None, False, None)
            # The configured cap limits direct findings. Let the shared policy
            # reserve its third slot for retrieved context such as a test log.
            contexts = build_evidence_contexts(result, quota=EvidenceQuotaPolicy.from_settings())
            model_contexts = [context for context in contexts if context.evidence]
            stage = "request"
            await _notify(progress, "等待可用的模型调用名额")
            async with _model_semaphore():
                if isinstance(provider, OpenAICompatibleProvider):
                    previous_retrieval: dict | None = None
                    history_used = False
                    # Hoist round one so a report whose frozen index has nothing
                    # new to show (and no history to load) never spends an
                    # external planner request.
                    cached_contexts = model_contexts
                    cached_eligible = eligible_retrieval_contexts(result, model_contexts)
                    # Reserving the final prompt means serializing and redacting
                    # it; reuse the value until the contexts or the authorized
                    # history actually change.
                    cached_estimate: int | None = None
                    estimate_contexts: list[RequirementEvidenceContext] | None = None
                    estimate_history: object = None
                    planning_rounds = settings.ai_max_retrieval_calls
                    if not cached_eligible and history_loader is None:
                        planning_rounds = 0
                    for round_number in range(1, planning_rounds + 1):
                        if cached_contexts is not model_contexts:
                            # A retrieval round replaced the model context; the
                            # reserve and eligibility must be recomputed once.
                            cached_contexts = model_contexts
                            cached_eligible = eligible_retrieval_contexts(result, model_contexts)
                            cached_estimate = None
                        eligible = cached_eligible
                        used = provider.combined_usage()
                        remaining_input = settings.ai_per_report_input_token_limit - (
                            used.input_tokens if used else 0
                        )
                        remaining_output = settings.ai_per_report_output_token_limit - (
                            used.output_tokens if used else 0
                        )
                        history_available = history_loader is not None and not history_used
                        if not eligible and not history_available:
                            break
                        # Reserve the current final prompt, including authorized history,
                        # rather than assuming every report needs only 1000 input tokens.
                        history_context = getattr(provider, "history_context", None)
                        if (
                            cached_estimate is None
                            or estimate_contexts is not model_contexts
                            or estimate_history is not history_context
                        ):
                            cached_estimate = provider.estimate_evidence_input(
                                attach_bounded_facts(model_contexts)
                                if plan_verifier.get() is not None else model_contexts
                            )
                            estimate_contexts = model_contexts
                            estimate_history = history_context
                        final_input_reserve = cached_estimate
                        planner_input_budget = remaining_input - final_input_reserve
                        if planner_input_budget <= 0 or remaining_output <= 400:
                            planning_skipped_reason = "report_budget_reserved"
                            await _notify(progress, "已为最终报告预留用量，停止额外工具规划")
                            break
                        stage = "tool_planning"
                        await _notify(progress, f"模型正在规划第 {round_number} 轮受控工具调用")
                        install_durable_observer(provider, f"planning_{round_number}")
                        try:
                            request_count += 1
                            tool_call = await provider.plan_evidence_retrieval(
                                contexts=model_contexts if history_available else eligible,
                                **({
                                    "history_available": True,
                                    "retrieval_available": bool(eligible),
                                    "history_hint": getattr(history_loader, "planning_hint", None),
                                } if history_available else {}),
                                previous_retrieval=previous_retrieval,
                                input_token_limit=planner_input_budget,
                                output_token_limit=remaining_output - 200,
                            )
                        except (ProviderInputBudgetError, ProviderOutputBudgetError):
                            planning_skipped_reason = "report_budget_reserved"
                            await _notify(progress, "工具规划超出剩余用量，继续分析已有证据")
                            break
                        except (ValidationError, ValueError, KeyError, TypeError):
                            tool_calls.append(
                                {
                                    "tool": "retrieve_more_evidence",
                                    "round": round_number,
                                    "status": "rejected",
                                    "reason": "invalid_tool_call",
                                    "scope": "current-upload-index",
                                }
                            )
                            await _notify(progress, "补检索请求未通过边界校验，继续使用现有证据")
                            break
                        if tool_call is None:
                            tool_calls.append(
                                {
                                    "tool": "retrieve_more_evidence",
                                    "round": round_number,
                                    "status": "not_requested",
                                    **({"historyAvailable": True} if history_available else {}),
                                    "reason": "planner_declined",
                                    "scope": "current-upload-index",
                                }
                            )
                            await _notify(progress, "模型判断本轮无需更多工具，停止工具规划")
                            break
                        if isinstance(tool_call, HistoryToolCall):
                            stage = "history_tool"
                            history_used = True
                            await _notify(
                                progress, "正在读取本人同岗位的历史解释，历史不是当前证据"
                            )
                            try:
                                historical = await history_loader(tool_call.requirement_id)
                                provider.history_context = historical
                                tool_calls.append({
                                    "tool": "get_previous_report_context", "round": round_number,
                                    "requirementId": tool_call.requirement_id,
                                    "status": "completed", "scope": "same-owner-same-job-history",
                                    "previousReportId": historical.get("previousReportId"),
                                })
                            except Exception:
                                tool_calls.append({
                                    "tool": "get_previous_report_context", "round": round_number,
                                    "status": "unavailable", "scope": "same-owner-same-job-history",
                                })
                            continue
                        stage = "tool_execution"
                        await _notify(progress, f"正在按模型第 {round_number} 轮请求补充证据")
                        search_detail = None
                        requested = next(
                            (
                                context
                                for context in model_contexts
                                if context.requirement_id == tool_call.requirement_id
                            ),
                            None,
                        )
                        if requested is None or len(requested.evidence) >= 3:
                            # A model can see history-bearing contexts that are no
                            # longer eligible for retrieval. Reject only that tool
                            # step and keep the validated evidence for analysis.
                            tool_calls.append(
                                {
                                    "tool": "retrieve_more_evidence",
                                    "round": round_number,
                                    "status": "rejected",
                                    "reason": "ineligible_retrieval_scope",
                                    "scope": (
                                        "current-frozen-materials"
                                        if result.retrieval_sources
                                        else "current-upload-index"
                                    ),
                                }
                            )
                            await _notify(
                                progress, "补检索目标已超出可补充范围，继续分析现有证据"
                            )
                            break
                        if result.retrieval_sources:
                            try:
                                candidates, search_detail = await asyncio.to_thread(
                                    search_frozen_sources,
                                    result.retrieval_sources,
                                    tool_call.query,
                                    requested.skill,
                                    requested.evidence,
                                )
                            except Exception:
                                tool_calls.append(
                                    {
                                        "tool": "retrieve_more_evidence",
                                        "round": round_number,
                                        "status": "unavailable",
                                        "scope": "current-frozen-materials",
                                    }
                                )
                                raise
                            items = []
                            for item in result.items:
                                if str(item.requirement_id) != tool_call.requirement_id:
                                    items.append(item)
                                    continue
                                sources = list(item.evidence_list)
                                existing = {source_key(source) for source in sources}
                                protected = {source_key(entry) for entry in requested.evidence}
                                for candidate in relevant_sources(
                                    candidates, item.requirement_title,
                                ):
                                    if source_key(candidate) in existing:
                                        continue
                                    if len(sources) >= 12:
                                        removable = next(
                                            index
                                            for index in range(len(sources) - 1, -1, -1)
                                            if source_key(sources[index]) not in protected
                                        )
                                        sources.pop(removable)
                                    sources.append(candidate)
                                    existing = {source_key(source) for source in sources}
                                items.append(replace(item, evidence_list=sources))
                            result = replace(result, items=items)
                        model_contexts, tool_event = execute_retrieval_tool(
                            result, model_contexts, tool_call
                        )
                        if search_detail is not None:
                            tool_event.update(search_detail)
                            tool_event["scope"] = "current-frozen-materials"
                        tool_event["round"] = round_number
                        tool_calls.append(tool_event)
                        updated = {context.requirement_id: context for context in model_contexts}
                        contexts = [
                            updated.get(context.requirement_id, context) for context in contexts
                        ]
                        previous_retrieval = {
                            "requirement_id": tool_call.requirement_id,
                            "result_count": tool_event["resultCount"],
                            "citation_id": tool_event.get("citationId"),
                            "new_evidence_snippet": next(
                                evidence.snippet[:240]
                                for context in model_contexts
                                if context.requirement_id == tool_call.requirement_id
                                for evidence in context.evidence
                                if evidence.citation_id == tool_event.get("citationId")
                            ) if tool_event["resultCount"] else None,
                        }
                        if tool_event["resultCount"] == 0:
                            break
                stage = "request"
                await _notify(progress, "正在调用模型分析证据与评级判据")
                if isinstance(provider, OpenAICompatibleProvider):
                    provider.progress_callback = progress
                request_count += 1
                format_repaired = False
                if isinstance(provider, OpenAICompatibleProvider):
                    if plan_verifier.get() is not None:
                        model_contexts = attach_bounded_facts(model_contexts)
                    install_durable_observer(provider, "analysis")
                    planning_usage = provider.combined_usage()
                    remaining_input = settings.ai_per_report_input_token_limit - (
                        planning_usage.input_tokens if planning_usage else 0
                    )
                    remaining_output = settings.ai_per_report_output_token_limit - (
                        planning_usage.output_tokens if planning_usage else 0
                    )
                    usage_records_before = len(getattr(provider, "usage_records", []))
                    try:
                        analysis = await provider.analyze_evidence(
                            contexts=model_contexts,
                            input_token_limit=remaining_input,
                            output_token_limit=remaining_output,
                        )
                    except ValueError as request_error:
                        if (_response_format_kind(request_error) is None
                                and not isinstance(request_error, ProviderOutputTruncatedError)):
                            raise
                        usage_records = getattr(provider, "usage_records", [])
                        if (
                            len(usage_records) != usage_records_before + 1
                            or not usage_records[-1].usage_present
                        ):
                            raise
                        first_usage = usage_records[-1].usage
                        remaining_input = settings.ai_per_report_input_token_limit - (
                            (planning_usage.input_tokens if planning_usage else 0)
                            + first_usage.input_tokens
                        )
                        remaining_output = settings.ai_per_report_output_token_limit - (
                            (planning_usage.output_tokens if planning_usage else 0)
                            + first_usage.output_tokens
                        )
                        if remaining_input < 1:
                            raise ProviderInputBudgetError(
                                "No local input admission budget remains for repair"
                            ) from request_error
                        if remaining_output < 1:
                            raise ProviderOutputBudgetError(
                                "No output token budget remains for this report"
                            ) from request_error
                        await _notify(progress, "模型输出存在格式错误，正在进行一次定向修正")
                        stage = "repair"
                        request_count += 1
                        install_durable_observer(provider, "repair")
                        repaired_analysis = None
                        try:
                            # Never forward malformed output to the provider.
                            correction = _FORMAT_REPAIR_FEEDBACK
                            if isinstance(request_error, ProviderOutputTruncatedError):
                                correction += (
                                    "上次超长。每段一句，"
                                    "省略可选示例，保留全部要求和引用。"
                                )
                            repaired_analysis = await provider.analyze_evidence(
                                contexts=model_contexts,
                                validation_feedback=correction,
                                input_token_limit=remaining_input,
                                output_token_limit=remaining_output,
                            )
                            repaired_analysis = qualify_analysis(
                                repaired_analysis, result, model_contexts
                            )
                            validate_grounded_analysis(
                                model_contexts, repaired_analysis, enforce_plan_completeness=True
                            )
                        except ValueError as repair_error:
                            if (
                                isinstance(repaired_analysis, EvidenceAnalysis)
                                and _response_format_kind(repair_error) is None
                            ):
                                repair_failures = item_validation_failures(
                                    model_contexts, repaired_analysis, result
                                )
                                guard_interceptions.extend(_capture_guard_interceptions(
                                    model_contexts, repair_failures, repair_error,
                                    "blocked_fallback", "repair"
                                ))
                                partial = _rebuild_partial_analysis(
                                    model_contexts, repaired_analysis, result
                                ) if settings.ai_local_fallback_enabled else None
                                if partial is not None:
                                    analysis = partial.model_copy(
                                        update={
                                            "usage": _add_usage(first_usage, partial.usage)
                                        }
                                    )
                                    repaired = True
                                    format_repaired = True
                                    partial_fallback = True
                                    partial_reason = "invalid_output_or_config"
                                    partial_stage = "repair"
                            if not format_repaired:
                                raise
                        if not format_repaired:
                            analysis = repaired_analysis.model_copy(
                                update={"usage": _add_usage(first_usage, repaired_analysis.usage)}
                            )
                            repaired = True
                            format_repaired = True
                else:
                    analysis = await provider.analyze_evidence(contexts=model_contexts)
                stage = "validation"
                try:
                    if not format_repaired:
                        analysis = qualify_analysis(analysis, result, model_contexts)
                        validate_grounded_analysis(
                            model_contexts, analysis, enforce_plan_completeness=True
                        )
                except ValueError as validation_error:
                    if not isinstance(provider, OpenAICompatibleProvider):
                        failures = item_validation_failures(
                            model_contexts, analysis, result
                        )
                        if not failures:
                            raise
                        guard_interceptions = _capture_guard_interceptions(
                            model_contexts, failures, validation_error,
                            "blocked_fallback", "analysis"
                        )
                        partial = _rebuild_partial_analysis(
                            model_contexts, analysis, result
                        ) if settings.ai_local_fallback_enabled else None
                        if partial is None:
                            raise
                        analysis = partial
                        partial_fallback = True
                        partial_reason = "invalid_output_or_config"
                        partial_stage = "analysis"
                    else:
                        first_usage = analysis.usage
                        remaining_input = settings.ai_per_report_input_token_limit - (
                            (planning_usage.input_tokens if planning_usage else 0)
                            + first_usage.input_tokens
                        )
                        remaining_output = settings.ai_per_report_output_token_limit - (
                            (planning_usage.output_tokens if planning_usage else 0)
                            + first_usage.output_tokens
                        )
                        # Salvage first: keep every item that already passed and
                        # re-ask only for the requirements that failed locally.
                        failures = item_validation_failures(
                            model_contexts, analysis, result
                        )
                        guard_interceptions = _capture_guard_interceptions(
                            model_contexts, failures, validation_error,
                            "blocked_fallback", "analysis"
                        )
                        salvaged_analysis = None
                        salvage_failed = False
                        salvage_failed_reason: str | None = None
                        salvage_usage: ModelUsage | None = None
                        salvage_usage_before = len(getattr(provider, "usage_records", []))
                        salvage_responses: list[EvidenceAnalysis] = []
                        if salvage_applicable(model_contexts, failures):
                            salvage_budget_error = (
                                ProviderInputBudgetError(
                                    "No local input admission budget remains for salvage"
                                )
                                if remaining_input < 1
                                else ProviderOutputBudgetError(
                                    "No output token budget remains for this report"
                                )
                                if remaining_output < 1
                                else None
                            )
                            if salvage_budget_error is not None:
                                salvage_failed = True
                                salvage_failed_reason = _fallback_reason(salvage_budget_error)
                            else:
                                await _notify(progress, "模型输出存在局部冲突，正在定向修复失败项")
                                stage = "salvage"
                                request_count += 1
                                install_durable_observer(provider, "salvage")
                                try:
                                    salvaged_analysis = await _salvage_failed_items(
                                        provider,
                                        result,
                                        model_contexts,
                                        analysis,
                                        validation_error,
                                        failures,
                                        input_token_limit=remaining_input,
                                        output_token_limit=remaining_output,
                                        observed_responses=salvage_responses,
                                    )
                                except asyncio.CancelledError:
                                    raise
                                except Exception as exc:
                                    salvaged_analysis = None
                                    salvage_failed = True
                                    salvage_failed_reason = _fallback_reason(exc)
                                    if isinstance(exc, ValueError):
                                        logger.info(
                                            "matching.guard phase=salvage reason=%s",
                                            _guard_log_reason(str(exc)),
                                        )
                                    salvage_usage = _usage_since(
                                        provider,
                                        salvage_usage_before,
                                        salvage_responses[0] if salvage_responses else None,
                                    )
                        if salvaged_analysis is not None:
                            analysis = salvaged_analysis.model_copy(
                                update={"usage": _add_usage(first_usage, salvaged_analysis.usage)}
                            )
                            repaired = True
                            guard_interceptions = [
                                {**row, "action": "salvaged"} for row in guard_interceptions
                            ]
                        elif salvage_failed and settings.ai_local_fallback_enabled:
                            # A failed local repair must not trigger another paid
                            # call or leak raw validation text into the report.
                            candidate = analysis
                            if salvage_responses:
                                # Never replace accepted siblings, or trust an ambiguous repair ID.
                                try:
                                    candidate = merge_salvaged_analysis(
                                        model_contexts,
                                        analysis,
                                        salvage_responses[0],
                                        set(failures),
                                    )
                                except ValueError:
                                    candidate = analysis
                            partial = _rebuild_partial_analysis(model_contexts, candidate, result)
                            if partial is not None:
                                if salvage_usage is not None:
                                    partial = partial.model_copy(
                                        update={
                                            "usage": _add_usage(partial.usage, salvage_usage)
                                        }
                                    )
                                analysis = partial
                                partial_fallback = True
                                partial_reason = (
                                    salvage_failed_reason or "invalid_output_or_config"
                                )
                                partial_stage = "salvage"
                        if salvaged_analysis is None and not partial_fallback:
                            # A targeted correction must not be followed by another paid correction.
                            if salvage_failed:
                                raise
                            base_usage = first_usage
                            if remaining_input < 1:
                                raise ProviderInputBudgetError(
                                    "No local input admission budget remains for repair"
                                ) from validation_error
                            if remaining_output < 1:
                                raise ProviderOutputBudgetError(
                                    "No output token budget remains for this report"
                                ) from validation_error
                            await _notify(progress, "模型输出存在冲突，正在进行一次定向修正")
                            stage = "repair"
                            request_count += 1
                            install_durable_observer(provider, "repair")
                            repair_usage_before = len(getattr(provider, "usage_records", []))
                            repaired_analysis = None
                            try:
                                repaired_analysis = await provider.analyze_evidence(
                                    contexts=model_contexts,
                                    validation_feedback=_full_repair_feedback(
                                        validation_error, failures
                                    ),
                                    previous_analysis=analysis,
                                    input_token_limit=remaining_input,
                                    output_token_limit=remaining_output,
                                )
                                repaired_analysis = qualify_analysis(
                                    repaired_analysis, result, model_contexts
                                )
                                validate_grounded_analysis(
                                    model_contexts, repaired_analysis,
                                    enforce_plan_completeness=True
                                )
                            except (
                                TimeoutError,
                                httpx.TimeoutException,
                                httpx.NetworkError,
                                httpx.HTTPStatusError,
                            ) as repair_error:
                                partial = _rebuild_partial_analysis(
                                    model_contexts, analysis, result
                                ) if settings.ai_local_fallback_enabled else None
                                if partial is None:
                                    raise
                                repair_usage = _usage_since(
                                    provider, repair_usage_before, repaired_analysis
                                )
                                if repair_usage is not None:
                                    base_usage = _add_usage(base_usage, repair_usage)
                                analysis = partial.model_copy(
                                    update={"usage": base_usage}
                                )
                                partial_fallback = True
                                partial_reason = _fallback_reason(repair_error)
                                partial_stage = "repair"
                            except ValueError as repair_error:
                                if _fallback_reason(repair_error) != "invalid_output_or_config":
                                    raise
                                repair_failures = (
                                    item_validation_failures(
                                        model_contexts, repaired_analysis, result
                                    )
                                    if repaired_analysis is not None else {}
                                )
                                guard_interceptions.extend(_capture_guard_interceptions(
                                    model_contexts, repair_failures, repair_error,
                                    "blocked_fallback", "repair"
                                ))
                                repair_usage = _usage_since(
                                    provider, repair_usage_before, repaired_analysis
                                )
                                partial = _rebuild_partial_analysis(
                                    model_contexts, repaired_analysis or analysis, result
                                ) if settings.ai_local_fallback_enabled else None
                                if partial is None:
                                    raise
                                if repair_usage is not None:
                                    base_usage = _add_usage(base_usage, repair_usage)
                                analysis = partial.model_copy(
                                    update={"usage": base_usage}
                                )
                                partial_fallback = True
                                partial_reason = "invalid_output_or_config"
                                partial_stage = "repair"
                            else:
                                repaired = True
                                guard_interceptions = [
                                    {**row, "action": "repaired"} for row in guard_interceptions
                                ]
                                analysis = repaired_analysis.model_copy(
                                    update={
                                        "usage": _add_usage(base_usage, repaired_analysis.usage)
                                    }
                                )
                if planning_usage:
                    usage = analysis.usage
                    analysis = analysis.model_copy(
                        update={
                            "usage": usage.model_copy(
                                update={
                                    "input_tokens": planning_usage.input_tokens
                                    + usage.input_tokens,
                                    "output_tokens": planning_usage.output_tokens
                                    + usage.output_tokens,
                                    "cache_hit_tokens": planning_usage.cache_hit_tokens
                                    + usage.cache_hit_tokens,
                                    "latency_ms": planning_usage.latency_ms + usage.latency_ms,
                                }
                            )
                        }
                    )
        return EvidenceWorkflowOutcome(
            contexts=contexts,
            retrieval_result=result if result.retrieval_sources else None,
            analysis=analysis,
            provider=provider.name,
            model=analysis.model,
            fallback_used=partial_fallback,
            fallback_reason=partial_reason,
            repaired=repaired,
            failure_stage=partial_stage,
            input_preflights=(
                tuple(provider.input_preflights)
                if isinstance(provider, OpenAICompatibleProvider) else ()
            ),
            tool_calls=tuple(tool_calls),
            request_count=request_count,
            planning_skipped_reason=planning_skipped_reason,
            json_repair_count=(
                provider.json_repair_count
                if isinstance(provider, OpenAICompatibleProvider)
                else 0
            ),
            model_requirement_count=len(model_contexts),
            provider_finish_reason=(
                provider.last_finish_reason
                if isinstance(provider, OpenAICompatibleProvider)
                else None
            ),
            guard_interceptions=tuple(guard_interceptions),
        )
    except Exception as exc:
        # No exception text, traceback, HTTP body or source fragment in product logs.
        logger.warning("matching.ai_stage_failure stage=%s reason=%s error_type=%s",
                       stage, _fallback_reason(exc), type(exc).__name__)
        if not settings.ai_local_fallback_enabled:
            raise
        input_budget_stop = None
        if isinstance(exc, ProviderInputBudgetError) and exc.estimated_input_bound is not None:
            input_budget_stop = {
                "estimatedInputBound": exc.estimated_input_bound,
                "remainingInputBudget": exc.remaining_input_budget,
                "estimateMethod": "utf8-wire-bytes-plus-safety-margin",
            }
        return EvidenceWorkflowOutcome(
            contexts=contexts,
            retrieval_result=result if result.retrieval_sources else None,
            analysis=None,
            provider=configured_provider,
            model=configured_model,
            fallback_used=True,
            fallback_reason=_fallback_reason(exc),
            attempted_usage=(
                provider.combined_usage()
                if "provider" in locals()
                and isinstance(provider, OpenAICompatibleProvider)
                else analysis.usage
                if analysis
                else planning_usage
            ),
            failure_stage=stage,
            failure_type=type(exc).__name__,
            input_budget_stop=input_budget_stop,
            input_preflights=(
                tuple(provider.input_preflights)
                if "provider" in locals() and isinstance(provider, OpenAICompatibleProvider)
                else ()
            ),
            repaired=repaired,
            tool_calls=tuple(tool_calls),
            request_count=request_count,
            planning_skipped_reason=planning_skipped_reason,
            json_repair_count=(
                provider.json_repair_count
                if "provider" in locals()
                and isinstance(provider, OpenAICompatibleProvider)
                else 0
            ),
            model_requirement_count=(len(model_contexts) if "model_contexts" in locals() else 0),
            provider_finish_reason=(
                provider.last_finish_reason
                if "provider" in locals()
                and isinstance(provider, OpenAICompatibleProvider)
                else None
            ),
            guard_interceptions=tuple(guard_interceptions),
        )
