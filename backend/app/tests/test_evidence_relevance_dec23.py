"""Regression cases for local context selection. No model calls or project execution."""
from dataclasses import replace
from uuid import UUID

import pytest

from app.agents.evidence_workflow import build_evidence_contexts, run_evidence_workflow
from app.core.config import settings
from app.tools import hybrid_retrieval
from app.tools.code_analyzer import ProjectFileSnapshot
from app.tools.condition_evidence import anchor
from app.tools.evidence_context import enrich_evidence
from app.tools.evidence_selection import pytest_output_line
from app.tools.hybrid_retrieval import retrieve_requirement_candidates
from app.tools.matcher import RequirementInput, match_candidate

VERSION = str(UUID(int=1))
HANDLER = ProjectFileSnapshot(
    f"{VERSION}/api.py",
    """from fastapi import FastAPI, HTTPException
app = FastAPI()

@app.post("/orders")
def submit_order(item: dict):
    if item['id'] in orders:
        raise HTTPException(status_code=409)
    orders.append(item)
    return item
""",
)
CHECKS = ProjectFileSnapshot(
    f"{VERSION}/tests/test_orders.py",
    """def test_submit(client):
    first = client.post('/orders', json=ORDER)
    assert first.status_code == 201
    second = client.post('/orders', json=ORDER)
    assert second.status_code == 409
""",
)
API = RequirementInput(UUID(int=2), "使用 FastAPI 实现订单接口，返回清晰的冲突状态。", "FastAPI", 3)
PYTHON = RequirementInput(UUID(int=3), "使用 Python 处理重复订单。", "Python", 3)


@pytest.mark.parametrize(
    ("skill", "path"),
    [("Redis", "redis/worker.py"), ("FastAPI", "src/fastapi/routes.py"), ("SQL", "report.sql")],
)
def test_filename_alone_cannot_anchor_a_line(skill, path):
    files = [ProjectFileSnapshot(path, "# Redis FastAPI SQL\nvalue = 1\nother = 2")]
    assert retrieve_requirement_candidates(f"使用{skill}处理订单", skill, files) == []


def test_filename_noise_does_not_displace_real_use_in_same_file():
    file = ProjectFileSnapshot("redis/client.py", "import os\nimport random\nredis.get(key)")
    hits = retrieve_requirement_candidates("使用 Redis 缓存", "Redis", [file])
    assert [(h.line_start, h.snippet) for h in hits] == [(3, "redis.get(key)")]


def test_install_command_stays_available_for_explicit_environment_tasks():
    files = [ProjectFileSnapshot("README.md", "python -m pip install -r requirements.txt")]
    assert not retrieve_requirement_candidates("使用 Python 处理重复订单", "Python", files)
    assert retrieve_requirement_candidates("安装 Python 项目依赖", "Python", files)


@pytest.mark.parametrize("requirement", [API, PYTHON])
def test_handler_context_includes_its_actual_assertion_without_score_changes(requirement):
    files = [HANDLER, CHECKS, ProjectFileSnapshot("README.md", "python -m pip install -r req.txt")]
    baseline = match_candidate([requirement], [], [HANDLER])
    result = match_candidate([requirement], [], files)
    assert result.overall_score == baseline.overall_score
    assert result.items[0].evidence == baseline.items[0].evidence
    candidate = result.items[0].evidence_list[1]
    assert (candidate.file_path, candidate.line_start) == (CHECKS.path, 5)
    assert candidate.evidence_type == "retrieved_context" and candidate.strength == "low"
    context = build_evidence_contexts(enrich_evidence(result, files))[0]
    assert context.evidence[0].file_path == HANDLER.path
    assert context.evidence[1].snippet == CHECKS.content.rstrip()
    assert all(entry.file_path != "README.md" for entry in context.evidence)
    assert len(context.evidence) <= 3


@pytest.mark.parametrize(
    ("old", "new"),
    [
        ("/orders", "/returns"),
        ("client.post", "client.put"),
        ("409", "200"),
        ("assert second.status_code", "# assert second.status_code"),
        ("def test_submit", "@pytest.mark.skip\ndef test_submit"),
    ],
)
def test_same_test_name_does_not_imply_a_matching_request_or_status(old, new):
    checks = replace(CHECKS, content=CHECKS.content.replace(old, new))
    item = match_candidate([API], [], [HANDLER, checks]).items[0]
    assert all(e.file_path != CHECKS.path for e in item.evidence_list)


def test_matching_request_in_another_version_or_reference_cannot_supplement_handler():
    other = replace(CHECKS, path=f"{UUID(int=4)}/tests/test_orders.py")
    result = match_candidate([API], [], [HANDLER, other], reference_files=[CHECKS])
    assert all(e.file_path == HANDLER.path for e in result.items[0].evidence_list)


def test_absent_or_unrequested_behavior_does_not_create_a_new_test_candidate():
    requirement = replace(API, title="使用 FastAPI 实现订单接口，无需处理冲突。")
    result = match_candidate([requirement], [], [HANDLER, CHECKS])
    assert all(e.file_path == HANDLER.path for e in result.items[0].evidence_list)
    assert not match_candidate([API], [], [CHECKS]).items[0].evidence_list


def test_check_without_a_prior_success_does_not_confirm_a_repeated_submission():
    checks = replace(CHECKS, content=CHECKS.content.replace("== 201", "== 500"))
    item = match_candidate([PYTHON], [], [HANDLER, checks]).items[0]
    assert all(e.file_path != CHECKS.path for e in item.evidence_list)


def test_assertion_retrieval_respects_the_same_project_scan_limit(monkeypatch):
    monkeypatch.setattr(hybrid_retrieval, "MAX_SCANNED_LINES", 12)
    result = match_candidate([API], [], [HANDLER, CHECKS])
    assert all(e.file_path == HANDLER.path for e in result.items[0].evidence_list)


def test_markdown_transcript_supplements_real_test_but_does_not_rate_execution():
    report = ProjectFileSnapshot(
        f"{VERSION}/checks.md", "记录\n    python -B -m pytest -q\n    2 passed in 0.15s\n",
    )
    tests = RequirementInput(UUID(int=5), "使用 pytest 编写订单接口测试，覆盖重复订单", "pytest", 3)
    assert pytest_output_line(report.path, report.content) == 3
    files = [HANDLER, CHECKS, report]
    result = match_candidate([tests], [], files)
    assert result.overall_score == match_candidate([tests], [], [HANDLER, CHECKS]).overall_score
    context = build_evidence_contexts(enrich_evidence(result, files), max_evidence=2)[0]
    assert [e.file_path for e in context.evidence] == [CHECKS.path, report.path]
    output = context.evidence[1]
    assert output.snippet == report.content.rstrip()
    assert output.strength == "low" and output.evidence_type == "retrieved_context"
    assert match_candidate([tests], [], [report]).items[0].rule_base_score == 0


@pytest.mark.parametrize(
    "content", ["2 passed", "计划使用 pytest\n2 passed", "pytest -q\n其它结果\n2 passed"],
)
def test_markdown_needs_command_immediately_before_summary(content):
    assert pytest_output_line("checks.md", content) is None


@pytest.mark.parametrize("line", [
    "库存",
    "商品页只展示库存，没有进行扣减。",
    "库存与核算在海报中并排显示，但不涉及扣减规则。",
    "方案调整商品卡片，未涉及扣减及并发处理。",
])
def test_document_fragment_or_exclusion_does_not_supply_the_missing_terms(line):
    files = [ProjectFileSnapshot("scope.md", line)]
    assert not retrieve_requirement_candidates("库存并发扣减", "库存核算", files)


@pytest.mark.parametrize("line", [
    "库存核算只在本地进行，没有接入并发扣减。",
    "库存核算未实现。",
    "库存扣减测试失败。",
    "库存预占后自动释放，没有扣减时返回提示。",
    "库存锁会自动失效，没有并发扣减时仍需释放。",
    "按实际订单扣减库存并发出回执，不涉及退款。",
    "仓库负责人核对库存，没有扣减失败的记录。",
])
def test_keep_explicit_skill_caveats_and_negative_business_conditions(line):
    files = [ProjectFileSnapshot("notes.txt", line)]
    hits = retrieve_requirement_candidates("库存并发扣减", "库存核算", files)
    assert [h.snippet for h in hits] == [line]
    assert hits[0].strength == "low"


@pytest.mark.parametrize("requirement", [API, PYTHON])
def test_matched_check_precedes_semantic_readme_candidates(requirement):
    guide = ProjectFileSnapshot(
        "README.md", "使用 Python 3.12 安装依赖\npython -m pip install -r requirements.txt"
    )
    semantic = {requirement.id: [
        anchor(guide, requirement.skill, "semantic_document_candidate", n, n, "low", "语义文档")
        for n in (1, 2)
    ]}
    files = [HANDLER, CHECKS, guide]
    result = match_candidate([requirement], [], files, semantic_candidates=semantic)
    context = build_evidence_contexts(enrich_evidence(result, files), max_evidence=2)[0]
    assert context.evidence[1].file_path == CHECKS.path
    assert "second.status_code == 409" in context.evidence[1].snippet


@pytest.mark.asyncio
@pytest.mark.parametrize("with_output", [False, True])
async def test_configured_two_direct_slots_keep_both_checks_and_only_add_output(
    with_output, monkeypatch,
):
    checks = replace(CHECKS, content=CHECKS.content + (
        "\ndef test_invalid(client):\n"
        "    response = client.post('/orders', json={})\n"
        "    assert response.status_code == 422\n"
    ))
    guide = ProjectFileSnapshot("README.md", "python -m pip install -r requirements.txt")
    report = ProjectFileSnapshot("checks.md", "python -B -m pytest -q\n2 passed in 0.15s")
    files = [HANDLER, checks, guide] + ([report] if with_output else [])
    req = RequirementInput(UUID(int=5), "编写订单接口测试，覆盖重复订单和无效输入", "pytest", 3)
    semantic = {req.id: [
        anchor(guide, req.skill, "semantic_document_candidate", 1, 1, "low", "语义文档")
    ]}
    result = match_candidate([req], [], files, semantic_candidates=semantic)
    result = enrich_evidence(result, files)
    seen = []

    class Captured(Exception):
        pass

    class CaptureOnly:
        name = "offline_probe"

        async def analyze_evidence(self, *, contexts):
            seen.extend(contexts)
            raise Captured

    monkeypatch.setattr(settings, "ai_context_evidence_limit", 2)
    monkeypatch.setattr(settings, "ai_local_fallback_enabled", False)
    with pytest.raises(Captured):
        await run_evidence_workflow(result, provider_override=CaptureOnly())
    contexts = seen[0].evidence
    assert [e.file_path for e in contexts] == [checks.path] * 2 + (
        [report.path] if with_output else []
    )
    assert "second.status_code == 409" in contexts[0].snippet
    assert "response.status_code == 422" in contexts[1].snippet
    if with_output:
        assert contexts[2].snippet == report.content
        assert contexts[2].strength == "low"


@pytest.mark.parametrize("table", ["payments", "stock_events"])
def test_sql_verification_matches_same_table_and_version_only(table):
    file = ProjectFileSnapshot(
        f"{VERSION}/store.py",
        f'def rows(db):\n    return db.execute("SELECT * FROM {table}").fetchall()',
    )
    task = RequirementInput(UUID(int=4), "用 SQL 查询记录，验证重复写入后的条数", "SQL", 3)
    check = ProjectFileSnapshot(
        f"{VERSION}/test_store.py",
        f'def test_count(db):\n    n = db.execute("SELECT count(*) FROM {table}").fetchone()[0]'
        '\n    assert n == 1',
    )
    bad = [
        replace(check, path="other/test_old.py"),
        replace(check, path=f"{VERSION}/test_wrong.py",
                content=check.content.replace(table, "logs")),
        replace(check, path=f"{VERSION}/test_noop.py",
                content=check.content.replace("n == 1", "n == n")),
        replace(check, path=f"{VERSION}/test_reassigned.py",
                content=check.content.replace("assert n", "n = 1\n    assert n")),
    ]
    base = match_candidate([task], [], [file])
    files = [file, *bad, check]
    result = match_candidate([task], [], files)
    assert (result.overall_score, result.items[0].evidence) == (
        base.overall_score, base.items[0].evidence,
    )
    sent = build_evidence_contexts(enrich_evidence(result, files))[0].evidence
    assert sorted(e.file_path for e in sent) == [file.path, check.path]
    assert next(e for e in sent if e.file_path == check.path).snippet == check.content


def test_relevant_setup_comes_from_fixture_used_by_test():
    source = ProjectFileSnapshot(
        f"{VERSION}/test_store.py",
        "import pytest\n@pytest.fixture()\ndef unrelated():\n    return 1\n"
        "@pytest.fixture()\ndef store():\n    yield make_db()\n    clean_up()\n"
        "def test_add(store):\n    assert store.add() == 1",
    )
    signal = anchor(source, "Python", "pytest_test", 9, 10, "high", "检查记录")
    hits = retrieve_requirement_candidates(
        "说明测试的准备与清理", "Python", [source], primary=signal,
    )
    assert [e.line_start for e in hits] == [6]
    assert not retrieve_requirement_candidates("执行计算", "Python", [source], primary=signal)


def test_combined_sql_request_keeps_same_project_and_table_without_changing_score():
    other = str(UUID(int=9))
    title = "SQL 保存并查询支付信息，保证唯一约束"
    script = (
        "CREATE TABLE payments (id INTEGER UNIQUE);\n"
        "INSERT INTO payments (id) VALUES (?);\n"
        "SELECT id FROM payments;\n"
    )
    files = [
        ProjectFileSnapshot(f"{other}/README.md", title),
        ProjectFileSnapshot(f"{other}/app.sql", script.replace("payments", "orders")),
        ProjectFileSnapshot(f"{VERSION}/app.sql", script),
    ]
    hits = retrieve_requirement_candidates(title, "SQL", files)
    assert {h.file_path for h in hits[:3]} == {files[2].path}
    assert {h.line_start for h in hits[:3]} == {1, 2, 3}
    assert all(h.strength == "low" and h.evidence_type == "retrieved_context" for h in hits)
    note = replace(hits[0], file_path="README.md", snippet="消息推送\nRabbitMQ 未接入。")
    ordered = hybrid_retrieval.order_context([note, *hits[:3]])
    assert ordered[:3] == hits[:3] and ordered[3].snippet == note.snippet
    for warning in ["SQL 未实现。", "文档中提及的逻辑尚未实现。"]:
        note = replace(note, snippet=warning)
        assert hybrid_retrieval.order_context([note, *hits[:3]])[2].snippet == warning
    split = [
        replace(files[2], content=script.split("SELECT")[0]),
        ProjectFileSnapshot(f"{other}/read.sql", "SELECT id FROM payments;"),
    ]
    assert not retrieve_requirement_candidates(title, "SQL", split)
