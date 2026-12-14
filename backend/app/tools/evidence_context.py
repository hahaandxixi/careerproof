"""Bounded, source-exact context retrieval. Never executes uploaded code."""

from __future__ import annotations

import ast
import hashlib
from dataclasses import dataclass, replace

from app.tools.code_analyzer import CodeEvidence, ProjectFileSnapshot
from app.tools.code_units import SourceUnit, SourceUnits, build_units
from app.tools.matcher import MatchResult

# Tiered default: a whole logic unit up to 120 lines (or 12k characters) is
# quoted verbatim; anything larger falls back to one bounded contiguous window
# that always keeps the verified anchor. 40/4000 used to be the only tier and
# silently capped every real-world function, which made React/TypeScript/Java
# and SQL evidence structurally unable to reach the top practice level.
MAX_LINES = 120
MAX_CHARACTERS = 12_000
LEGACY_MAX_LINES = 40
LEGACY_MAX_CHARACTERS = 4_000
MAX_EVIDENCE_PER_REQUIREMENT = 12

_UNIT_NOTE = "已补取整个函数及装饰器原文；未执行代码，测试结果与本人贡献需人工核验"
_UNIT_NOTE_CODE = "已补取完整函数/组件/类或语句块原文；未执行代码，测试结果与本人贡献需人工核验"
_PARTIAL_NOTE = "局部原文，不能据此判断完整实现；运行结果和本人贡献需人工核验"
_DEPENDENCY_NOTE = "完整依赖声明；仅证明声明，不能证明安装、运行或功能实现"


def source_key(evidence) -> tuple:
    return (evidence.file_path, evidence.line_start, evidence.line_end, evidence.evidence_type)


@dataclass(frozen=True, slots=True)
class ContextBudget:
    """Classified display budget: the unit tier first, a window tier second."""

    max_lines: int = MAX_LINES
    max_characters: int = MAX_CHARACTERS

    @property
    def truncated_note(self) -> str:
        return (
            f"上下文超过{self.max_lines}行或{self.max_characters}字符，"
            "只展示连续局部原文；其余实现和运行结果需人工核验"
        )


def default_budget() -> ContextBudget:
    """Configured tier, still clamped to a bounded default when unset."""
    from app.core.config import settings

    return ContextBudget(
        max_lines=int(settings.ai_context_max_lines),
        max_characters=int(settings.ai_context_max_characters),
    )


def _python_unit(tree: ast.AST, start: int, end: int) -> SourceUnit | None:
    functions = []
    for node in ast.walk(tree):
        if isinstance(node, ast.FunctionDef | ast.AsyncFunctionDef):
            node_start = min([node.lineno] + [d.lineno for d in node.decorator_list])
            node_end = node.end_lineno or node.lineno
            if node_start <= start <= end <= node_end:
                functions.append((node_end - node_start, node_start, node_end))
    if not functions:
        return None
    _, unit_start, unit_end = min(functions)
    return SourceUnit(unit_start, unit_end, "function", "python")


def _bounded_window(
    lines: list[str],
    wanted_start: int,
    wanted_end: int,
    anchor_start: int,
    anchor_end: int,
    budget: ContextBudget,
) -> tuple[int, int]:
    """Largest contiguous window inside ``wanted`` that keeps the anchor."""
    start, end = wanted_start, min(wanted_end, wanted_start + budget.max_lines - 1)
    if anchor_end > end:
        # Keep the existing head window for early anchors; for late anchors
        # shift a bounded continuous window towards them instead of collapsing.
        start = max(
            wanted_start,
            anchor_end - budget.max_lines + 1,
            min(anchor_start - budget.max_lines // 2, wanted_end - budget.max_lines + 1),
        )
        end = min(wanted_end, start + budget.max_lines - 1)
    while len("\n".join(lines[start - 1 : end])) > budget.max_characters:
        # Trim the farther side, never any part of the verified anchor. The
        # anchor budget check guarantees at least one removable side exists.
        before, after = anchor_start - start, end - anchor_end
        if before <= 0 and after <= 0:
            break
        if before > after:
            start += 1
        else:
            end -= 1
    return start, end


def retrieve_context(
    evidence: CodeEvidence,
    file: ProjectFileSnapshot,
    tree: ast.AST | None,
    *,
    budget: ContextBudget | None = None,
    units: SourceUnits | None = None,
) -> CodeEvidence:
    lines = file.content.splitlines()
    if evidence.content_hash != hashlib.sha256(file.content.encode("utf-8")).hexdigest():
        raise ValueError("Evidence source hash mismatch")
    start, end = evidence.line_start, evidence.line_end
    if not 1 <= start <= end <= len(lines):
        raise ValueError("Evidence source range is invalid")
    if evidence.snippet != "\n".join(lines[start - 1 : end]).strip()[:240]:
        raise ValueError("Evidence anchor does not match source")

    budget = budget or default_budget()
    unit: SourceUnit | None = None
    if "dependency" in evidence.evidence_type:
        unit = SourceUnit(start, end, "declaration", "config")
    elif tree is not None:
        unit = _python_unit(tree, start, end)
    else:
        scanner = units if units is not None else build_units(file.path, file.content)
        if scanner is not None:
            unit = scanner.find_unit(start, end)

    wanted_start, wanted_end = (
        (unit.start, unit.end)
        if unit is not None
        else (max(1, start - 2), min(len(lines), end + 6))
    )
    anchor_start, anchor_end = evidence.line_start, evidence.line_end
    anchor_text = "\n".join(lines[anchor_start - 1 : anchor_end])
    if anchor_end - anchor_start + 1 > budget.max_lines or len(anchor_text) > budget.max_characters:
        raise ValueError("Source anchor exceeds the context budget")

    shown_start, shown_end = _bounded_window(
        lines, wanted_start, wanted_end, anchor_start, anchor_end, budget
    )
    unit_complete = unit is not None and (shown_start, shown_end) == (wanted_start, wanted_end)
    truncated_lines = (
        0 if unit_complete else (wanted_end - wanted_start + 1) - (shown_end - shown_start + 1)
    )
    if unit_complete:
        if "dependency" in evidence.evidence_type:
            note = _DEPENDENCY_NOTE
        else:
            note = (
                _UNIT_NOTE
                if (unit is not None and unit.language == "python")
                else _UNIT_NOTE_CODE
            )
    elif unit is not None:
        note = budget.truncated_note
    else:
        note = _PARTIAL_NOTE
    snippet = "\n".join(lines[shown_start - 1 : shown_end])
    if not snippet.strip():
        raise ValueError("Source context is empty")
    return replace(
        evidence,
        line_start=shown_start,
        line_end=shown_end,
        snippet=snippet,
        context_complete=unit_complete,
        unit_complete=unit_complete,
        context_note=note,
        truncated_lines=max(0, truncated_lines),
        function_line_start=unit.start if unit is not None else None,
        function_line_end=unit.end if unit is not None else None,
        source_line_count=len(lines),
    )


def enrich_evidence(
    result: MatchResult,
    files: list[ProjectFileSnapshot],
    *,
    budget: ContextBudget | None = None,
) -> MatchResult:
    budget = budget or default_budget()
    file_map = {file.path.replace("\\", "/"): file for file in files}
    trees: dict[str, ast.AST | None] = {}
    scanners: dict[str, SourceUnits | None] = {}
    expanded = 0
    limited = 0
    truncated = 0
    items = []
    for item in result.items:
        evidence_list = []
        seen_sources = set()
        for evidence in item.evidence_list[:MAX_EVIDENCE_PER_REQUIREMENT]:
            file = file_map[evidence.file_path]
            if file.path not in trees:
                try:
                    trees[file.path] = (
                        ast.parse(file.content) if file.path.endswith(".py") else None
                    )
                except (SyntaxError, ValueError):
                    trees[file.path] = None
                scanners[file.path] = (
                    None if trees[file.path] is not None else build_units(file.path, file.content)
                )
            contextual = retrieve_context(
                evidence, file, trees[file.path], budget=budget, units=scanners[file.path]
            )
            # Distinct detector anchors can expand to one excerpt. Keep one
            # source before both model citation numbering and report storage.
            identity = (*source_key(contextual), contextual.snippet)
            if identity in seen_sources:
                continue
            seen_sources.add(identity)
            expanded += contextual.line_end > contextual.line_start
            limited += not contextual.context_complete
            truncated += contextual.truncated_lines
            evidence_list.append(contextual)
        items.append(
            replace(
                item,
                evidence_list=evidence_list,
                evidence=evidence_list[0] if evidence_list and item.evidence else None,
            )
        )
    return replace(
        result,
        items=items,
        retrieval_steps=[
            {
                "name": "补取并核对证据上下文",
                "rounds": 1 if expanded else 0,
                "expandedCount": expanded,
                "limitedCount": limited,
                "truncatedLines": truncated,
                "sourceExact": True,
                "maxLines": budget.max_lines,
                "maxCharacters": budget.max_characters,
            },
            *result.retrieval_steps,
        ],
    )
