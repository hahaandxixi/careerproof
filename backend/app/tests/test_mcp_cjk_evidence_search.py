"""Saved-report evidence search must tokenize Chinese the same way retrieval does."""

from types import SimpleNamespace
from uuid import uuid4

from app.schemas.mcp_tools import EvidenceQuery
from app.services.mcp_tools import dispatch


def evidence(citation_id: str, skill_path: str, snippet: str):
    return SimpleNamespace(
        citation_id=citation_id,
        file_path=skill_path,
        line_start=1,
        line_end=max(1, len(snippet.splitlines())),
        content_hash="synthetic-hash",
        provenance="portfolio",
        snippet=snippet,
    )


def saved_report():
    return SimpleNamespace(
        id=uuid4(),
        items=[
            SimpleNamespace(
                skill="MySQL",
                evidence_list=[
                    evidence(
                        "R1-E1",
                        "app/orders.py",
                        "def slow_query():\n"
                        "    # 数据库优化：为订单表增加联合索引\n"
                        "    return None",
                    )
                ],
            ),
            SimpleNamespace(
                skill="React",
                evidence_list=[
                    evidence(
                        "R2-E1",
                        "web/panel.jsx",
                        "export function Panel() {\n  return <main>动画列表</main>;\n}",
                    )
                ],
            ),
        ],
    )


async def run_search(monkeypatch, query: str):
    report = saved_report()

    async def owned(*_args):
        return report

    monkeypatch.setattr("app.services.mcp_tools.owned_report", owned)
    return await dispatch(None, None, "search_evidence", EvidenceQuery(
        report_id=report.id, query=query, limit=5
    ))


async def test_chinese_query_without_spaces_matches_saved_evidence(monkeypatch):
    result = await run_search(monkeypatch, "数据库优化")

    assert result["retrieval"] == "report-snapshot-lexical-v1"
    assert result["totalMatches"] == 1
    assert result["evidence"][0]["citationId"] == "R1-E1"
    assert result["evidence"][0]["skill"] == "MySQL"


async def test_chinese_evidence_is_ranked_by_shared_terms(monkeypatch):
    result = await run_search(monkeypatch, "动画")

    assert [hit["citationId"] for hit in result["evidence"]] == ["R2-E1"]


async def test_unrelated_query_still_returns_no_evidence(monkeypatch):
    assert (await run_search(monkeypatch, "区块链溯源"))["evidence"] == []


async def test_ascii_query_keeps_matching_skill_and_path(monkeypatch):
    assert (await run_search(monkeypatch, "MySQL"))["evidence"][0]["citationId"] == "R1-E1"
