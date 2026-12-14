from __future__ import annotations

import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from app.tools.cited_facts import check_cited_facts
from app.tools.evidence_levels import CANDIDATE_TYPES
from app.tools.function_coverage import (
    all_cited_functions_covered,
    internal_rating_reason,
    missing_function_context_claim,
    redundant_source_request,
)
from app.tools.grounded_claims import attributed_statement, check_grounded_claims
from app.tools.task_boundaries import task_boundary_error


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class EvidenceCandidate(StrictModel):
    citation_id: str = Field(pattern=r"^R\d+-E\d+$")
    file_path: str = Field(min_length=1, max_length=1000)
    line_start: int = Field(ge=1)
    line_end: int = Field(ge=1)
    evidence_type: str = Field(min_length=1, max_length=100)
    strength: str = Field(min_length=1, max_length=20)
    snippet: Annotated[str, StringConstraints(strip_whitespace=False)] = Field(
        min_length=1, max_length=12000
    )
    context_complete: bool = False
    context_note: str = "局部证据；运行结果和本人贡献仍需核验"
    # Additive display facts; `context_complete` stays the derived legacy flag.
    unit_complete: bool = False
    truncated_lines: int = Field(default=0, ge=0)
    provenance: Literal["portfolio", "reference"] = "portfolio"
    function_line_start: int | None = Field(default=None, ge=1)
    function_line_end: int | None = Field(default=None, ge=1)
    source_line_count: int | None = Field(default=None, ge=1)


class FunctionSourceCoverage(StrictModel):
    file_path: str
    function_line_start: int = Field(ge=1)
    function_line_end: int = Field(ge=1)
    covered_line_count: int = Field(ge=1)
    fully_covered: bool
    citation_ids: list[str] = Field(max_length=3)


class FileSourceCoverage(StrictModel):
    file_path: str
    source_line_count: int = Field(ge=1)
    covered_line_count: int = Field(ge=1)
    fully_covered: bool
    citation_ids: list[str] = Field(max_length=3)


class RequirementEvidenceContext(StrictModel):
    requirement_id: str = Field(min_length=1, max_length=100)
    requirement_title: str = Field(min_length=1, max_length=2000)
    skill: str = Field(min_length=1, max_length=100)
    verdict: str = Field(min_length=1, max_length=30)
    rule_score: float = Field(ge=0, le=1)
    claimed: bool
    claim_text: str | None = Field(default=None, max_length=500)
    evidence: list[EvidenceCandidate] = Field(default_factory=list, max_length=3)
    rating_rubric: dict = Field(default_factory=dict)
    rating_ceiling: int | None = Field(default=None, ge=1, le=3)
    function_source_coverage: list[FunctionSourceCoverage] = Field(
        default_factory=list, max_length=3
    )
    file_source_coverage: list[FileSourceCoverage] = Field(default_factory=list, max_length=3)


def allowed_personal_citation_ids(context: RequirementEvidenceContext) -> set[str]:
    """Candidates may support AI relevance while leaving the rule verdict intact."""
    return {
        evidence.citation_id for evidence in context.evidence
        if evidence.provenance == "portfolio" and (
            context.verdict in {"supported", "partial"}
            or (
                context.verdict in {"claimed_only", "gap"}
                and evidence.evidence_type in CANDIDATE_TYPES
            )
        )
    }


class RetrievalToolCall(StrictModel):
    requirement_id: str = Field(min_length=1, max_length=100)
    query: str = Field(min_length=2, max_length=200)


class HistoryToolCall(StrictModel):
    requirement_id: str = Field(min_length=1, max_length=100)


class CriterionDecision(StrictModel):
    criterion: Literal["relevance", "operation", "task"]
    supported: bool
    citation_ids: list[str] = Field(default_factory=list, max_length=3)
    reason: str = Field(min_length=1, max_length=300)


class AIRating(StrictModel):
    level: int | None = Field(default=None, ge=1, le=3)
    reason: str = Field(min_length=1, max_length=500)
    criteria: list[CriterionDecision] = Field(min_length=3, max_length=3)


ActionText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class EvidenceTaskPlan(StrictModel):
    deliverable: ActionText
    steps: list[ActionText] = Field(min_length=1, max_length=3)
    acceptance_checks: list[ActionText] = Field(min_length=1, max_length=3)


def runtime_plan_without_implementation_step(
    deliverable: str, steps: list[str], *, skill: str | None = None
) -> bool:
    """A requested runtime artifact needs a corresponding implementation step."""
    work = " ".join([deliverable, *steps])
    runtime_requested = bool(re.search(r"运行|执行|日志|响应|输出|测试结果|查询结果", work))
    implementation = re.compile(
        r"(?:补充|补全|补齐|编写|实现|提供|提交|上传|完善|修复|修改|展示)"
        r".{0,30}(?:客户端调用|读写|缓存逻辑|实现|代码|源码|脚本|配置|查询语句|SQL\s*文件)",
        re.I,
    )
    sql_step = re.compile(
        r"(?:编写|设计|实现|补全|补充|完善|修复|修改)[^。！？；;，,]{0,24}"
        r"SQL\s*查询(?!\s*(?:结果|输出|截图))", re.I,
    )
    sql_artifact = re.compile(r"^\s*SQL\s*查询脚本(?:\s|[（(、，,。]|$)", re.I)
    implementation_step = any(
        pattern.search(clause)
        for clause in re.split(r"[。！？；;，,\n]", "；".join([deliverable, *steps]))
        if not re.search(r"无需|不必|不用|不要|不需要|不得|尚未|未实现|没有|只交", clause)
        if skill is None or re.search(re.escape(skill), clause, re.I)
        for pattern in (implementation, sql_step, sql_artifact)
    )
    return runtime_requested and not implementation_step


_DEPLOYMENT_OUTCOME = re.compile(r"已经?(?:部署|上线)|(?:线上|服务器|生产环境).{0,10}稳定运行")
_OUTCOME_NEGATION = re.compile(
    r"不代表|不等于|不等同于|不能证明|无法证明|不能断言|无法断言|尚未|是否|待核验|需核验|未部署|未上线"
    r"|未证明"
)
_RUNTIME_RECORD_STEP = re.compile(
    r"(?:运行|执行|部署|启动|请求|访问|调用)[^。！？；;\n]{0,25}?(?:保存|记录|留存|留档|日志)"
    r"|(?:保存|记录|留存|留档)[^。！？；;\n]{0,25}?(?:运行|执行|部署|启动|请求|访问|调用)"
)
_SOURCE_RUNTIME_CAUSAL = re.compile(
    r"(?:源码|代码)(?:文件)?存在.{0,14}(?:证明|证实|表明|等同于|等于|代表|说明|意味着)"
    r".{0,14}(?:已部署|已上线|部署成功|部署完成|稳定运行|线上稳定|线上可用|运行成功|已运行|正常运行)"
    r"|(?:已有|存在).{0,4}(?:源码|代码|文件).{0,12}(?:即|就|直接)?(?:证明|证实|表明|说明|意味着)"
    r".{0,12}(?:已部署|已上线|部署成功|稳定运行|线上稳定|线上可用)"
    r"|(?:源码|代码).{0,12}(?:即|就|直接)?(?:证明|证实|表明).{0,12}"
    r"(?:已部署|已上线|部署成功|稳定运行|线上稳定)"
    r"|(?:源码|代码)(?:文件)?.{0,6}(?:作为|当作|视为|算作|等同).{0,10}"
    r"(?:已部署|已上线|部署完成|稳定运行|线上稳定).{0,6}?(?:证据|证明|依据|记录)"
    r"|(?:源码|代码)(?:文件)?.{0,6}(?:作为|当作|视为|算作|等同).{0,10}"
    r"(?:部署|运行|上线|执行).{0,6}?(?:证据|证明|依据|记录)"
)
_CAUSAL_EXEMPTION = re.compile(
    r"不能|无法|不代表|不等于|不等同于|不得|不可|不足以|未能|尚不能|尚未|是否|能否|待核验|需核验"
    r"|避免|拒绝|未证明|未证实"
)
_CAUSAL_CLAUSE_SEPARATORS = ("，", ",", "、", "：", ":")
_CLAUSE_SPLIT = re.compile("[" + re.escape("".join(_CAUSAL_CLAUSE_SEPARATORS)) + "]")


def _causal_negation_prefix(sentence: str, start: int) -> str:
    """Exemption words only count when they share the causal clause itself."""
    prefix = sentence[max(0, start - 16) : start]
    cut = max(prefix.rfind(separator) for separator in _CAUSAL_CLAUSE_SEPARATORS)
    return prefix[cut + 1 :]


def plan_deployment_outcome_error(
    deliverable: str, steps: list[str], acceptance_checks: list[str]
) -> str | None:
    """Reject explicit "source presence proves deployment/runtime" conclusions.

    This is a narrow causal/outcome guard, not a judgment on whether the
    deployment happened. A match needs an explicit causal connector AND a
    deployment/runtime conclusion, so "source presence means the file was
    uploaded / material is locatable" stays allowed. Negative statements,
    conditional wording and plans that actually produce a runtime record
    stay allowed; a negation only exempts inside its own clause, for both
    the causal guard and the outcome-without-record guard, so independent
    assertions after a comma are still rejected. Inserting
    a bare "运行" into a step cannot rescue a causal acceptance conclusion.
    """
    for text in (deliverable, *steps, *acceptance_checks):
        for sentence in re.split(r"[。！？；;\n]", text):
            sentence = sentence.replace("已经", "已")
            for match in _SOURCE_RUNTIME_CAUSAL.finditer(sentence):
                prefix = _causal_negation_prefix(sentence, match.start())
                if _CAUSAL_EXEMPTION.search(prefix) or _CAUSAL_EXEMPTION.search(match.group()):
                    continue
                return "AI task plan claims source presence proves a deployment or runtime outcome"
    for text in (deliverable, *acceptance_checks):
        for sentence in re.split(r"[。！？；;\n]", text):
            # Same clause-local rule as the causal guard: a pending/negated
            # clause cannot mask an independent outcome clause after a comma.
            for clause in _CLAUSE_SPLIT.split(sentence):
                if _OUTCOME_NEGATION.search(clause):
                    continue
                if _DEPLOYMENT_OUTCOME.search(clause) and not any(
                    _RUNTIME_RECORD_STEP.search(step) for step in steps
                ):
                    return (
                        "AI task plan asserts a deployment or runtime outcome "
                        "without a runtime-record step"
                    )
    return None


def missing_cited_function_body_claim(text: str) -> bool:
    """An explicitly different function is outside the cited function context."""
    for match in re.finditer(
        r"(?:未核验|无法确认|不能确认|不清楚)(?P<subject>.{0,10}?)"
        r"函数体(?:是否|有无|有没有|包含)", text,
    ):
        if not re.search(r"相邻|其他|另一个|未引用", match["subject"]):
            return True
    return False


def execution_plan_skips_explicitly_missing_implementation(
    context: RequirementEvidenceContext, plan: EvidenceTaskPlan
) -> bool:
    """Catch the narrow case where a source says this skill is unimplemented.

    This is a lexical consistency guard, not a general assessment of whether
    the student's work is executable. Candidate text cannot prove an
    implementation, but an explicit current "not implemented" statement can
    rule out a plan consisting only of execution artifacts.
    """
    personal = [source for source in context.evidence if source.provenance == "portfolio"]
    if any(
        source.evidence_type not in CANDIDATE_TYPES
        and "dependency" not in source.evidence_type
        for source in personal
    ):
        return False
    explicit_gap = False
    skill = re.escape(context.skill)
    for source in personal:
        for clause in re.split(r"[。！？；;\n]", source.snippet):
            if re.search(r"旧版|历史|此前|曾经", clause):
                continue
            if re.search(
                rf"{skill}.{{0,12}}(?:未实现|尚未实现|没有实现|未接入|尚未接入)",
                clause,
                re.I,
            ):
                explicit_gap = True
                break
    if not explicit_gap:
        return False
    return runtime_plan_without_implementation_step(plan.deliverable, plan.steps)


class AIRequirementAnalysis(StrictModel):
    requirement_id: str = Field(min_length=1, max_length=100)
    explanation: str = Field(min_length=1, max_length=1000)
    citation_ids: list[str] = Field(default_factory=list, max_length=3)
    information_gap: str | None = Field(default=None, max_length=500)
    suggestion: str | None = Field(default=None, max_length=500)
    task_plan: EvidenceTaskPlan | None = None
    confidence: float = Field(ge=0, le=1)
    rating: AIRating | None = None


class ModelUsage(StrictModel):
    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)
    cache_hit_tokens: int = Field(default=0, ge=0)
    latency_ms: int = Field(default=0, ge=0)


class EvidenceAnalysis(StrictModel):
    summary: str = Field(min_length=1, max_length=2000)
    items: list[AIRequirementAnalysis] = Field(min_length=1, max_length=50)
    model: str = Field(min_length=1, max_length=100)
    usage: ModelUsage = Field(default_factory=ModelUsage)


def overclaim_flags(text: str, *, planned_execution: bool = False) -> list[str]:
    """Conservative lexical guard, NOT a semantic entailment metric."""
    # This exact rubric phrase describes relevance, not job fitness or ability.
    # Keep "满足岗位要求" and all other broad fitness claims subject to the guard.
    for source, replacement in (
        ("不满足相关性要求", "缺少相关线索"),
        ("满足相关性要求", "存在相关线索"),
        ("不满足实质操作要求", "缺少实质操作证据"),
        ("满足实质操作要求", "存在实质操作证据"),
        ("不满足完整任务要求", "缺少完整任务证据"),
        ("满足完整任务要求", "存在完整任务证据"),
    ):
        text = text.replace(source, replacement)
    text = re.sub(
        r"(?:声称|声明|自述).{0,40}(?:测试|用例|代码|服务).{0,12}"
        r"(?:全部通过|已通过|运行成功).{0,50}"
        r"(?:不作为事实|不予采纳|不采纳|未核验|待核验)",
        "已明确拒绝采纳的材料声明",
        text,
    )
    patterns = {
        "ability_claim": r"(?:证明|表明|确认|可见).{0,12}(?:具备|拥有|掌握).{0,30}(?:能力|技能)|"
        r"(?:具备|拥有).{0,24}能力|熟练掌握|精通|胜任|满足.{0,25}(?:岗位|要求)",
        "negative_ability": r"不具备.{0,20}能力|没有.{0,20}能力|能力不足",
        "authorship_claim": r"(?:候选人|本人|作者).{0,6}(?:编写了|完成了|实现了|开发了)",
        "execution_claim": r"(?:测试|用例|代码|服务).{0,12}(?:全部通过|已通过|运行成功)|"
        r"(?:已验证|已经验证).{0,16}(?:可用|性能|正确)|"
        r"(?:proves?|demonstrates?).{0,30}(?:ability|competenc)|tests? passed",
    }
    flags = set()
    for sentence in re.split(r"[。！？；，,\n]|但是?|然而|不过|却", text):
        for label, pattern in patterns.items():
            for match in re.finditer(pattern, sentence, re.I):
                prefix = sentence[max(0, match.start() - 16) : match.start()]
                uncertain = re.search(r"是否", match.group()) or re.search(
                    r"不能|无法|不代表|不等于|不足以|未能|尚不能|未验证|尚未核实|待核验|需核验",
                    prefix,
                )
                if re.search(
                    r"(?:没有|无|缺少|未见|未发现)(?:直接|可靠|任何|充分|运行)?"
                    r"(?:证据|依据|记录|日志)(?:可|能|足以)?(?:证明|表明|显示|说明|支持|证实)?$",
                    prefix.strip(),
                ):
                    continue
                if re.search(r"未发现|未见|没有|无证据", prefix) and re.search(
                    r"的(?:证据|记录|证明)", sentence[match.end():]
                ):
                    continue
                attributed = attributed_statement(sentence)
                explicitly_rejected_claim = bool(
                    re.search(r"声称|声明|自述", prefix)
                    and re.search(
                        r"不作为事实|不予采纳|不采纳|未核验|待核验",
                        sentence[match.end() :],
                    )
                )
                # Only structured plans may describe a future prerequisite for
                # recording evidence. This never relaxes summary/rating claims,
                # or another execution/ability assertion in the same plan.
                future_condition = bool(
                    planned_execution and label == "execution_claim"
                    and re.fullmatch(
                        r"\s*(?:待|在|仅在|只有|(?:需|先)?(?:确认|核验|检查|验证|确保))\s*",
                        sentence[:match.start()],
                    )
                    and re.match(
                        r"后(?:再|才|方可)?(?:归档|保存|记录|提交)",
                        sentence[match.end():].strip(),
                    )
                )
                if not (uncertain or attributed or explicitly_rejected_claim or future_condition):
                    flags.add(label)
    return sorted(flags)


# Only exempt concrete observations from a test. A second dismissal in the
# same sentence, or a proposal to remove the requirement itself, still counts.
_TEST_OBSERVATION = re.compile(
    r"(?:(?:删除|移除)(?:任务|订单|用户|记录|文件|缓存键)?的?"
    r"(?:(?:接口|请求)的?(?:响应|状态码|返回值)|前后的?(?:记录|数据|状态))"
    r"|无关的?(?:测试噪声|调试日志))"
    r"(?![这该此]?[一两]?[项条个]?(?:岗位|职位|相关)?(?:要求|技能|条目|考核项))"
)


def _dismisses_requirement(text: str) -> bool:
    if re.search(
        r"(?:并非|不是|不属于)(?:该|本)?(?:岗位|职位)的?要求(?:[，。；,;]|$)"
        r"|从\w{0,10}(?:岗位|职位|要求|清单)[中里]?(?:删除|移除)",
        text,
    ):
        return True
    return bool(re.search(r"删除|移除|无关", _TEST_OBSERVATION.sub(" ", text)))


def validate_grounded_analysis(
    contexts: list[RequirementEvidenceContext],
    analysis: EvidenceAnalysis,
    *,
    enforce_plan_completeness: bool = False,
) -> None:
    if internal_rating_reason(analysis.summary):
        raise ValueError("AI summary exposes implementation-only rating terminology")
    if overclaim_flags(analysis.summary):
        raise ValueError("AI summary contains an unsupported ability or execution claim")
    if (contexts and all(all_cited_functions_covered(context.evidence) for context in contexts)
            and missing_function_context_claim(analysis.summary)):
        raise ValueError("AI summary contradicts jointly covered function source")
    expected_ids = [context.requirement_id for context in contexts]
    actual_ids = [item.requirement_id for item in analysis.items]
    if len(actual_ids) != len(set(actual_ids)):
        raise ValueError("AI analysis contains duplicate requirement IDs")
    if set(actual_ids) != set(expected_ids):
        raise ValueError("AI analysis requirement IDs do not match the request")

    context_by_id = {context.requirement_id: context for context in contexts}
    summary_citations = []
    for item in analysis.items:
        context = context_by_id[item.requirement_id]
        allowed = {evidence.citation_id for evidence in context.evidence}
        if len(item.citation_ids) != len(set(item.citation_ids)):
            raise ValueError("AI analysis contains duplicate citations")
        if not set(item.citation_ids).issubset(allowed):
            raise ValueError("AI analysis contains an unknown or cross-requirement citation")
        personal_citations = {
            evidence.citation_id
            for evidence in context.evidence
            if evidence.provenance == "portfolio"
        }
        forbidden_personal = personal_citations - allowed_personal_citation_ids(context)
        if context.evidence and context.verdict in {"supported", "partial"}:
            if not personal_citations.intersection(item.citation_ids):
                raise ValueError("AI analysis omitted citations for an evidenced requirement")
        elif forbidden_personal.intersection(item.citation_ids):
            rejected_ids = sorted(forbidden_personal.intersection(item.citation_ids))
            raise ValueError(
                "AI analysis cited personal evidence for an unevidenced requirement: "
                f"requirement_id={context.requirement_id}, verdict={context.verdict}; "
                f"remove personal citations {rejected_ids}; "
                f"permitted citation_ids={sorted(allowed - forbidden_personal)}. "
                "Do not increase the rating."
            )
        if context.verdict in {"partial", "claimed_only", "gap", "unsupported"} or any(
            not evidence.context_complete for evidence in context.evidence
        ):
            if not item.information_gap:
                raise ValueError("AI analysis omitted the information gap")
            if not item.suggestion:
                raise ValueError("AI analysis omitted the evidence suggestion")
        plan_texts = (
            [item.task_plan.deliverable, *item.task_plan.steps, *item.task_plan.acceptance_checks]
            if item.task_plan else []
        )
        if item.task_plan and (not item.suggestion or not item.information_gap):
            raise ValueError("AI task plan lacks its evidence suggestion or gap")
        if item.task_plan:
            boundary_error = task_boundary_error(
                deliverable=item.task_plan.deliverable,
                steps=item.task_plan.steps,
                acceptance_checks=item.task_plan.acceptance_checks,
                personal_source_texts=[
                    source.snippet
                    for source in context.evidence
                    if source.provenance == "portfolio"
                ],
                requirement_title=context.requirement_title,
            )
            if boundary_error:
                raise ValueError(boundary_error)
        answer_texts = (item.explanation, item.information_gap, item.suggestion, *plan_texts)
        inline_citations = set(
            re.findall(
                r"(?<![A-Za-z0-9])R\d+-E\d+(?![A-Za-z0-9])", " ".join(v for v in answer_texts if v)
            )
        )
        if not inline_citations.issubset(allowed):
            raise ValueError("AI prose contains an unknown or cross-requirement citation")
        if not inline_citations.issubset(set(item.citation_ids)):
            raise ValueError("AI prose citations do not match its structured citations")
        combined = " ".join(value for value in answer_texts if value)
        narrative = " ".join(value for value in (
            item.explanation, item.information_gap, item.suggestion,
        ) if value)
        if overclaim_flags(narrative) or any(
            overclaim_flags(value, planned_execution=True) for value in plan_texts
        ):
            raise ValueError("AI analysis contains an unsupported ability or execution claim")
        cited_evidence = [
            evidence for evidence in context.evidence if evidence.citation_id in item.citation_ids
        ]
        summary_citations.extend(cited_evidence)
        for text in (item.explanation, item.information_gap):
            if text:
                check_grounded_claims(text, cited_evidence)
        if item.suggestion:
            check_grounded_claims(item.suggestion, cited_evidence, suggestion=True)
        check_cited_facts(item.explanation, cited_evidence)
        for text in (item.information_gap, item.suggestion, *plan_texts):
            if text:
                check_cited_facts(text, cited_evidence, prospective=True)
        coverage_text = combined
        if item.rating:
            coverage_text += " " + item.rating.reason + " " + " ".join(
                decision.reason for decision in item.rating.criteria
            )
        if internal_rating_reason(coverage_text):
            raise ValueError("AI explanation exposes implementation-only rating terminology")
        if any(
            redundant_source_request(value, context.evidence)
            for value in ([item.suggestion] if item.suggestion else []) + plan_texts
        ):
            raise ValueError("AI suggestion requests source already fully shown")
        if item.task_plan and execution_plan_skips_explicitly_missing_implementation(
            context, item.task_plan
        ):
            raise ValueError("AI task plan requests execution before missing implementation")
        if item.task_plan:
            deployment_error = plan_deployment_outcome_error(
                item.task_plan.deliverable,
                item.task_plan.steps,
                item.task_plan.acceptance_checks,
            )
            if deployment_error:
                raise ValueError(deployment_error)
            for text in plan_texts:
                check_grounded_claims(text, cited_evidence, planned=True)
            if enforce_plan_completeness:
                completeness_error = task_boundary_error(
                    deliverable=item.task_plan.deliverable,
                    steps=item.task_plan.steps,
                    acceptance_checks=item.task_plan.acceptance_checks,
                    personal_source_texts=[
                        source.snippet
                        for source in context.evidence
                        if source.provenance == "portfolio"
                    ],
                    requirement_title=context.requirement_title,
                    enforce_completeness=True,
                )
                if completeness_error:
                    raise ValueError(completeness_error)
        if (all_cited_functions_covered(cited_evidence)
                and missing_function_context_claim(coverage_text)):
            raise ValueError("AI explanation contradicts jointly covered function source")
        if (
            item.information_gap
            and any(evidence.context_complete for evidence in cited_evidence)
            and missing_cited_function_body_claim(item.information_gap)
        ):
            raise ValueError("AI information gap contradicts the complete function context")
        # The report renders the manual-review notice from the saved rule verdict.
        if context.verdict == "unsupported" and any(
            _dismisses_requirement(text) for text in answer_texts if text
        ):
            raise ValueError("AI analysis contradicted an explicit job requirement")
        if item.rating:
            check_grounded_claims(item.rating.reason, cited_evidence)
            for decision in item.rating.criteria:
                check_grounded_claims(
                    decision.reason,
                    [e for e in cited_evidence if e.citation_id in decision.citation_ids],
                )
        if context.rating_rubric:
            if item.rating is None:
                raise ValueError("AI omitted the rubric rating")
            rating = item.rating
            check_cited_facts(rating.reason, cited_evidence)
            decisions = {d.criterion: d for d in rating.criteria}
            if set(decisions) != {"relevance", "operation", "task"}:
                raise ValueError("AI rating criteria must be complete and unique")
            if (
                context.skill == "FastAPI"
                and "测试" in context.requirement_title
                and decisions["task"].supported
            ):
                task_sources = [
                    evidence.snippet
                    for evidence in context.evidence
                    if evidence.citation_id in decisions["task"].citation_ids
                    and evidence.provenance == "portfolio"
                ]
                if not any(
                    re.search(r"(?m)^\s*assert\b|\bpytest\.raises\b|\bself\.assert\w*\b", source)
                    for source in task_sources
                ):
                    raise ValueError("AI FastAPI task rating lacks cited test assertions")
            for decision in rating.criteria:
                if len(decision.citation_ids) != len(set(decision.citation_ids)):
                    raise ValueError("AI rating contains duplicate citations")
                if not set(decision.citation_ids).issubset(set(item.citation_ids)):
                    raise ValueError("AI rating cites evidence outside the item citations")
                if decision.supported and not decision.citation_ids:
                    raise ValueError("AI rating criterion has no supporting citation")
                if decision.supported:
                    from app.tools.evidence_levels import _rule_classification

                    cited = [
                        e.model_dump()
                        for e in context.evidence
                        if e.citation_id in decision.citation_ids
                    ]
                    cap = _rule_classification(
                        {"skill": context.skill, "evidenceList": cited}, context.verdict,
                        include_candidates=True,
                    )["evidence_level"]
                    required = {"relevance": 1, "operation": 2, "task": 3}[decision.criterion]
                    if cap is None or cap < required:
                        raise ValueError("AI criterion citations cannot support this evidence tier")
                if overclaim_flags(decision.reason):
                    raise ValueError("AI rating criterion overclaims")
                check_cited_facts(
                    decision.reason,
                    [e for e in cited_evidence if e.citation_id in decision.citation_ids],
                )
            flags = [decisions[key].supported for key in ("relevance", "operation", "task")]
            if (flags[1] and not flags[0]) or (flags[2] and not flags[1]):
                raise ValueError("AI rating prerequisites are inconsistent")
            derived = sum(flags) or None
            if rating.level != derived:
                raise ValueError("AI rating level disagrees with criterion decisions")
            if rating.level is not None and (
                context.rating_ceiling is None or rating.level > context.rating_ceiling
            ):
                raise ValueError("AI rating exceeds evidence ceiling")
            if overclaim_flags(rating.reason):
                raise ValueError("AI rating reason overclaims")
    check_grounded_claims(analysis.summary, summary_citations)
