"""Sprint 3 Track C: AI evidence-core regressions.

Covers the five high-leverage fixes: non-Python unit boundaries, the tiered
display budget and its redundancy guard, the 2+1 prompt quota, the lexical
line-index cache, and per-item salvage of a mostly-valid model answer.
"""

from __future__ import annotations

import ast
from dataclasses import asdict, replace
from time import perf_counter
from uuid import uuid4

import pytest

from app.agents.contracts import (
    AIRequirementAnalysis,
    EvidenceAnalysis,
    EvidenceCandidate,
    ModelUsage,
    RequirementEvidenceContext,
)
from app.agents.evidence_workflow import (
    _full_repair_feedback,
    _salvage_failed_items,
    build_evidence_contexts,
    item_validation_failures,
    salvage_applicable,
)
from app.agents.provider import SALVAGE_FEEDBACK_PREFIX, DeepSeekProvider
from app.tools.code_analyzer import CodeEvidence, ProjectFileSnapshot
from app.tools.evidence_context import retrieve_context
from app.tools.evidence_levels import classify_evidence
from app.tools.evidence_quota import EvidenceQuotaPolicy
from app.tools.function_coverage import redundant_source_request
from app.tools.hybrid_retrieval import (
    BUILDER_VERSION,
    cache_stats,
    clear_line_cache,
    line_cache_key,
    retrieve_requirement_candidates,
)
from app.tools.matcher import MatchResult, RequirementInput, match_candidate

TSX = """import { useMemo, useState } from 'react';

interface Props {
  items: string[];
}

export function ItemList({ items }: Props) {
  const [query, setQuery] = useState('');
  // a comment with } and { must not close the component
  const literal = '{ not a boundary }';
  const template = `value ${query} and } brace`;
  if (query) {
    return <ul>{items.filter((item) => item.includes(query)).map((item) => <li>{item}</li>)}</ul>;
  }
  const config = { limit: 10, nested: { deep: { deeper: true } } };
  return <ul>{items.slice(0, config.limit).map((item) => <li>{item}</li>)}</ul>;
}
"""

TS_SERVICE = """import type { Request } from './types';

export const handleRequest = async (request: Request): Promise<string> => {
  const url = request.url;
  return url;
};
"""

JAVA = """package demo;

import java.util.List;

public class OrderService {
    private final List<String> orders;

    public OrderService(List<String> orders) {
        this.orders = orders;
    }

    public String describe(int index) {
        // a comment with } brace
        String label = "value } inside";
        if (index < 0) {
            throw new IllegalArgumentException("negative");
        }
        return label + orders.get(index);
    }
}
"""

SQL = """-- a comment; with a semicolon
CREATE TABLE orders (
    id SERIAL PRIMARY KEY,
    status TEXT NOT NULL,
    payload JSONB
);

SELECT id, status
FROM orders
WHERE payload->>'name' = 'a;b'
  AND status IN (SELECT status FROM orders WHERE id > 0);
"""


def anchor(file: ProjectFileSnapshot, start: int, end: int | None = None) -> CodeEvidence:
    end = start if end is None else end
    return CodeEvidence(
        skill="Synthetic",
        evidence_type="python_code",
        file_path=file.path,
        line_start=start,
        line_end=end,
        snippet="\n".join(file.content.splitlines()[start - 1 : end]).strip()[:240],
        strength="medium",
        explanation="合成代码定位",
        content_hash=__import__("hashlib").sha256(file.content.encode("utf-8")).hexdigest(),
    )


def level_for(evidence: CodeEvidence, evidence_type: str, skill: str) -> int | None:
    snapshot = {
        "skill": skill,
        "evidenceList": [
            {
                **asdict(evidence),
                "evidenceType": evidence_type,
                "contextComplete": evidence.context_complete,
                "unitComplete": evidence.unit_complete,
            }
        ],
    }
    return classify_evidence(snapshot, "supported")["evidence_level"]


# 1. Non-Python units --------------------------------------------------------


@pytest.mark.parametrize(
    "path,content,start,end,kind,skill,evidence_type,expected_lines",
    [
        ("src/ItemList.tsx", TSX, 12, 12, "component", "React", "react_hooks", (7, 17)),
        ("src/service.ts", TS_SERVICE, 4, 4, "function", "TypeScript", "typescript_code", (3, 6)),
        ("src/OrderService.java", JAVA, 14, 14, "method", "Java", "java_class", (12, 19)),
        ("db/schema.sql", SQL, 3, 3, "statement", "PostgreSQL", "sql_schema", (2, 6)),
        ("db/schema.sql", SQL, 9, 9, "statement", "PostgreSQL", "sql_query", (8, 11)),
    ],
)
def test_non_python_units_are_complete_and_reach_level_three(
    path, content, start, end, kind, skill, evidence_type, expected_lines
):
    file = ProjectFileSnapshot(path, content)
    evidence = retrieve_context(anchor(file, start, end), file, None)
    assert evidence.unit_complete and evidence.context_complete
    assert evidence.truncated_lines == 0
    assert (evidence.function_line_start, evidence.function_line_end) == expected_lines
    assert evidence.snippet == "\n".join(
        content.splitlines()[expected_lines[0] - 1 : expected_lines[1]]
    )
    assert level_for(evidence, evidence_type, skill) == 3


def test_unbalanced_script_falls_back_instead_of_claiming_completeness():
    file = ProjectFileSnapshot("src/broken.ts", "export function broken() {\n  return 1;\n")
    evidence = retrieve_context(anchor(file, 2), file, None)
    assert not evidence.unit_complete
    assert not evidence.context_complete
    assert evidence.function_line_start is None


# 2. Tiered budget -----------------------------------------------------------


def test_medium_function_is_included_whole_within_the_budget():
    python_file = ProjectFileSnapshot("app.py", "def load(paths):\n" + "    value = index\n" * 80)
    evidence = retrieve_context(
        anchor(python_file, 40), python_file, ast.parse(python_file.content)
    )
    assert evidence.unit_complete and evidence.context_complete
    assert evidence.truncated_lines == 0
    assert (evidence.line_start, evidence.line_end) == (1, 81)

    body = "".join(f"  const step{index} = request.url;\n" for index in range(98))
    ts_file = ProjectFileSnapshot(
        "src/handle.ts",
        "export async function handle(request: Request): Promise<string> {\n"
        + body
        + "  return request.url;\n}\n",
    )
    evidence = retrieve_context(anchor(ts_file, 50), ts_file, None)
    assert evidence.unit_complete and evidence.context_complete
    assert evidence.truncated_lines == 0
    assert evidence.line_end - evidence.line_start + 1 == 101


def test_oversized_function_reports_truncation_and_stops_the_source_loop():
    file = ProjectFileSnapshot("app.py", "def huge():\n" + "    value = index\n" * 199)
    evidence = retrieve_context(anchor(file, 2), file, ast.parse(file.content))
    assert not evidence.unit_complete and not evidence.context_complete
    assert evidence.truncated_lines == 80
    assert evidence.line_end - evidence.line_start + 1 == 120
    assert redundant_source_request("需补充该函数完整上下文。", [evidence])
    partial = retrieve_context(anchor(file, 2), file, ast.parse(file.content))
    partial = replace(partial, truncated_lines=0, context_note="仅定位行")
    assert not redundant_source_request("需补充该函数完整上下文。", [partial])


# 3. 2+1 quota ---------------------------------------------------------------


def quota_result(evidence_types):
    file = ProjectFileSnapshot("app.py", "def handler(value):\n    return value\n")
    result = match_candidate([RequirementInput(uuid4(), "Python业务处理", "Python", 5)], [], [file])
    first = result.items[0].evidence_list[0]
    evidence = [
        replace(
            first,
            evidence_type=evidence_type,
            file_path=f"src/file{index}.py",
            line_start=index + 1,
            line_end=index + 1,
            snippet=f"def handler_{index}(value):\n    return value",
        )
        for index, evidence_type in enumerate(evidence_types)
    ]
    item = replace(result.items[0], evidence_list=evidence, evidence=evidence[0])
    return replace(result, items=[item])


def test_quota_keeps_one_retrieval_candidate_when_detectors_fill_the_window():
    result = quota_result(["python_code"] * 4 + ["retrieved_context"])
    contexts = build_evidence_contexts(result, max_evidence=2)
    types = [entry.evidence_type for entry in contexts[0].evidence]
    assert types == ["python_code", "python_code", "retrieved_context"]
    assert len(contexts[0].evidence) == 3

    wider = EvidenceQuotaPolicy(direct_limit=3).select(result.items[0].evidence_list)
    assert [entry.evidence_type for entry in wider].count("retrieved_context") == 1


def test_quota_does_not_force_a_candidate_when_none_exists():
    result = quota_result(["python_code"] * 3)
    contexts = build_evidence_contexts(result, max_evidence=3)
    assert len(contexts[0].evidence) == 3
    assert all(entry.evidence_type == "python_code" for entry in contexts[0].evidence)


# 4. Lexical line-index cache ------------------------------------------------


def test_line_index_cache_is_keyed_by_path_hash_and_builder():
    content = "def retry_order(order_id):\n    return retry_order(order_id)\n"
    key = line_cache_key("app/worker.py", content)
    assert key[0] == "app/worker.py"
    assert len(key[1]) == 64 and key[2] == BUILDER_VERSION
    assert line_cache_key("app/worker.py", content + "# changed")[1] != key[1]
    assert line_cache_key("app/other.py", content)[1] == key[1]


def test_line_index_cache_hits_across_requirements_and_is_faster():
    clear_line_cache()
    files = [
        ProjectFileSnapshot(
            "app/service.py",
            "\n".join(
                f"def handler_{index}(order_id):\n    return retry_order(order_id)"
                for index in range(1500)
            ),
        )
    ]
    started = perf_counter()
    cold = retrieve_requirement_candidates("实现订单重试处理", "retry_order", files)
    cold_ms = perf_counter() - started
    assert cold
    assert cache_stats()["misses"] == 1

    warm_ms = []
    for title in ("订单重试处理", "订单补偿处理", "订单重试处理"):
        started = perf_counter()
        warm = retrieve_requirement_candidates(title, "retry_order", files)
        warm_ms.append(perf_counter() - started)
        assert warm == cold
    stats = cache_stats()
    assert stats["hits"] >= 3 and stats["files"] == 1
    assert min(warm_ms) < cold_ms * 0.85


# 5. Per-item salvage --------------------------------------------------------


def salvage_context(index: int) -> RequirementEvidenceContext:
    citation = f"R{index + 1}-E1"
    return RequirementEvidenceContext(
        requirement_id=f"req-{index}",
        requirement_title=f"要求{index}",
        skill="Python",
        verdict="supported",
        rule_score=0.65,
        claimed=True,
        evidence=[
            EvidenceCandidate(
                citation_id=citation,
                file_path=f"src/mod{index}.py",
                line_start=1,
                line_end=2,
                snippet="def handler(value):\n    return value",
                evidence_type="python_code",
                strength="high",
                context_complete=True,
                unit_complete=True,
            )
        ],
        rating_rubric={},
        rating_ceiling=3,
    )


def answer_item(context: RequirementEvidenceContext, citation: str | None = None):
    return AIRequirementAnalysis(
        requirement_id=context.requirement_id,
        explanation="材料包含函数定义，运行结果待核验。",
        citation_ids=[citation or context.evidence[0].citation_id],
        information_gap="运行结果与本人贡献待核验。",
        suggestion="补充可核验的运行记录。",
        confidence=0.5,
    )


def analysis_of(items):
    return EvidenceAnalysis(
        summary="材料包含可见代码，运行与本人贡献待核验。",
        model="synthetic",
        usage=ModelUsage(input_tokens=10, output_tokens=20),
        items=items,
    )


class SalvageProvider(DeepSeekProvider):
    """Offline provider that answers only for the requirements it is sent."""

    name = "deepseek"

    def __init__(self):
        super().__init__(
            api_key="offline-placeholder",
            base_url="https://api.deepseek.com",
            model="deepseek-flash",
            timeout_seconds=1,
        )
        self.calls: list[tuple[list[str], str | None]] = []

    async def analyze_evidence(
        self,
        *,
        contexts,
        validation_feedback=None,
        previous_analysis=None,
        input_token_limit=None,
        output_token_limit=None,
    ):
        del previous_analysis, input_token_limit, output_token_limit
        self.calls.append(
            ([context.requirement_id for context in contexts], validation_feedback)
        )
        return analysis_of([answer_item(context) for context in contexts])


@pytest.mark.asyncio
async def test_salvage_keeps_valid_items_and_repairs_only_the_failed_one():
    contexts = [salvage_context(index) for index in range(3)]
    broken = answer_item(contexts[1], citation="R9-E9")
    original = analysis_of(
        [answer_item(contexts[0]), broken, answer_item(contexts[2])]
    )
    failures = item_validation_failures(contexts, original)
    assert set(failures) == {contexts[1].requirement_id}
    assert salvage_applicable(contexts, failures)

    provider = SalvageProvider()
    merged = await _salvage_failed_items(
        provider,
        MatchResult(None, [], [], [], ""),
        contexts,
        original,
        ValueError("synthetic unknown citation"),
        failures,
        input_token_limit=40_000,
        output_token_limit=4_000,
    )

    assert merged is not None
    assert [item.requirement_id for item in merged.items] == [
        context.requirement_id for context in contexts
    ]
    assert merged.items[0] == original.items[0]
    assert merged.items[2] == original.items[2]
    assert merged.items[1].citation_ids == [contexts[1].evidence[0].citation_id]
    assert provider.calls == [
        ([contexts[1].requirement_id], provider.calls[0][1]),
    ]
    feedback = provider.calls[0][1]
    assert feedback.startswith(SALVAGE_FEEDBACK_PREFIX)
    assert contexts[1].requirement_id in feedback
    assert provider.calls[0][1] is not None


def test_salvage_is_skipped_for_a_broadly_broken_answer():
    contexts = [salvage_context(index) for index in range(3)]
    failures = {context.requirement_id: "broken" for context in contexts}
    assert not salvage_applicable(contexts, failures)
    assert not salvage_applicable(contexts, {})


def test_full_repair_lists_every_failed_requirement_and_keeps_batch_error_separate():
    contexts = [salvage_context(index) for index in range(3)]
    answer = analysis_of([answer_item(context, citation="R9-E9") for context in contexts])
    answer.summary = "证明候选人具备Python能力"
    failures = item_validation_failures(contexts, answer)
    feedback = _full_repair_feedback(ValueError("invalid summary"), failures)
    assert feedback.splitlines() == [
        "invalid summary",
        *(
            f"{c.requirement_id}: AI analysis contains an unknown or cross-requirement citation"
            for c in contexts
        ),
    ]
