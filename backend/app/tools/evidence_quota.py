"""One structured quota for the evidence that actually reaches the model.

Before this module the limits lived in two unrelated places: the configured
``ai_context_evidence_limit`` (default 2) and a hard-coded ``3`` in the
workflow. A requirement whose static detectors returned two or more fragments
therefore filled the prompt by itself, and the semantic/lexical retrieval
candidates were never exposed. The quota keeps the hard contract cap (three
citations per requirement) but reserves a slot for retrieval candidates and for
a later salvage/repair step.
"""

from __future__ import annotations

from dataclasses import dataclass

from app.tools.evidence_levels import CANDIDATE_TYPES

# Hard shape of RequirementEvidenceContext.evidence; the contract, not a taste.
MAX_CONTEXT_EVIDENCE = 3


def is_retrieval_candidate(evidence) -> bool:
    evidence_type = getattr(evidence, "evidence_type", None)
    if evidence_type is None and isinstance(evidence, dict):
        evidence_type = evidence.get("evidence_type", evidence.get("evidenceType"))
    return evidence_type in CANDIDATE_TYPES


def _covered_lines(selected: list) -> dict[str, set[int]]:
    covered: dict[str, set[int]] = {}
    for entry in selected:
        path = getattr(entry, "file_path", None)
        start = getattr(entry, "line_start", None)
        end = getattr(entry, "line_end", None)
        if path is not None and start is not None and end is not None:
            covered.setdefault(path, set()).update(range(start, end + 1))
    return covered


def _has_novel_lines(candidate, covered: dict[str, set[int]]) -> bool:
    path = getattr(candidate, "file_path", None)
    start = getattr(candidate, "line_start", None)
    end = getattr(candidate, "line_end", None)
    if path is None or start is None or end is None:
        return True
    shown = covered.get(path)
    if not shown:
        return True
    return any(line not in shown for line in range(start, end + 1))


def _overlaps_any(candidate, selected: list) -> bool:
    path = getattr(candidate, "file_path", None)
    start = getattr(candidate, "line_start", None)
    end = getattr(candidate, "line_end", None)
    if path is None or start is None or end is None:
        return False
    return any(
        getattr(entry, "file_path", None) == path
        and getattr(entry, "line_start", 0) <= end
        and start <= getattr(entry, "line_end", 0)
        for entry in selected
    )


@dataclass(frozen=True, slots=True)
class EvidenceQuotaPolicy:
    """Layered quota: direct detector evidence, retrieval, salvage reserve."""

    direct_limit: int = 2
    retrieval_quota: int = 1
    salvage_reserve: int = 1

    def __post_init__(self) -> None:
        for name in ("direct_limit", "retrieval_quota", "salvage_reserve"):
            value = getattr(self, name)
            if not 0 <= value <= MAX_CONTEXT_EVIDENCE:
                raise ValueError(f"{name} must be between 0 and {MAX_CONTEXT_EVIDENCE}")

    @property
    def total_limit(self) -> int:
        return MAX_CONTEXT_EVIDENCE

    @property
    def reserve(self) -> int:
        """Slots never handed to detector evidence when retrieval lines exist."""
        return min(max(self.retrieval_quota, self.salvage_reserve), MAX_CONTEXT_EVIDENCE - 1)

    @classmethod
    def from_settings(cls, direct_limit: int | None = None) -> EvidenceQuotaPolicy:
        if direct_limit is None:
            from app.core.config import settings

            direct_limit = int(settings.ai_context_evidence_limit)
        return cls(direct_limit=max(0, min(direct_limit, MAX_CONTEXT_EVIDENCE)))

    def select(self, evidence) -> list:
        """Direct evidence first, then the reserved retrieval candidates."""
        entries = list(evidence)
        direct = [entry for entry in entries if not is_retrieval_candidate(entry)]
        candidates = [entry for entry in entries if is_retrieval_candidate(entry)]
        direct_cap = min(self.direct_limit, MAX_CONTEXT_EVIDENCE)
        if candidates:
            direct_cap = min(direct_cap, MAX_CONTEXT_EVIDENCE - self.reserve)
        chosen = direct[:direct_cap]
        remaining = MAX_CONTEXT_EVIDENCE - len(chosen)
        covered = _covered_lines(chosen)
        # Never burn the reserved retrieval slot on a candidate whose lines are
        # already 100% covered by the selected direct evidence.
        novel_candidates = (
            [c for c in candidates if _has_novel_lines(c, covered)] if chosen else candidates
        )
        fresh = [c for c in novel_candidates if not _overlaps_any(c, chosen)]
        overlapping = [c for c in novel_candidates if _overlaps_any(c, chosen)]
        ordered_candidates = [*fresh, *overlapping]
        return [*chosen, *ordered_candidates[:max(0, remaining)]]

    def promote_candidates(self, evidence) -> list:
        """Move the reserved retrieval candidates inside a fixed-size prefix.

        Legacy consumers slice ``evidence_list[:k]`` before this layer exists.
        Placing the best candidates right after the direct block keeps them
        visible without changing detector evidence, strongest evidence or
        scores.
        """
        entries = list(evidence)
        direct = [entry for entry in entries if not is_retrieval_candidate(entry)]
        candidates = [entry for entry in entries if is_retrieval_candidate(entry)]
        if not candidates or len(direct) <= self.direct_limit:
            return entries
        head = direct[: self.direct_limit]
        promoted = candidates[: self.retrieval_quota]
        rest = direct[self.direct_limit :]
        return [*head, *promoted, *rest, *candidates[self.retrieval_quota :]]
