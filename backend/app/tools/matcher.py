from __future__ import annotations

import re
from dataclasses import dataclass, field, replace
from uuid import UUID

from app.tools.code_analyzer import (
    CodeEvidence,
    FrozenRetrievalSource,
    ProjectFileSnapshot,
    canonical_skill,
    find_evidence,
)
from app.tools.evidence_quota import EvidenceQuotaPolicy
from app.tools.evidence_selection import select_test_context
from app.tools.hybrid_retrieval import VERSION as HYBRID_RETRIEVAL_VERSION
from app.tools.hybrid_retrieval import order_context, retrieve_requirement_candidates
from app.tools.requirement_conditions import assess_requirement
from app.tools.resume_parser import SkillClaim

STRENGTH_SCORE = {"high": 0.65, "medium": 0.4, "low": 0.15}
# v6 checks the requested behavior and separates counterevidence from support.
# Existing reports keep the formula and evidence captured when they were created.
FORMULA_VERSION = "evidence-v6"


@dataclass(frozen=True, slots=True)
class RequirementInput:
    id: UUID
    title: str
    skill: str
    weight: int


@dataclass(frozen=True, slots=True)
class MatchItemResult:
    requirement_id: UUID
    requirement_title: str
    skill: str
    claimed: bool
    claim_text: str | None
    evidence: CodeEvidence | None
    evidence_list: list[CodeEvidence]
    verdict: str
    ai_confidence: float | None
    rule_base_score: float
    weight: int
    final_score: float | None
    explanation: str
    formula_version: str


@dataclass(frozen=True, slots=True)
class MatchResult:
    overall_score: float | None
    items: list[MatchItemResult]
    gaps: list[str]
    claimed_only: list[str]
    summary: str
    retrieval_steps: list[dict] = field(default_factory=list)
    grounding_error: bool = False
    retrieval_sources: tuple[FrozenRetrievalSource, ...] = ()


@dataclass(frozen=True, slots=True)
class RuleEvidence:
    direct: list[CodeEvidence]
    clues: list[CodeEvidence]


def check_requirement(requirement: RequirementInput, files: list[ProjectFileSnapshot]):
    """Share the same static findings between semantic slot selection and scoring."""
    skill = canonical_skill(requirement.skill)
    hits = find_evidence(files, requirement.skill, requirement.title)
    checked = assess_requirement(skill, requirement.title, files, hits)
    clues = []
    if checked == [] and hits:
        clues.append(
            replace(
                hits[0], evidence_type="retrieved_context", strength="low",
                explanation="只发现相关技术线索，尚不能证明这项具体要求。",
            )
        )
    return RuleEvidence(hits if checked is None else checked, clues)


def match_candidate(
    requirements: list[RequirementInput],
    claims: list[SkillClaim],
    files: list[ProjectFileSnapshot],
    *,
    semantic_candidates: dict[UUID, list[CodeEvidence]] | None = None,
    reference_files: list[ProjectFileSnapshot] | None = None,
    rule_evidence: dict[UUID, RuleEvidence] | None = None,
) -> MatchResult:
    claims_by_skill = {canonical_skill(claim.skill): claim for claim in claims}
    quota = EvidenceQuotaPolicy.from_settings()
    items: list[MatchItemResult] = []
    weighted_total = 0.0
    total_weight = 0
    retrieved_count = 0

    for requirement in requirements:
        skill = canonical_skill(requirement.skill)
        claim = claims_by_skill.get(skill) if skill else None
        checked = (
            rule_evidence[requirement.id]
            if rule_evidence is not None else check_requirement(requirement, files)
        )
        detected_evidence, clues = checked.direct, checked.clues
        detected_keys = {
            (evidence.file_path, evidence.line_start, evidence.line_end)
            for evidence in [*detected_evidence, *clues]
        }
        semantic_evidence = [
            evidence
            for evidence in (semantic_candidates or {}).get(requirement.id, [])
            if (evidence.file_path, evidence.line_start, evidence.line_end) not in detected_keys
        ]
        semantic_keys = {
            (evidence.file_path, evidence.line_start, evidence.line_end)
            for evidence in semantic_evidence
        }
        # A SQL clue can locate a check of the same table even when the
        # original query alone does not meet the requirement. It stays a clue.
        anchors = detected_evidence or (clues if skill == "SQL" else [])
        retrieved_evidence = [
            evidence
            for evidence in retrieve_requirement_candidates(
                requirement.title, requirement.skill, files,
                primary=next(iter(anchors), None),
            )
            if (evidence.file_path, evidence.line_start, evidence.line_end)
            not in detected_keys | semantic_keys
        ]
        retrieved_count += len(retrieved_evidence)
        reference_evidence = [
            replace(evidence, provenance="reference")
            for evidence in find_evidence(
                reference_files or [], requirement.skill, requirement.title
            )
        ]
        reference_keys = {
            (evidence.file_path, evidence.line_start, evidence.line_end)
            for evidence in reference_evidence
        }
        reference_evidence.extend(
            replace(evidence, provenance="reference")
            for evidence in retrieve_requirement_candidates(
                requirement.title, requirement.skill, reference_files or []
            )
            if (evidence.file_path, evidence.line_start, evidence.line_end)
            not in reference_keys
        )
        evidence_list = [
            *detected_evidence,
            *order_context([*semantic_evidence, *retrieved_evidence, *clues]),
            *reference_evidence,
        ]
        if skill == "pytest":
            # Preserve one low-strength output candidate before the existing
            # twelve-source context cap; this does not affect strongest/score.
            first_context = select_test_context(evidence_list, 3)
            evidence_list = first_context + [e for e in evidence_list if e not in first_context]
        # 2+1 layering: when static detectors alone exceed the direct quota,
        # keep the reserved retrieval candidates inside the fixed-size prefix so
        # semantic/lexical recall is not starved before the prompt is built.
        evidence_list = quota.promote_candidates(evidence_list)
        # Retrieved candidates enrich the AI context but never raise the
        # deterministic verdict or score by themselves.
        strongest = detected_evidence[0] if detected_evidence else None
        if not skill:
            verdict = "unsupported"
            rule_score = 0.0
            explanation = "当前规则尚不支持评估此项要求，未计入分数；不代表用户缺少该能力。"
        elif strongest:
            verdict = "supported" if strongest.strength == "high" else "partial"
            rule_score = STRENGTH_SCORE[strongest.strength]
            explanation = strongest.explanation
            if re.search(
                r"优化|高并发|精通|熟练|性能|调优|optimization|performance", requirement.title, re.I
            ):
                rule_score = min(rule_score, 0.3)
                verdict = "partial"
                explanation += " 当前片段不能证明熟练程度、性能优化或完整业务实现，需进一步核验。"
        elif claim:
            verdict = "claimed_only"
            rule_score = 0.1
            explanation = "简历中存在该技能声明，但个人作品中暂未找到可验证证据"
        else:
            verdict = "gap"
            rule_score = 0.0
            explanation = "简历与个人作品中均未找到足够信息，当前无法确认该能力"
        if reference_evidence and not strongest:
            explanation += "；另有第三方参考代码，不计入个人实践评级"
        if skill:
            total_weight += requirement.weight
            weighted_total += rule_score * requirement.weight
        items.append(
            MatchItemResult(
                requirement_id=requirement.id,
                requirement_title=requirement.title,
                skill=requirement.skill,
                claimed=claim is not None,
                claim_text=claim.claim_text if claim else None,
                evidence=strongest,
                evidence_list=evidence_list,
                verdict=verdict,
                ai_confidence=None,
                rule_base_score=rule_score,
                weight=requirement.weight,
                final_score=round(rule_score * 100, 2) if skill else None,
                explanation=explanation,
                formula_version=FORMULA_VERSION,
            )
        )

    overall_score = round(weighted_total / total_weight * 100, 2) if total_weight else None
    gaps = [item.requirement_title for item in items if item.verdict == "gap"]
    claimed_only = [item.skill for item in items if item.verdict == "claimed_only"]
    verified_count = sum(item.verdict == "supported" for item in items)
    partial_count = sum(item.verdict == "partial" for item in items)
    unsupported_count = sum(item.verdict == "unsupported" for item in items)
    summary = (
        f"共{len(items)}项岗位要求，其中{verified_count}项有项目证据支撑，"
        f"{partial_count}项仅部分支持，"
        f"{len(claimed_only)}项仅有简历声明，{len(gaps)}项当前无法确认，"
        f"{unsupported_count}项暂不支持评估且不计分。分数为材料支持度，不是能力或录用结论。"
    )
    return MatchResult(
        overall_score,
        items,
        gaps,
        claimed_only,
        summary,
        retrieval_steps=[
            {
                "name": "混合检索补充候选上下文",
                "engine": HYBRID_RETRIEVAL_VERSION,
                "candidateCount": retrieved_count,
                "changesRuleScore": False,
                "semanticEmbedding": False,
            }
        ],
    )
