from __future__ import annotations

import re
from collections.abc import Callable
from contextvars import ContextVar
from functools import partial
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

from app.tools.cited_facts import check_cited_facts
from app.tools.evidence_levels import CANDIDATE_TYPES
from app.tools.function_coverage import (
    all_cited_functions_covered,
    internal_rating_reason,
    missing_function_context_claim,
    redundant_source_request,
)
from app.tools.grounded_claims import attributed_statement, check_grounded_claims, claim_clauses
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
    # A contrary source may sit outside the prompt quota. Keep this check local.
    implementation_conflict: bool = Field(default=False, exclude=True, repr=False)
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


class BoundedEvidenceContext(RequirementEvidenceContext):
    """Only the external prompt sees the allowed source positions, never stored reports."""

    bounded_facts: dict[str, tuple[int, int]]
    plan_checks: str
    response_shape: dict


def _response_shape(requirement_id: str, citation_id: str | None = None) -> dict:
    """Compact native JSON shape; demo values are fictional format-only samples."""
    citations = [citation_id] if citation_id else []
    return {
        "summary": "结论（仅引用可见操作与待核验项）",
        "items": [
            {
                "requirement_id": requirement_id,
                "explanation": "仅写引用可见操作，缺少记录处写待核验",
                "citation_ids": citations,
                "information_gap": "缺少记录：尚未核验项",
                "suggestion": "待补材料或核验点",
                "confidence": 0.5,
                "rating": {
                    "level": 1 if citation_id else None,
                    "reason": "引用可见线索与未知任务，待测假设不参与评级",
                    "criteria": [
                        {
                            "criterion": "relevance",
                            "supported": bool(citation_id),
                            "citation_ids": citations,
                            "reason": "引用可见相关线索" if citation_id else "缺少相关线索",
                        },
                        {
                            "criterion": "operation",
                            "supported": False,
                            "citation_ids": [],
                            "reason": "缺少记录，实质操作待核验",
                        },
                        {
                            "criterion": "task",
                            "supported": False,
                            "citation_ids": [],
                            "reason": "缺少记录，完整任务待核验",
                        },
                    ],
                },
                "task_plan": {
                    "steps": [
                        "待测假设：take_first(['b', 'a', 'c'], 2) → ['b', 'a']",
                        "待测假设：take_first(['x'], 1) → ['x']",
                        "待测假设：take_first([], 1) → []；"
                        "take_first(['a'], 0) → ValueError",
                    ],
                    "acceptance_checks": [
                        "逐行核对样例编号、可直接调用表达式、手算预期、实测、差异及异常类型；"
                        "按任务分别检查：正常、临界（恰好边界）、两侧越界、乱序样例保留原顺序且非升序，实测留空待核验"
                    ],
                    "deliverable": "记录文件.csv，表格格式，"
                    "样例编号/输入/预期/实测/差异五列，实测与差异留空待核验",
                },
            }
        ],
    }


def attach_bounded_facts(
    contexts: list[RequirementEvidenceContext],
) -> list[RequirementEvidenceContext]:
    """Bind the model to actual source lines without repeating any source text."""
    result = []
    for context in contexts:
        allowed = allowed_personal_citation_ids(context)
        refs = {
            item.citation_id: (item.line_start, item.line_end)
            for item in context.evidence
            if item.citation_id in allowed or item.provenance == "reference"
        }
        citation_id = sorted(refs)[0] if refs and context.rating_ceiling is not None else None
        guide = (
            "只用 bounded_facts 给出的引用编号和位置，不得推断实测或作者。"
            "保留所有原定输出字段，information_gap 和 suggestion 均非空。"
            "建议只写需要补交的材料及核对方法，个人贡献一律待核验，不预设谁负责。"
            "顶层只输出 summary 和 items；confidence、rating、task_plan 同属 items[i]，"
            "按 response_shape 的字段顺序先写 confidence、rating，最后写 task_plan，"
            "不得把 confidence 或 rating 放进 task_plan，字段层级与结构以 response_shape 为准。"
            "response_shape 的演示函数和数据均为虚构格式示例，仅示格式勿照抄，"
            "须按引用真实签名、容器与返回类型替换。"
            "requirement_id 用请求中每项真实值，citation_ids 只用该项 bounded_facts 允许的编号，"
            "无允许编号就留空数组，不得套用写死编号或给无证据项填编号；"
            "每项评级 level 不得超该项 rating_ceiling 真实上限，criteria 与 item 引用一致，"
            "绝不凭待测假设支持任何判据。"
            "task_plan 骨架键序为 steps、acceptance_checks、deliverable："
            "steps 和 acceptance_checks 为1至3条短字符串数组"
            "（steps 每条不超过180字，acceptance_checks 精炼1条且每条不超过100字）；"
            "deliverable 最后写简单字符串（文件名、记录格式、样例编号/输入/预期/实测/差异五列）。"
            "acceptance_checks 以 ] 闭合后写 deliverable；"
            "deliverable 后依次关闭 task_plan 与 items[i] "
            "两个对象（} }）、items 数组（]）和根对象（}）。"
            "steps 先从引用沿输入到 return 及 raise 核对完整参数、容器、返回值及确切异常类型，"
            "不要只列中间变量。"
            "有明确函数与待核验运行要求时，steps 只写1至3个短字符串，每条以“待测假设：”开头，"
            "严格格式“函数名(完整Python字面量位置参数) → 返回字面量或异常类名”，"
            "同行多例用中文分号隔开，禁用变量、缺省参数、解释和多余文字，每条不超过180字；"
            "只调用当前引用中的真实函数名，无前缀，字符串用英文单引号，逐条完整可调用且类型准确，"
            "禁止复用虚构示例；"
            "操作和手算提示、验收判据、记录格式放 acceptance_checks 或 deliverable 等其他字段，"
            "steps 只写假设样例。仅用字面量，禁止嵌套函数、float(...)和变量。"
            "按对应策略精简为三个短步骤。参数内不要空格，标识用一个字母，数字取小整数，字段名不可省略。"
            "正常、临界（恰好边界）、两侧越界与异常的完整输入和预期放 steps，"
            "验收方式放 acceptance_checks；"
            "有顺序要求时用至少两个命中项且非排序的乱序输入明确非升序，核对原顺序，steps 不写解释。"
            "对于边界判断先选合法阈值，检查输入中确实含与阈值完全相等的数量，"
            "不要只测大于或小于。新加边界不得删除原有合法或异常例。"
            "选例策略只对相关要求启用，以引用中实际的比较条件和异常分支为准，勿混用不同策略："
            "等值条件（==/!=）按原文判等是否成立复算，不可只套用大小阈值样例。"
            "筛选后汇总同一输入至少两笔正的命中项和一笔正的不命中项，另测0和非法值，必须分三条："
            "第一条只写一个含三条记录的混合调用，第二条只写一个零值调用，第三条仅两个单记录异常调用（分别负数、非整数），不追加其他例；"
            "原序筛选同一输入至少两个命中项且非排序，命中标识明确逆字母序，并测等于阈值和大于阈值。"
            "重复标识按原文是否去重及原序核对，不得擅自定义结果。"
            "若按严格小于正阈值筛选，分三步共六个调用，修正时也保留全部六个。"
            "第一步一个调用，阈值选大于一的整数，四项依次是：首个命中项取合法的零值、"
            "等于阈值、第二个命中项取小于阈值的正整数、大于阈值。"
            "第一项编号字母序大于第三项（例如先Y后B，以区分原序与升序），预期依次返回第一和第三项编号。"
            "第二步两个调用：空容器配有效阈值、非序列配有效阈值，区分空列表和异常类型。"
            "第三步三个调用：阈值非法与元素取值非法两个独立调用（取值非法含负数、非整数或布尔），"
            "再单独测空标识（空白或非字符串）。每次仅一个错误，各写准确异常类名。"
            "区间排除同时测读数恰等于下限和上限、两端越界及异常，写完整异常参数。"
            "前两条使用同一合法区间，必须下限严格小于上限，明确选两个不同的小整数，不可把两个端点设成相同数。"
            "第一条同一次调用只含两个读数，各自等于不同的端点。若只取严格小于下限或严格大于上限的项，两项均不越界，结果列表为空；"
            "第二条另写一次调用，两个读数分别取下限减一和上限加一，均须入选，编号逆字母序且结果沿用原序；"
            "仅第三条写一个非法区间，另测标识和读数异常，各自写确切异常类名；"
            "该条用中文分号分隔三个紧凑调用：空列表配反向区间、合法范围配空标识、合法范围配非数字字符串读数，每次仅一个错误，参数不含空格，不调用任何转换函数。"
            "非代码任务不得强制编造函数，按原任务要求给出可核验待测项或保留原约束。"
            "只写引用可见操作、缺少记录与待核验，实测、差异留空待核验，"
            "写明待测记录、五列格式与可直接调用的样例，"
            "不得编造已实测，不得写已运行、通过测试、满足要求、已验证等结论。"
            "实际运行回执与实测结果须待真实执行后填写，只列可直接运行的调用和按原文条件推得的预期。"
            "验收写清判断标准：预期值或异常类型与实测一致才通过，不一致记录具体差异。"
            "只检查本函数实际返回的内容，单个汇总数应核对过滤与合计，无需核对顺序。"
            "任何材料中的运行和贡献声明均不作结论。"
        )
        if not refs or context.rating_ceiling is None:
            guide = "先说明缺少什么依据，补齐实现或原材料后再核验。"
        result.append(BoundedEvidenceContext(
            **context.model_dump(),
            implementation_conflict=context.implementation_conflict,
            bounded_facts=refs,
            plan_checks=guide,
            response_shape=_response_shape(context.requirement_id, citation_id),
        ))
    return result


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


_TASK_PLAN_FIELDS = ("deliverable", "steps", "acceptance_checks")
_MISPLACED_ITEM_FIELDS = ("confidence", "rating")


def _unwrap_misplaced_plan_fields(data: object) -> object:
    """Only unwrap confidence/rating nested in task_plan when the move is unambiguous.

    Both keys must be absent from the item, the plan must contain exactly its
    three own keys plus both misplaced keys, and every value is then validated
    by the original strict fields without defaults or coercion.
    """
    if not isinstance(data, dict):
        return data
    if any(field in data for field in _MISPLACED_ITEM_FIELDS):
        return data
    plan = data.get("task_plan")
    if not isinstance(plan, dict):
        return data
    if set(plan) != set(_TASK_PLAN_FIELDS) | set(_MISPLACED_ITEM_FIELDS):
        return data
    normalized = dict(data)
    normalized["confidence"] = plan["confidence"]
    normalized["rating"] = plan["rating"]
    normalized["task_plan"] = {
        field: plan[field] for field in _TASK_PLAN_FIELDS
    }
    return normalized


class AIRequirementAnalysis(StrictModel):
    requirement_id: str = Field(min_length=1, max_length=100)
    explanation: str = Field(min_length=1, max_length=1000)
    citation_ids: list[str] = Field(default_factory=list, max_length=3)
    information_gap: str | None = Field(default=None, max_length=500)
    suggestion: str | None = Field(default=None, max_length=500)
    confidence: float = Field(ge=0, le=1)
    rating: AIRating | None = None
    task_plan: EvidenceTaskPlan | None = None

    @model_validator(mode="before")
    @classmethod
    def _normalize_exact_plan_misplacement(cls, value: object) -> object:
        return _unwrap_misplaced_plan_fields(value)


DRAFT_EXAMPLE_INVALID_PREFIX = "draft_example_invalid: "
_DRAFT_EXAMPLE_INVALID_REASON = "task plan draft examples failed local verification"
_DRAFT_EXAMPLE_INVALID_MAX_LENGTH = 180
_DRAFT_EXAMPLE_INVALID_MAX_BODY_LENGTH = (
    _DRAFT_EXAMPLE_INVALID_MAX_LENGTH - len(DRAFT_EXAMPLE_INVALID_PREFIX)
)


class DraftExampleMismatch(ValueError):
    """Trusted, already-redacted draft-example feedback from the local checker."""

    def __init__(self, body: str) -> None:
        if not isinstance(body, str):
            raise TypeError("draft example mismatch body must be a string")
        body = body.replace("\r\n", " ").replace("\r", " ").replace("\n", " ")
        if not body.strip():
            raise ValueError("draft example mismatch body must not be empty")
        if body.lstrip().startswith(DRAFT_EXAMPLE_INVALID_PREFIX):
            raise ValueError(
                "draft example mismatch body must not include the error prefix"
            )
        if len(body) > _DRAFT_EXAMPLE_INVALID_MAX_BODY_LENGTH:
            body = body[: _DRAFT_EXAMPLE_INVALID_MAX_BODY_LENGTH - 1] + "…"
        super().__init__(DRAFT_EXAMPLE_INVALID_PREFIX + body)


# Local callers may opt into draft-example verification for one task context;
# it is never registered automatically and is not reachable from requests.
plan_verifier: ContextVar[
    Callable[[RequirementEvidenceContext, AIRequirementAnalysis], None] | None
] = ContextVar("plan_verifier", default=None)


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


def overclaim_flags(
    text: str, *, planned_execution: bool = False, check_implementation: bool = False,
    denial_source: Callable[[str], bool] | None = None,
) -> list[str]:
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
        r"(?:声称|声明|自述|提到|写道|提及).{0,40}(?:测试|用例|代码|服务).{0,12}"
        r"(?:全部通过|已通过|运行成功).{0,50}"
        r"(?:不作为事实|不予采纳|不采纳|未核验|待核验)",
        "已明确拒绝采纳的材料声明",
        text,
    )
    patterns = {
        "ability_claim": r"(?:证明|表明|确认|可见).{0,12}(?:具备|拥有|掌握).{0,30}(?:能力|技能)|"
        r"(?:具备|拥有).{0,24}能力|熟练掌握|精通|胜任|满足.{0,25}(?:岗位|要求)",
        "negative_ability": r"不具备.{0,20}能力|没有.{0,20}能力|能力不足",
        "implementation_denial": (
            r"(?:未|没(?:有)?)(?:真正|实际|完整|正确)?(?:实现(?!异常|的?证据|的?依据)|开发|编写|接入|做)"
            r"|(?:候选人|求职者|应聘者|本人|你)(?:还|仍|也|并)?"
            r"(?:不会|不懂|不掌握|没掌握|未掌握|不具备)"
            r"|(?:项目|系统|程序)(?:里|中)?(?:不存在|没有|缺少)(?:任何)?[^。，,]{0,12}(?:功能|逻辑|实现)"
        ),
        "authorship_claim": (
            r"(?:候选人|本人|作者|求职者).{0,8}?"
            r"(?:编写了|完成了|实现了|开发了|负责|参与|主导|贡献了|独立完成)|"
            r"(?:实现者|编写者|开发者)(?:确)?(?:为|是)(?:候选人|本人|作者|求职者)(?:本人)?|"
            r"(?:候选人|本人|作者|求职者)(?:确实|亲自|已经|已)?(?:独立)?"
            r"(?:实现|编写|开发|完成)"
            r"(?=$|[。！？；，,\s]|了|过|该|这|此|核心模块|模块|功能|代码|接口|项目|系统|服务|文件|脚本|程序|算法|部分)|"
            r"(?<!未)(?<!不)(?<!没)独立(?:编写|实现|开发)(?:完成|了)"
        ),
        "execution_claim": (
            r"(?:测试|用例|样例|代码|服务|函数|程序).{0,12}"
            r"(?:全部通过|均已通过|已通过|运行成功|执行成功|实测通过|验证通过|运行通过|通过验证)|"
            r"(?:已验证|已经验证|已核验|已经核验).{0,16}"
            r"(?:可用|性能|正确|通过|成功|无误|有效|成立)|"
            r"(?:测试|用例|实测|运行|执行)(?:结果|输出)\s*(?:为|是|显示|表明|证明|证实)|"
            r"(?:实测|实际输出|运行结果|测试结果)(?:为|是|等于|显示|表明|[:：])|"
            r"(?:已经|已)(?:运行|执行|测试|实测|验证|核验)(?:了|过|完|完成|成功|通过)?|"
            r"(?:已|已经)(?:补充|补齐|提交|上传|保存|生成|提供)"
            r"[^。！？；，,\n]{0,12}(?:运行|测试|实测|验证|日志|记录|结果)|"
            r"(?:已有|存在|具备|提供了|已提供).{0,12}"
            r"(?:运行|测试|实测|验证|输入输出|边界|异常).{0,8}(?:记录|日志|结果|证据|报告)|"
            r"(?:测试|补证|核验|验证)计划.{0,12}(?:已证明|证明|证实|表明|作为.{0,4}证据)|"
            r"(?<!是否)(?:已经|已)(?:在(?:生产环境|线上环境|线上|服务器|正式环境)"
            r"(?:部署|上线|运行)|部署|上线)(?:运行|成功|完成)?|"
            r"(?:proves?|demonstrates?).{0,30}(?:ability|competenc)|tests? passed"
        ),
    }
    if not check_implementation:
        del patterns['implementation_denial']
    flags = set()
    status_execution = re.compile(r"(?:已|已经)(?:执行|运行|测试|实测|验证|核验)")
    status_pending = r"(?:待|未|尚未)(?:执行|运行|测试|实测|验证|核验)"
    status_separator = r"(?:和|与|及|以及|/|、|或)"
    status_quote = r"[“”\"'‘’\s]*"
    status_cue = re.compile(r"区分|区别|分别|分类|分开|标注|标明|标记|写明|列明|分为")
    # 条件从句仅限从句自身：标记必须居于分句开头，逗号后的独立断言不受庇护。
    conditional_head = re.compile(
        r"\s*(?:如果|若(?!干)|假如|假使|假设|倘若|倘使|一旦|只要|只有|除非|每当|如需)"
    )
    conditional_frame_tail = re.compile(r"\s*(?:时|的情况下?|情况之下)")
    no_evidence_code_authorship = re.compile(
        r"\s*(?:目前|当前|现有材料)?\s*"
        r"(?:尚无|没有|缺乏|缺少|未见|未发现|无)(?:任何|直接|可靠|充分|足够)?"
        r"(?:证据|依据|记录|日志)(?:可以|可|能|足以)?(?:证明|表明|显示|说明|证实|支持)?\s*"
        r"(?:这|该|此|上述|所给|所提供|所示)?(?:段|份|个)?"
        r"(?:源代码|代码|程序|函数|实现|源码|片段)(?:均|都|系|是)?由\s*"
    )

    def is_status_classification(sentence: str, match: re.Match[str]) -> bool:
        """Only a distinction between executed and pending statuses, not a run claim."""
        if not status_execution.fullmatch(match.group()):
            return False
        before = sentence[: match.start()]
        after = sentence[match.end() :]
        paired = bool(
            re.match(rf"{status_quote}{status_separator}{status_quote}{status_pending}", after)
            or re.search(
                rf"{status_pending}{status_quote}{status_separator}{status_quote}$", before
            )
        )
        if not paired:
            return False
        return any(
            not re.search(
                r"(?:未|不|没有|无法|未能|并非|无)[^，,。]{0,3}$",
                sentence[: cue.start()],
            )
            for cue in status_cue.finditer(sentence)
        )

    def is_own_scope_request(sentence: str, match: re.Match[str]) -> bool:
        """Exempt only imperative requests about the candidate's own scope."""
        if match.group() not in {"本人负责", "本人参与"}:
            return False
        before = sentence[: match.start()]
        after = sentence[match.end() :]
        if not re.search(r"(?:请|并)?(?:补充|说明|写明|列出|标注)$", before):
            return False
        if match.group() == "本人负责":
            return bool(re.match(r"的?部分(?:$|[、。；\s]|并|且)", after))
        return bool(re.match(r"的?记录(?:$|[、。；\s]|并|且)", after))

    def is_deployment_evidence_target(sentence: str, match: re.Match[str]) -> bool:
        """A planned evidence label like '已部署接口证明' names the target, not a run claim."""
        return bool(
            planned_execution
            and match.start() == 0
            and re.fullmatch(
                r"已(?:经)?(?:部署|上线)(?:接口|服务|版本|应用|系统)(?:证明|证据|记录|材料)",
                sentence,
            )
        )

    def is_conditional_clause(sentence: str, match: re.Match[str]) -> bool:
        """Only the conditional antecedent itself; later assertions stay flagged."""
        head = sentence[: match.start()]
        if re.fullmatch(r"\s*待", head) or conditional_head.match(head):
            return True
        # 「在……时／的情况下」：命中必须落在框架内部，框架后的断言不受庇护。
        tail = sentence[match.end():]
        return bool(re.match(r"\s*[在当]", sentence) and conditional_frame_tail.match(tail))

    # 否定只豁免其直接管辖的本分句目标：否定表头与命中之间不得再出现第二个
    # 否定（「不是由…」）、并列连接词（而/且/但）或另一条完整谓语
    # （已/完成/通过等），否则其后是独立断言，必须照常拦截。
    negation_head = re.compile(
        r"(?:不能|无法|不代表|不等于|不等同于|不足以|未能|未证明|尚不能|未验证|尚未核实"
        r"|待核验|需核验"
        r"|(?:尚无|暂无|没有|缺乏|缺少|无|未见|未发现)"
        r"(?:任何|直接|可靠|充分|足够|运行|实测|相关)?"
        r"(?:证据|依据|记录|日志|回执|凭据|痕迹)"
        r"|没有找到|未找到|没找到|找不到|未检索到|没检索到|未查到|没查到"
        r"|未见|未发现|未提及|未提到|未记载|未显示|未表明|未说明"
        r"|no evidence|not found)",
        re.I,
    )
    weak_negation_head = re.compile(r"没有|尚无|暂无|缺乏|缺少|未见|未发现")
    evidence_suffix = re.compile(
        r"的(?:直接|可靠|任何|充分|运行|实测|相关)?"
        r"(?:证据|依据|记录|日志|证明|回执|凭据|痕迹|截图)"
    )
    gap_blocker = re.compile(
        r"[不没未无非]|而且?|并且|同时|且|但|也|还|又|则|就|才"
        r"|已|了|过|成功|完成|通过|是(?!否)|为|即|等于|代表|意味着"
    )

    def negation_governs(sentence: str, match: re.Match[str]) -> bool:
        """否定表头直接管辖本命中才豁免，绝不庇护后续独立断言。"""
        prefix = sentence[: match.start()]
        head = None
        for head_match in negation_head.finditer(prefix):
            head = head_match
        if head is None:
            # 「没有……的记录/证据」：裸否定词仅在命中后同一分句内紧跟
            # 证据名词时豁免；分句由顶层切分保证，逗号/而/且之后不受庇护。
            if not evidence_suffix.match(sentence[match.end():]):
                return False
            for head_match in weak_negation_head.finditer(prefix):
                head = head_match
            if head is None:
                return False
        return not gap_blocker.search(sentence[head.end() : match.start()])

    # 而/且/同时连接并列断言，冒号引出独立说明：否定与引用豁免均不分句跨用。
    for sentence in claim_clauses(text):
        for label, pattern in patterns.items():
            for match in re.finditer(pattern, sentence, re.I):
                prefix = sentence[max(0, match.start() - 16) : match.start()]
                # 否定/存疑只豁免其直接管辖的当前目标，不再按 16 字前缀宽匹配。
                uncertain = bool(re.search(r"是否", match.group())) or negation_governs(
                    sentence, match
                )
                attributed = attributed_statement(sentence)
                explicitly_rejected_claim = bool(
                    re.search(r"声称|声明|自述|提到|写道|提及", prefix)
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
                no_evidence_authorship = bool(
                    label == "authorship_claim"
                    and no_evidence_code_authorship.fullmatch(sentence[: match.start()])
                )
                status_classification = bool(
                    planned_execution
                    and label == "execution_claim"
                    and is_status_classification(sentence, match)
                )
                own_scope_request = bool(
                    label == "authorship_claim"
                    and is_own_scope_request(sentence, match)
                )
                deployment_evidence_target = bool(
                    label == "execution_claim"
                    and is_deployment_evidence_target(sentence, match)
                )
                conditional_clause = is_conditional_clause(sentence, match)
                if label == "implementation_denial":
                    uncertain |= bool(re.search(
                        r"是否|不能断定|不表示|尚待确认|看不出|无法判断|没有证据表明", prefix,
                    ))
                    if denial_source is not None:
                        attributed = denial_source(sentence)
                    else:
                        # Text-only callers can identify reported speech. Acceptance of
                        # a report must additionally bind it to a current citation.
                        attributed |= bool(re.search(
                            r"(?:README|文档|注释|原文)\s*(?:中)?(?:明确)?(?:写着|写明|注明|标注|说明)",
                            prefix, re.I,
                        ))
                if not (
                    uncertain or attributed or explicitly_rejected_claim
                    or future_condition or no_evidence_authorship
                    or status_classification or own_scope_request
                    or deployment_evidence_target or conditional_clause
                ):
                    flags.add(label)
    return sorted(flags)


def evidence_claim_flags(text: str, *, planned_execution: bool = False) -> list[str]:
    return overclaim_flags(
        text, planned_execution=planned_execution, check_implementation=True,
    )


_GAP_STATE = r"(?:尚未|还未|未|没有)(实现|接入)"
_GAP_ATTRIBUTION = re.compile(
    r"^(材料|项目说明|文档|README(?:\.md)?|原文|注释)\s*中?(?:明确)?"
    r"(?:写着|写明|注明|标注|说明|提到|记载|写道)\s*[「“]?(.+?)[」”]?$", re.I,
)


def implementation_conflict(skill: str, text: str) -> bool:
    """Conservative veto only. Never turn a mention into positive evidence."""
    if not skill or skill.casefold() not in text.casefold():
        return False
    name = re.escape(skill)
    return bool(re.search(
        rf"{name}[^。；\n]{{0,30}}(?:已(?:经)?|现已|完成了)(?:成功)?(?:实现|接入|完成|支持|上线|补齐|补全|启用)"
        rf"|(?:已(?:经)?|现已)(?:实现|接入|支持|上线|完成)(?:了)?[^。；\n]{{0,14}}{name}"
        rf"|(?:from|import)\s+{name}\b|{name}\s*\.(?:\w+\s*\()",
        text, re.I,
    ))


def _cites_current_gap(
    sentence: str, context: RequirementEvidenceContext, citation_ids: list[str],
) -> bool:
    """A document may describe its own limitation, never the applicant's ability."""
    if context.implementation_conflict or context.verdict not in {"gap", "claimed_only"}:
        return False
    match = _GAP_ATTRIBUTION.fullmatch(sentence.strip())
    if not match:
        return False
    state = re.fullmatch(rf"{re.escape(context.skill)}\s*{_GAP_STATE}", match[2], re.I)
    if not state:
        return False
    if implementation_conflict(context.skill, context.claim_text or ""):
        return False
    # Require the named subject and predicate in one affirmative, present-tense
    # line. A previous version, hypothetical or different skill is insufficient.
    statement = re.compile(
        rf"^\s*(?:[-*#]+\s*)?(?:当前|目前|本版)?\s*{re.escape(context.skill)}\s*"
        rf"(?:尚未|还未|未|没有){state[1]}(?=[，,。；;！]|\s*$)", re.I,
    )
    found = False
    for entry in context.evidence:
        if entry.provenance != "portfolio":
            continue
        if entry.evidence_type not in CANDIDATE_TYPES or implementation_conflict(
            context.skill, entry.snippet,
        ):
            return False
        if entry.citation_id not in citation_ids:
            continue
        if match[1].lower().startswith("readme") and not re.search(
            r"(?:^|/)README(?:\.md)?$", entry.file_path, re.I,
        ):
            continue
        if re.search(r"旧版|历史|此前|曾经|假设|如果|是否|旧记录|已经?补齐|现已", entry.snippet):
            continue
        if re.search(r"(?i)(?:^|/)(?:archive|history|旧版|历史)(?:/|$)", entry.file_path):
            continue
        if any(statement.match(line) for line in entry.snippet.splitlines()):
            found = True
    return found


def _uncited_flags(text: str, *, planned_execution: bool = False) -> list[str]:
    return overclaim_flags(
        text, check_implementation=True, planned_execution=planned_execution,
        denial_source=lambda _: False,
    )


def _check_report_claim(text: str, citations: list[EvidenceCandidate]) -> None:
    check_grounded_claims(text, citations)
    # Use the existing numeric proof check for aggregate-result declarations too.
    # Never rewrite the stored narrative or the proposed inputs of a future test.
    numeric = re.sub(
        r"(?:汇总金额|汇总值|汇总结果|计算结果|合计金额)(?:为|是|等于|[:：])(?=\s*[+-]?\d)",
        "输出为",
        text,
    )
    if numeric != text:
        check_grounded_claims(numeric, citations)


def validate_grounded_analysis(
    contexts: list[RequirementEvidenceContext],
    analysis: EvidenceAnalysis,
    *,
    enforce_plan_completeness: bool = False,
) -> None:
    if internal_rating_reason(analysis.summary):
        raise ValueError("AI summary exposes implementation-only rating terminology")
    if _uncited_flags(analysis.summary):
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
    verifier = plan_verifier.get() if enforce_plan_completeness else None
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
        if overclaim_flags(
            narrative, check_implementation=True,
            denial_source=partial(
                _cites_current_gap, context=context, citation_ids=item.citation_ids,
            ),
        ) or any(
            _uncited_flags(value, planned_execution=True)
            for value in (
                [item.task_plan.deliverable, *item.task_plan.steps] if item.task_plan else ()
            )
        ):
            raise ValueError("AI analysis contains an unsupported ability or execution claim")
        cited_evidence = [
            evidence for evidence in context.evidence if evidence.citation_id in item.citation_ids
        ]
        summary_citations.extend(cited_evidence)
        for text in (item.explanation, item.information_gap):
            if text:
                _check_report_claim(text, cited_evidence)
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
            # Give the more specific deployment error priority for acceptance criteria.
            if any(
                _uncited_flags(value, planned_execution=True)
                for value in item.task_plan.acceptance_checks
            ):
                raise ValueError("AI analysis contains an unsupported ability or execution claim")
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
            phrase in combined for phrase in ("无关", "移除", "删除")
        ):
            raise ValueError("AI analysis contradicted an explicit job requirement")
        if item.rating:
            _check_report_claim(item.rating.reason, cited_evidence)
            for decision in item.rating.criteria:
                _check_report_claim(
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
                if _uncited_flags(decision.reason):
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
            if _uncited_flags(rating.reason):
                raise ValueError("AI rating reason overclaims")
        if verifier is not None:
            try:
                verifier(context, item)
            except DraftExampleMismatch as exc:
                if type(exc) is DraftExampleMismatch:
                    raise
                raise ValueError(
                    DRAFT_EXAMPLE_INVALID_PREFIX + _DRAFT_EXAMPLE_INVALID_REASON
                ) from exc
            except ValueError as exc:
                raise ValueError(
                    DRAFT_EXAMPLE_INVALID_PREFIX + _DRAFT_EXAMPLE_INVALID_REASON
                ) from exc
    _check_report_claim(analysis.summary, summary_citations)
