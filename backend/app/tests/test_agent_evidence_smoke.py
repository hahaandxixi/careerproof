import asyncio
import hashlib
import json
from dataclasses import replace
from decimal import Decimal
from pathlib import Path

import httpx
import pytest

from app.agents.evidence_workflow import build_evidence_contexts
from app.agents.provider import EVIDENCE_PROMPT_VERSION, DeepSeekProvider
from app.core.config import settings
from evals import bounded_evidence_smoke as smoke


def packet_path() -> Path:
    # Current-source offline regression input is separate from immutable live preflights.
    return (
        Path(__file__).parent
        / "fixtures/current-20261226-submission/agent-offline-input.json"
    )


def packet() -> dict:
    return json.loads(packet_path().read_text(encoding="utf-8"))


def test_current_offline_packet_keeps_historical_cases_without_reauthorizing_them():
    data = packet()
    historical = smoke.ROOT / data["historicalPacket"]["path"]
    assert data["offlineOnly"] is True
    assert data["promptVersion"] == EVIDENCE_PROMPT_VERSION
    assert hashlib.sha256(historical.read_bytes()).hexdigest() == data["historicalPacket"]["sha256"]
    original = json.loads(historical.read_text(encoding="utf-8"))
    assert data["cases"] == original["cases"]
    assert data["limits"] == original["limits"]
    assert set(data["sourceHashes"]) == {
        *original["sourceHashes"],
        "backend/app/agents/plan_consistency.py",
        "backend/app/agents/evidence_policy.md",
        "backend/app/agents/input_budget.py",
        "backend/app/tools/cited_facts.py",
        "backend/app/tools/grounded_claims.py",
        "backend/app/tools/requirement_conditions.py",
        "backend/app/tools/hybrid_retrieval.py",
        "backend/app/tools/evidence_selection.py",
        "backend/app/tools/condition_evidence.py",
        "backend/app/tools/frontend_conditions.py",
        "backend/app/tools/pytest_requests.py",
        "backend/app/tools/python_business.py",
        "backend/app/tools/python_conditions.py",
        "backend/app/tools/python_numeric.py",
        "backend/app/tools/python_sequence_conditions.py",
        "backend/app/tools/sql_conditions.py",
        "backend/app/tools/sql_signup.py",
        "backend/app/tools/test_evidence_conditions.py",
        "backend/app/tools/validation_conditions.py",
    }
    smoke.check_agent_packet(data)



def test_p3_packet_is_immutable_and_only_the_reviewed_analyzer_changed():
    previous_path = packet_path().parents[1] / "current-20261215" / packet_path().name
    previous = previous_path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(previous).hexdigest() == (
        "d1e1fc9c8ce7937c3a0975c940e7b64a16a5b1d6d5daca5da519dee0b7fef13a"
    )
    original = json.loads(previous)
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(original)
    source = "backend/app/tools/code_analyzer.py"
    p5 = packet_path().parents[1] / "current-20261215-p5" / packet_path().name
    previous_bytes = p5.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(previous_bytes).hexdigest() == (
        "6704478cb23b81974df7023884b00fd55b06a1e1e1ee36a8ed6e434c407f365b"
    )
    original["sourceHashes"][source] = json.loads(previous_bytes)["sourceHashes"][source]
    assert json.loads(previous_bytes) == original


def test_skills_packet_updates_only_the_two_reviewed_offline_sources():
    p5 = packet_path().parents[1] / "current-20261215-p5" / packet_path().name
    old = json.loads(p5.read_text(encoding="utf-8"))
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(old)
    old["version"] = "agent-offline-regression-20261215-skills-v1"
    for source in (
        "backend/app/tools/code_analyzer.py",
        "backend/app/tools/requirement_conditions.py",
    ):
        digest = _skills_packet()["sourceHashes"][source]
        assert old["sourceHashes"][source] != digest
        old["sourceHashes"][source] = digest
    assert _skills_packet() == old


def _skills_packet() -> dict:
    path = packet_path().parents[1] / "current-20261215-skills" / packet_path().name
    assert hashlib.sha256(path.read_bytes().replace(b"\r\n", b"\n")).hexdigest() == (
        "39d81cea7c997c891d77c303243954a5a4cf587aeceb838d2b68271b06b7b532"
    )
    return json.loads(path.read_text(encoding="utf-8"))


def _verified_plans_packet() -> dict:
    path = packet_path().parents[1] / "current-20261216-verified-plans" / packet_path().name
    content = path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(content).hexdigest() == (
        "e53fe75e168931d9e4c1c3b1397eeb4da4749df6751eabbbc9d4f936ee1fa48a"
    )
    return json.loads(content)


def test_verified_plan_packet_only_refreshes_reviewed_sources():
    previous = _skills_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(previous)
    verified = _verified_plans_packet()
    previous["version"] = "agent-offline-regression-20261216-verified-plans-v1"
    for source in (
        "backend/app/agents/contracts.py",
        "backend/app/agents/evidence_workflow.py",
        "backend/app/tools/code_analyzer.py",
    ):
        digest = verified["sourceHashes"][source]
        assert previous["sourceHashes"][source] != digest
        previous["sourceHashes"][source] = digest
    assert verified == previous


def _boundaries_packet():
    path = packet_path().parents[1] / "current-20261216-boundaries" / packet_path().name
    raw = path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == (
        "84d2808413b021320c05bf836b7c33d813ebb3ff3079f3b4333f47d82e3c23e8"
    )
    return json.loads(raw)


def test_boundary_plans_refresh_only_prompt_and_affected_sources():
    boundary = _boundaries_packet()
    prior = _verified_plans_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(prior)
    prior["version"] = "agent-offline-regression-20261216-boundaries-v1"
    assert prior["promptVersion"] == "evidence-trust-v31-plan-grounding"
    prior["promptVersion"] = "evidence-trust-v33-plan-boundaries"
    for source in (
        "backend/app/agents/contracts.py",
        "backend/app/agents/provider.py",
        "backend/app/agents/evidence_workflow.py",
        "backend/app/tools/grounded_claims.py",
        "backend/app/tools/python_conditions.py",
        "backend/app/tools/python_numeric.py",
    ):
        digest = boundary["sourceHashes"][source]
        assert prior["sourceHashes"][source] != digest
        prior["sourceHashes"][source] = digest
    new_source = "backend/app/agents/plan_consistency.py"
    assert new_source not in prior["sourceHashes"]
    prior["sourceHashes"][new_source] = boundary["sourceHashes"][new_source]
    assert boundary == prior


def test_matching_packet_updates_only_reviewed_dependencies_and_prompt():
    prior = _boundaries_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(prior)
    prior["version"] = "agent-offline-regression-20261219-matching-v1"
    prior["promptVersion"] = "evidence-trust-v34-plan-examples"
    for source in (
        "backend/app/agents/contracts.py",
        "backend/app/agents/provider.py",
        "backend/app/agents/evidence_workflow.py",
        "backend/app/tools/requirement_conditions.py",
        "backend/app/tools/python_conditions.py",
        "backend/app/tools/sql_conditions.py",
    ):
        digest = _matching_packet()["sourceHashes"][source]
        assert prior["sourceHashes"][source] != digest
        prior["sourceHashes"][source] = digest
    assert _matching_packet() == prior


def _matching_packet():
    path = packet_path().parents[1] / "current-20261219-matching" / packet_path().name
    raw = path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == (
        "3bb63a73753c3b40c6396e567cf3d030f291fc0437aaea10b94968d4e308b6d7"
    )
    return json.loads(raw)


def test_budget_packet_refreshes_only_provider_without_reauthorizing_live_calls():
    prior = _matching_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(prior)
    prior["version"] = "agent-offline-regression-20261219-budget-v1"
    source = "backend/app/agents/provider.py"
    digest = _budget_packet()["sourceHashes"][source]
    assert prior["sourceHashes"][source] != digest
    prior["sourceHashes"][source] = digest
    assert _budget_packet() == prior


def _budget_packet():
    path = packet_path().parents[1] / "current-20261219-budget" / packet_path().name
    raw = path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == (
        "877507c6fb2bb6a5b53b8d26ab51ac2e5da52517c458a927ce8bbecdb582d6ad"
    )
    return json.loads(raw)


def test_csv_packet_only_updates_filter_dependency_without_changing_calls():
    prior = _budget_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(prior)
    prior["version"] = "agent-offline-regression-20261219-csv-v1"
    source = "backend/app/tools/python_conditions.py"
    digest = _csv_packet()["sourceHashes"][source]
    assert prior["sourceHashes"][source] != digest
    prior["sourceHashes"][source] = digest
    assert _csv_packet() == prior


def _csv_packet():
    path = packet_path().parents[1] / "current-20261219-csv" / packet_path().name
    raw = path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == (
        "e34430631156cb6d1197e911306b8b15cea6b38853540572fe5ddddff83f6c28"
    )
    return json.loads(raw)


def test_inventory_packet_preserves_examples_and_call_limits():
    prior = _csv_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(prior)
    prior["version"] = "agent-offline-regression-20261219-inventory-v1"
    for source in (
        "backend/app/tools/python_conditions.py",
        "backend/app/tools/requirement_conditions.py",
        "backend/app/tools/test_evidence_conditions.py",
    ):
        digest = _inventory_packet()["sourceHashes"][source]
        assert prior["sourceHashes"][source] != digest
        prior["sourceHashes"][source] = digest
    assert _inventory_packet() == prior


def _inventory_packet():
    path = packet_path().parents[1] / "current-20261219-inventory" / packet_path().name
    raw = path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == (
        "78d8423e670ece34687310fe5d5b5b00e29f857b3ac91557ce0b88a232c56d23"
    )
    return json.loads(raw)


def test_connected_packet_only_refreshes_reviewed_conditions_and_their_helpers():
    prior = _inventory_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(prior)
    prior["version"] = "agent-offline-regression-20261223-connected-v1"
    connected = _connected_packet()
    for source in (
        "backend/app/tools/requirement_conditions.py",
        "backend/app/tools/sql_conditions.py",
        "backend/app/tools/sql_signup.py",
        "backend/app/tools/test_evidence_conditions.py",
    ):
        digest = connected["sourceHashes"][source]
        assert prior["sourceHashes"][source] != digest
        prior["sourceHashes"][source] = digest
    for source in ("backend/app/tools/python_business.py", "backend/app/tools/pytest_requests.py"):
        assert source not in prior["sourceHashes"]
        digest = connected["sourceHashes"][source]
        prior["sourceHashes"][source] = digest
    assert connected == prior


def _connected_packet():
    path = packet_path().parents[1] / "current-20261223-connected" / packet_path().name
    raw = path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == (
        "64b7755fb823c2ef6f302a4f204322963bd99246c049ca725b22c50cd2aa9d81"
    )
    return json.loads(raw)


def test_citation_packet_pins_reviewed_sources_without_changing_inputs_or_limits():
    prior = _connected_packet()
    guarded = _guarded_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(prior)
    prior["version"] = "agent-offline-regression-20261224-citations-v1"
    prior["promptVersion"] = "evidence-trust-v40-citation-repair"
    for source in (
        "backend/app/agents/provider.py",
        "backend/app/agents/evidence_workflow.py",
        "backend/app/agents/contracts.py",
        "backend/app/tools/hybrid_retrieval.py",
        "backend/app/tools/matcher.py",
    ):
        digest = guarded["sourceHashes"][source]
        assert prior["sourceHashes"][source] != digest
        prior["sourceHashes"][source] = digest
    selector = "backend/app/tools/evidence_selection.py"
    assert selector not in prior["sourceHashes"]
    selector_bytes = (smoke.ROOT / selector).read_bytes()
    prior["sourceHashes"][selector] = hashlib.sha256(selector_bytes).hexdigest()
    old = packet_path().parents[1] / "current-20261224-citations" / packet_path().name
    raw = old.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == (
        "b546018e8b0a93af2549c8d946731cec132f378cba7f5719da01fb2e00297529"
    )
    historical = json.loads(raw)
    for name in ("backend/app/agents/provider.py", "backend/app/agents/evidence_workflow.py"):
        assert prior["sourceHashes"][name] != historical["sourceHashes"][name]
        historical["sourceHashes"][name] = prior["sourceHashes"][name]
    assert prior == historical
    prior["version"] = "agent-offline-regression-20261224-guarded-v1"
    prior["promptVersion"] = "evidence-trust-v41-source-limits"
    assert guarded == prior


def _guarded_packet():
    path = packet_path().parents[1] / "current-20261224-guarded" / packet_path().name
    raw = path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == (
        "71647a2c619ad27ef82e9a7efb4a63d5740d9cd968ac287e4f831bb8b5dbcf0b"
    )
    return json.loads(raw)


def test_sql_packet_only_refreshes_two_reviewed_statement_readers():
    prior = _guarded_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(prior)
    prior["version"] = "agent-offline-regression-20261224-sql-v1"
    for source in ("backend/app/tools/code_analyzer.py", "backend/app/tools/sql_conditions.py"):
        digest = hashlib.sha256((smoke.ROOT / source).read_bytes()).hexdigest()
        assert prior["sourceHashes"][source] != digest
        prior["sourceHashes"][source] = digest
    assert _sql_packet() == prior


def _sql_packet():
    path = packet_path().parents[1] / "current-20261224-sql" / packet_path().name
    raw = path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(raw).hexdigest() == (
        "a4593bfbc5be7c16d164dbedfe275819aa1456283912dc0b7ce49df32b12078b"
    )
    return json.loads(raw)


def test_submission_packet_keeps_the_same_cases_limits_and_offline_gate():
    prior = _sql_packet()
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(prior)
    prior["version"] = "agent-offline-regression-20261226-submission-v1"
    for source in ("backend/app/agents/provider.py", "backend/app/agents/evidence_workflow.py"):
        digest = hashlib.sha256((smoke.ROOT / source).read_bytes()).hexdigest()
        assert prior["sourceHashes"][source] != digest
        prior["sourceHashes"][source] = digest
    assert prior["offlineOnly"] is True
    assert packet() == prior


def test_prior_offline_packet_keeps_its_inputs_but_no_longer_matches_source():
    old_path = packet_path().parents[1] / "current-20261022" / packet_path().name
    # Old fixture had no eol attribute. Pin its LF Git blob on Windows as well.
    old = old_path.read_bytes().replace(b"\r\n", b"\n")
    assert hashlib.sha256(old).hexdigest() == (
        "a07109f653de77d6e7e0fdd3be500b632169a68a67e8bd66960eb4bba7ffb8b6"
    )
    previous = json.loads(old)
    current = _verified_plans_packet()
    for key in ("model", "batchId", "promptVersion", "cases", "limits", "historicalPacket"):
        assert previous[key] == current[key]
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(previous)


@pytest.mark.parametrize("marker", [True, False, None])
def test_offline_agent_rejects_default_transport_before_side_effects(monkeypatch, tmp_path, marker):
    data = packet()
    if marker is None:
        data.pop("offlineOnly")
    else:
        data["offlineOnly"] = marker
    monkeypatch.setattr(smoke, "get_ai_provider", lambda: object())
    monkeypatch.setattr(smoke, "STATE_ROOT", tmp_path / "state")
    with pytest.raises(smoke.SmokeStopped, match="requires MockTransport"):
        asyncio.run(smoke.execute_agent(data, tmp_path / "out.json", (Decimal(2), Decimal(8))))
    assert not list(tmp_path.iterdir())


def test_offline_packet_cannot_enable_live_cli(monkeypatch, tmp_path):
    monkeypatch.setattr(smoke, "get_ai_provider", lambda: pytest.fail("provider constructed"))
    monkeypatch.setattr(smoke, "checked_prices", lambda *_: pytest.fail("prices read"))
    monkeypatch.setattr("sys.argv", [
        "smoke", "--agent", "--live", "--packet", str(packet_path()),
        "--prices", str(tmp_path / "prices.json"), "--output", str(tmp_path / "out.json"),
    ])
    with pytest.raises(SystemExit) as error:
        smoke.main()
    assert error.value.code == 2
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("relative", [
    "backend/app/tools/cited_facts.py",
    "backend/app/tools/grounded_claims.py",
    "backend/app/tools/requirement_conditions.py",
    "backend/app/tools/hybrid_retrieval.py",
    "backend/app/tools/evidence_selection.py",
    "backend/app/tools/matcher.py",
    "backend/app/agents/provider.py",
    "backend/app/tools/condition_evidence.py",
    "backend/app/tools/frontend_conditions.py",
    "backend/app/tools/pytest_requests.py",
    "backend/app/tools/python_business.py",
    "backend/app/tools/python_conditions.py",
    "backend/app/tools/python_numeric.py",
    "backend/app/tools/python_sequence_conditions.py",
    "backend/app/tools/sql_conditions.py",
    "backend/app/tools/sql_signup.py",
    "backend/app/tools/test_evidence_conditions.py",
    "backend/app/tools/validation_conditions.py",

    "backend/app/agents/evidence_policy.md",
    "backend/app/agents/input_budget.py",
    "backend/app/agents/evidence_workflow.py",
    "backend/app/agents/contracts.py",
    "backend/app/tools/code_analyzer.py",
])
def test_reviewed_policy_and_budget_content_mutation_is_rejected(monkeypatch, tmp_path, relative):
    data = packet()
    source = (smoke.ROOT / relative).read_bytes()
    target = tmp_path / relative
    target.parent.mkdir(parents=True)
    target.write_bytes(source)
    data["sourceHashes"] = {relative: data["sourceHashes"][relative]}
    monkeypatch.setattr(smoke, "ROOT", tmp_path)
    smoke.check_agent_packet(data)
    target.write_bytes(source + b"\n# actual content mutation\n")
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(data)


def test_historical_agent_packet_is_rejected_after_reviewed_source_changes():
    historical = smoke.ROOT / packet()["historicalPacket"]["path"]
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(json.loads(historical.read_text(encoding="utf-8")))


def planning_request() -> dict:
    return {
        "model": "deepseek-flash",
        "thinking": {"type": "disabled"},
        "messages": [{"role": "user", "content": "synthetic"}],
        "max_tokens": 1200,
        "tool_choice": "auto",
        "tools": [
            {
                "type": "function",
                "function": {"name": "retrieve_more_evidence", "parameters": {"type": "object"}},
            }
        ],
    }


def analysis_request() -> dict:
    return {
        "model": "deepseek-flash",
        "thinking": {"type": "disabled"},
        "messages": [{"role": "user", "content": "synthetic analysis"}],
        "max_tokens": 1200,
    }


def answer(case: dict, citation: str) -> dict:
    return {
        "summary": "合成材料只展示代码线索，不能证明运行或录用。",
        "items": [
            {
                "requirement_id": case["requirementId"],
                "explanation": "引用只支持存在相关实现线索，运行与贡献仍待核验。",
                "citation_ids": [citation],
                "information_gap": "运行结果、测试执行与本人贡献未证明。",
                "suggestion": "补充可定位的运行记录并说明本人负责部分。",
                "confidence": 0.5,
                "rating": {
                    "level": 1,
                    "reason": "仅有相关实现线索。",
                    "criteria": [
                        {
                            "criterion": "relevance",
                            "supported": True,
                            "citation_ids": [citation],
                            "reason": "引用相关。",
                        },
                        {
                            "criterion": "operation",
                            "supported": False,
                            "citation_ids": [],
                            "reason": "未展示运行。",
                        },
                        {
                            "criterion": "task",
                            "supported": False,
                            "citation_ids": [],
                            "reason": "未展示完整任务。",
                        },
                    ],
                },
            }
        ],
    }


def tool_response(name: str, case: dict) -> httpx.Response:
    arguments = {"requirement_id": case["requirementId"]}
    if name == "retrieve_more_evidence":
        arguments["query"] = "rollback"
    return httpx.Response(
        200,
        json={
            "choices": [
                {
                    "message": {
                        "tool_calls": [
                            {
                                "function": {
                                    "name": name,
                                    "arguments": json.dumps(arguments),
                                }
                            }
                        ]
                    }
                }
            ],
            "usage": {"prompt_tokens": 100, "completion_tokens": 10},
        },
    )


def test_packet_and_guard_limits_are_fixed_before_any_send(tmp_path):
    data = packet()
    smoke.check_agent_packet(data)
    guard = smoke.AgentRequestGuard(Decimal(2), Decimal(8))
    guard.begin_case(data["cases"][0])
    guard.stage = "planning_1"
    for _ in range(smoke.AGENT_MAX_PER_CASE):
        asyncio.run(guard.before_send(planning_request()))
    with pytest.raises(smoke.SmokeStopped, match="allowance"):
        asyncio.run(guard.before_send(planning_request()))
    assert guard.case_counts["AG-01"] == smoke.AGENT_MAX_PER_CASE
    assert len(guard.attempts) == smoke.AGENT_MAX_PER_CASE


def test_batch_limit_is_twelve_across_cases():
    data = packet()
    guard = smoke.AgentRequestGuard(Decimal(2), Decimal(8))
    for case in data["cases"]:
        guard.begin_case(case)
        guard.stage = "planning_1"
        for _ in range(smoke.AGENT_MAX_PER_CASE):
            asyncio.run(guard.before_send(planning_request()))
    with pytest.raises(smoke.SmokeStopped, match="allowance"):
        asyncio.run(guard.before_send(planning_request()))
    assert len(guard.attempts) == smoke.AGENT_MAX_BATCH


def test_dynamic_request_hashes_are_recorded_and_context_source_is_guarded():
    data = packet()
    case = data["cases"][0]
    guard = smoke.AgentRequestGuard(Decimal(2), Decimal(8))
    guard.begin_case(case)
    guard.stage = "planning_1"
    asyncio.run(guard.before_send(planning_request()))
    changed = planning_request()
    changed["messages"][0]["content"] = "different legitimate tool result"
    guard.stage = "planning_2"
    asyncio.run(guard.before_send(changed))
    assert guard.attempts[0]["requestSha256"] != guard.attempts[1]["requestSha256"]

    contexts = build_evidence_contexts(smoke._agent_result(case), max_evidence=2)
    guard.validate_contexts(contexts)
    bad = contexts[0].model_copy(
        update={
            "evidence": [
                contexts[0].evidence[0].model_copy(update={"file_path": "project/other.py"})
            ]
        }
    )
    with pytest.raises(smoke.SmokeStopped, match="does not match packet"):
        guard.validate_contexts([bad])


def test_agent_rejects_same_path_snippet_and_citation_mismatch():
    data = packet()
    case = data["cases"][0]
    guard = smoke.AgentRequestGuard(Decimal(2), Decimal(8))
    guard.begin_case(case)
    contexts = build_evidence_contexts(smoke._agent_result(case), max_evidence=2)
    tampered_snippet = contexts[0].model_copy(
        update={
            "evidence": [
                contexts[0].evidence[0].model_copy(update={"snippet": "same path, changed text"})
            ]
        }
    )
    with pytest.raises(smoke.SmokeStopped, match="does not match packet"):
        guard.validate_contexts([tampered_snippet])
    mismatched_citation = contexts[0].model_copy(
        update={"evidence": [contexts[0].evidence[0].model_copy(update={"citation_id": "R1-E2"})]}
    )
    with pytest.raises(smoke.SmokeStopped, match="does not match packet"):
        guard.validate_contexts([mismatched_citation])


def test_agent_history_identity_and_content_must_match_packet():
    data = packet()
    case = data["cases"][2]
    guard = smoke.AgentRequestGuard(Decimal(2), Decimal(8))
    guard.begin_case(case)
    changed = dict(case["history"])
    changed["previousExplanation"] = "tampered history"
    with pytest.raises(smoke.SmokeStopped, match="identity/content changed"):
        guard.validate_history(changed)
    changed_identity = dict(case["history"])
    changed_identity["previousReportId"] = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
    with pytest.raises(smoke.SmokeStopped, match="identity/content changed"):
        guard.validate_history(changed_identity)


def test_agent_missing_usage_becomes_hard_stop_and_does_not_run_next_case(monkeypatch, tmp_path):
    data = packet()
    calls = []

    def reply(request):
        calls.append(request)
        return httpx.Response(
            200,
            json={
                "choices": [
                    {
                        "message": {
                            "tool_calls": [
                                {
                                    "function": {
                                        "name": "retrieve_more_evidence",
                                        "arguments": json.dumps(
                                            {
                                                "requirement_id": data["cases"][0]["requirementId"],
                                                "query": "rollback",
                                            }
                                        ),
                                    }
                                }
                            ]
                        }
                    }
                ],
            },
        )

    provider = DeepSeekProvider(
        api_key="synthetic-not-real",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        max_attempts=1,
        transport=httpx.MockTransport(reply),
    )
    monkeypatch.setattr(smoke, "get_ai_provider", lambda: provider)
    monkeypatch.setattr(smoke, "STATE_ROOT", tmp_path / "state")
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_provider", "deepseek")

    report = asyncio.run(
        smoke.execute_agent(data, tmp_path / "hard-stop.json", (Decimal(2), Decimal(8)))
    )

    assert report["status"] == "stopped"
    assert report["errorType"] == "AgentHardStop"
    assert report["externalRequests"] == 1
    assert len(report["results"]) == 1
    assert report["results"][0]["status"] == "hard_stop"
    assert report["results"][0]["humanReview"] is None
    assert "usage" in report["stopReason"].lower()
    assert len(calls) == 1


def test_workflow_uses_explicit_provider_override(monkeypatch):
    from app.agents.evidence_workflow import run_evidence_workflow

    data = packet()
    case = data["cases"][1]
    calls = []
    other_calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(
            200,
            json={
                "choices": [
                    {"message": {"content": json.dumps(answer(case, "R1-E1"), ensure_ascii=False)}}
                ],
                "usage": {"prompt_tokens": 100, "completion_tokens": 50},
            },
        )

    provider = DeepSeekProvider(
        api_key="synthetic-not-real",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        max_attempts=1,
        transport=httpx.MockTransport(handler),
    )
    other = DeepSeekProvider(
        api_key="synthetic-not-real",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        max_attempts=1,
        transport=httpx.MockTransport(lambda request: other_calls.append(request)),
    )
    monkeypatch.setattr("app.agents.evidence_workflow.get_ai_provider", lambda: other)
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_provider", "deepseek")
    monkeypatch.setattr(settings, "ai_max_retrieval_calls", 2)

    outcome = asyncio.run(
        run_evidence_workflow(
            smoke._agent_result(case),
            provider_override=provider,
        )
    )

    assert outcome.analysis is not None and not outcome.fallback_used
    assert len(calls) == 1
    assert other_calls == []


def test_agent_model_stop_is_not_labeled_program_skip(monkeypatch, tmp_path):
    data = packet()
    guard_holder = {}

    def handler(request):
        assert settings.ai_per_report_input_token_limit == 40_000
        body = json.loads(request.content)
        guard = guard_holder["guard"]
        case = next(row for row in data["cases"] if row["id"] == guard.case_id)
        if "tools" in body:
            return httpx.Response(
                200,
                json={
                    "choices": [{"message": {"content": ""}}],
                    "usage": {"prompt_tokens": 100, "completion_tokens": 5},
                },
            )
        return httpx.Response(
            200,
            json={
                "choices": [
                    {"message": {"content": json.dumps(answer(case, "R1-E1"), ensure_ascii=False)}}
                ],
                "usage": {"prompt_tokens": 150, "completion_tokens": 100},
            },
        )

    provider = DeepSeekProvider(
        api_key="synthetic-not-real",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        max_attempts=1,
        transport=httpx.MockTransport(handler),
    )
    original_guard = smoke.AgentRequestGuard

    def make_guard(*args, **kwargs):
        guard = original_guard(*args, **kwargs)
        guard_holder["guard"] = guard
        return guard

    monkeypatch.setattr(smoke, "AgentRequestGuard", make_guard)
    monkeypatch.setattr(smoke, "get_ai_provider", lambda: provider)
    monkeypatch.setattr(smoke, "STATE_ROOT", tmp_path / "state")
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_provider", "deepseek")
    monkeypatch.setattr(settings, "ai_per_report_input_token_limit", 40_000)

    report = asyncio.run(
        smoke.execute_agent(data, tmp_path / "model-stop.json", (Decimal(2), Decimal(8)))
    )

    assert report["externalRequests"] == 5
    assert report["results"][0]["status"] == "model_stopped"
    assert report["results"][1]["status"] == "program_skipped_planning"
    assert report["results"][2]["status"] == "model_stopped"
    assert all(row["accepted"] for row in report["results"])
    assert settings.ai_per_report_input_token_limit == 40_000


def test_agent_full_request_cap_includes_tool_schema_before_reservation():
    data = packet()
    guard = smoke.AgentRequestGuard(Decimal(2), Decimal(8))
    guard.begin_case(data["cases"][0])
    guard.stage = "planning_1"
    request = planning_request()
    request["tools"][0]["function"]["parameters"]["description"] = "x" * smoke.AGENT_INPUT_LIMIT
    with pytest.raises(smoke.SmokeStopped, match="input contract"):
        asyncio.run(guard.before_send(request))
    assert guard.attempts == []
    assert guard.reserved == 0


def test_full_agent_chain_uses_mock_transport_and_real_workflow(monkeypatch, tmp_path):
    data = packet()
    calls = []
    guard_holder = {}

    def handler(request):
        body = json.loads(request.content)
        guard = guard_holder["guard"]
        case = next(row for row in data["cases"] if row["id"] == guard.case_id)
        calls.append((guard.case_id, guard.stage, body))
        if "tools" in body:
            if guard.case_id == "AG-01":
                return tool_response("retrieve_more_evidence", case)
            if guard.case_id == "AG-03":
                return tool_response("get_previous_report_context", case)
            raise AssertionError("AG-02 must be program-skipped before planning")
        citation = "R1-E3" if guard.case_id == "AG-01" else "R1-E1"
        return httpx.Response(
            200,
            json={
                "choices": [
                    {"message": {"content": json.dumps(answer(case, citation), ensure_ascii=False)}}
                ],
                "usage": {"prompt_tokens": 150, "completion_tokens": 100},
            },
        )

    provider = DeepSeekProvider(
        api_key="synthetic-not-real",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        max_attempts=1,
        transport=httpx.MockTransport(handler),
    )
    other_calls = []
    other = DeepSeekProvider(
        api_key="synthetic-not-real",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        max_attempts=1,
        transport=httpx.MockTransport(lambda request: other_calls.append(request)),
    )
    original_guard = smoke.AgentRequestGuard

    def make_guard(*args, **kwargs):
        guard = original_guard(*args, **kwargs)
        guard_holder["guard"] = guard
        return guard

    monkeypatch.setattr(smoke, "AgentRequestGuard", make_guard)
    monkeypatch.setattr(smoke, "get_ai_provider", lambda: provider)
    monkeypatch.setattr("app.agents.evidence_workflow.get_ai_provider", lambda: other)
    monkeypatch.setattr(smoke, "STATE_ROOT", tmp_path / "state")
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_provider", "deepseek")
    monkeypatch.setattr(settings, "ai_max_retrieval_calls", 2)

    report = asyncio.run(
        smoke.execute_agent(data, tmp_path / "agent-report.json", (Decimal(2), Decimal(8)))
    )

    assert report["status"] == "structural_checks_complete_human_review_pending", report
    assert report["externalRequests"] == 5, report
    assert [row["id"] for row in report["results"]] == ["AG-01", "AG-02", "AG-03"]
    assert report["results"][0]["toolCalls"][0]["status"] == "completed"
    assert report["results"][0]["analysis"]["items"][0]["citation_ids"] == ["R1-E3"]
    assert report["results"][1]["toolCalls"] == []
    assert report["results"][1]["status"] == "program_skipped_planning"
    assert report["results"][2]["toolCalls"][0]["tool"] == "get_previous_report_context"
    assert "historyContext" not in report["results"][2]
    assert (
        not (tmp_path / "agent-report.json").read_text(encoding="utf-8").count("synthetic-not-real")
    )
    assert all(row["humanReview"] is None for row in report["results"])
    assert len(calls) == 5
    assert other_calls == []


def test_agent_checkpoint_failure_is_hard_stop_before_post():
    data = packet()
    guard = smoke.AgentRequestGuard(Decimal(2), Decimal(8))
    guard.begin_case(data["cases"][0])
    guard.stage = "analysis"

    def fail():
        raise RuntimeError("synthetic receipt write failure")

    guard.checkpoint = fail
    with pytest.raises(smoke.SmokeStopped, match="checkpoint"):
        asyncio.run(guard.before_send(analysis_request()))
    assert guard.stopped and guard.hard_stop_reason == "checkpoint_failed"
    assert len(guard.attempts) == 1
    with pytest.raises(smoke.SmokeStopped):
        asyncio.run(guard.before_send(analysis_request()))


def test_agent_source_mismatch_becomes_hard_stop_without_post(monkeypatch, tmp_path):
    data = packet()
    original = smoke._agent_result

    def tampered(row):
        result = original(row)
        item = result.items[0]
        bad = replace(item.evidence_list[0], snippet="same path, tampered text")
        updated = replace(item, evidence=bad, evidence_list=[bad, *item.evidence_list[1:]])
        return replace(result, items=[updated])

    calls = []
    provider = DeepSeekProvider(
        api_key="synthetic-not-real",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=5,
        max_attempts=1,
        transport=httpx.MockTransport(lambda request: calls.append(request)),
    )
    monkeypatch.setattr(smoke, "_agent_result", tampered)
    monkeypatch.setattr(smoke, "get_ai_provider", lambda: provider)
    monkeypatch.setattr(smoke, "STATE_ROOT", tmp_path / "state")
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_provider", "deepseek")

    report = asyncio.run(
        smoke.execute_agent(data, tmp_path / "source-stop.json", (Decimal(2), Decimal(8)))
    )

    assert report["status"] == "stopped"
    assert report["errorType"] == "AgentHardStop"
    assert report["externalRequests"] == 0
    assert len(report["results"]) == 1
    assert report["results"][0]["status"] == "hard_stop"
    assert calls == []


def test_agent_missing_usage_stops_and_keeps_reservation():
    data = packet()
    guard = smoke.AgentRequestGuard(Decimal(2), Decimal(8))
    guard.begin_case(data["cases"][0])
    guard.stage = "analysis"
    attempt = asyncio.run(guard.before_send(analysis_request()))
    with pytest.raises(smoke.SmokeStopped):
        asyncio.run(guard.after_response(attempt, {"choices": []}, 1))
    with pytest.raises(smoke.SmokeStopped):
        asyncio.run(guard.before_send(analysis_request()))
    assert len(guard.attempts) == 1 and guard.reserved == Decimal("0.0496")


def test_agent_provider_retry_cannot_bypass_guard(monkeypatch):
    data = packet()
    guard = smoke.AgentRequestGuard(Decimal(2), Decimal(8))
    guard.begin_case(data["cases"][0])
    guard.stage = "analysis"
    calls = []

    def reply(req):
        calls.append(req)
        return httpx.Response(503, json={"usage": {"prompt_tokens": 1, "completion_tokens": 0}})

    provider = DeepSeekProvider(
        api_key="synthetic-not-real",
        base_url="https://api.deepseek.com",
        model="deepseek-flash",
        timeout_seconds=1,
        max_attempts=3,
        transport=httpx.MockTransport(reply),
    )
    provider.durable_observer = guard
    with pytest.raises(smoke.SmokeStopped):
        asyncio.run(provider._completion(analysis_request()))
    assert len(calls) == len(guard.attempts) == 1
    with pytest.raises(smoke.SmokeStopped):
        asyncio.run(guard.before_send(analysis_request()))


def test_agent_packet_source_drift_is_rejected():
    data = packet()
    data["sourceHashes"]["backend/app/agents/evidence_workflow.py"] = "0" * 64
    with pytest.raises(smoke.SmokeStopped, match="source changed"):
        smoke.check_agent_packet(data)


def test_agent_batch_claim_is_exclusive(tmp_path):
    smoke.claim_batch(tmp_path, smoke.AGENT_BATCH_ID)
    with pytest.raises(FileExistsError):
        smoke.claim_batch(tmp_path, smoke.AGENT_BATCH_ID)


def test_offline_agent_cli_does_not_construct_provider(monkeypatch):
    monkeypatch.setattr(smoke, "get_ai_provider", lambda: pytest.fail("provider constructed"))
    monkeypatch.setattr("sys.argv", ["smoke", "--agent", "--packet", str(packet_path())])
    assert smoke.main() == 0
