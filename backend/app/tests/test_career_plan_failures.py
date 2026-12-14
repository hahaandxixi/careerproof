"""Career-only failure categories; real provider parsing over offline MockTransport."""

import json
import logging
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError
from pydantic_core import PydanticCustomError

from app.agents.provider import DeepSeekProvider
from app.core.config import settings
from app.models.analysis import AnalysisTask
from app.schemas.analysis import CareerPlanRequest, RecommendationEvidence
from app.services import career_planning
from app.tests.test_career_change_attribution import JOB, OLD_VERSION, result


class RecordingSession:
    def __init__(self):
        self.rows = []

    def add(self, row):
        self.rows.append(row)

    async def flush(self):
        for row in self.rows:
            if isinstance(row, AnalysisTask) and row.id is None:
                row.id = uuid4()

    async def commit(self):
        pass


@pytest.fixture
def planning(monkeypatch):
    async def recommend(*_):
        return result()

    async def latest(*_):
        return None

    async def budget(*_):
        return True, None, {}

    monkeypatch.setattr(career_planning, "recommend_jobs", recommend)
    monkeypatch.setattr(career_planning, "latest_plan", latest)
    monkeypatch.setattr(career_planning, "_daily_ai_budget", budget)
    return RecordingSession(), CareerPlanRequest(
        resumeVersionId=OLD_VERSION, externalAiConsent=True,
    ), SimpleNamespace(id=uuid4())


@pytest.mark.parametrize("enabled,provider_name,expected", [
    (False, "deepseek", "external_ai_disabled"),
    (True, "mock", "mock_provider"),
    (True, "deepseek", "model_configuration_error"),
])
async def test_unavailable_configuration_never_sends_or_saves_a_plan(
    planning, monkeypatch, enabled, provider_name, expected,
):
    monkeypatch.setattr(settings, "ai_external_enabled", enabled)
    monkeypatch.setattr(settings, "ai_provider", provider_name)
    monkeypatch.setattr(settings, "deepseek_api_key", None)
    # The actual factory must handle disabled/mock/missing-key settings, not a fake provider.
    from app.agents.provider import get_ai_provider
    monkeypatch.setattr(career_planning, "get_ai_provider", get_ai_provider)

    def no_network(*_, **__):
        raise AssertionError("Configuration failure must never construct an HTTP client")

    monkeypatch.setattr(httpx, "AsyncClient", no_network)
    session, request, user = planning
    for _ in range(2):
        response = await career_planning.create_career_plan(session, request, user)
        assert response.ai_status == expected
        assert response.ai_plan is None and response.ai_fallback_used
        assert response.plan_id is None and response.recommendations
    assert session.rows == []


def answer():
    return {"comparison": "当前引用不足，请补充可核对的实现材料。", "focusJobId": str(JOB),
            "advice": [{"jobId": str(JOB), "reason": "当前没有可定位的SQL实现。",
                        "keyGap": "SQL实现材料待补充。", "nextTask": "提交SQL查询源码。",
                        "deliverable": "SQL查询源码", "steps": ["编写SQL查询"],
                        "acceptanceChecks": ["提供可定位的源码片段"],
                        "citationIds": []}]}


def test_prompt_covers_the_existing_wire_contract_and_task_limits():
    prompt = career_planning.PLAN_PROMPT
    for fact in (
        "输入岗位与jobId仅指jobs数组中的岗位",
        "comparison是1-600字的字符串", "focusJobId是输入中一个jobId的原样UUID字符串",
        "advice是1-3个对象的数组", "每个输入岗位恰好一项", "jobId原样复制本岗UUID字符串",
        "reason、keyGap、nextTask各是1-300字的字符串", "deliverable是1-200字的字符串",
        "citationIds是0-3个不重复字符串的数组", "只能原样复制本岗allowedIds中的编号",
        "steps和acceptanceChecks各是1-4个字符串的数组", "每个字符串1-200字",
        "即使只有一项，advice、citationIds、steps、acceptanceChecks也必须使用JSON数组",
        "citationRequired为false时返回空数组", "不能遗漏、改写或跨岗位借用",
        "不要再套一层taskPlan", "不能把档位变化归因于学生补证",
    ):
        assert fact in prompt


@pytest.mark.parametrize("field,invalid,code", [
    ("comparison", "长" * 601, "string_too_long"),
    ("focusJobId", "private-id", "uuid_parsing"),
    ("jobId", "private-id", "uuid_parsing"),
    ("reason", "长" * 301, "string_too_long"),
    ("keyGap", "长" * 301, "string_too_long"),
    ("nextTask", "长" * 301, "string_too_long"),
    ("deliverable", "长" * 201, "string_too_long"),
    ("steps", [], "too_short"),
    ("steps", ["步骤"] * 5, "too_long"),
    ("acceptanceChecks", ["条件"] * 5, "too_long"),
    ("citationIds", ["J1-E1"] * 4, "too_long"),
    ("advice", [], "too_short"),
    ("advice", answer()["advice"] * 4, "too_long"),
])
def test_wire_schema_failures_name_only_public_fields(field, invalid, code):
    body = answer()
    target = body if field in body else body["advice"][0]
    target[field] = invalid
    with pytest.raises(ValidationError) as raised:
        career_planning.parse_career_model_output(body)
    path = field if target is body else f"advice[0].{field}"
    assert career_planning._plan_schema_issues(raised.value) == f"{path}:{code}"


def test_schema_diagnostics_ignore_untrusted_paths_types_and_messages():
    error = ValidationError.from_exception_data("private-title", [
        {"type": PydanticCustomError("private-code", "private-message"),
         "loc": ("advice", 0, "private-field"), "input": "private-body"},
        {"type": "string_type", "loc": ("advice", 0, "taskPlan", "steps", 1),
         "input": {"private-key": "private-value"}},
    ])
    assert career_planning._plan_schema_issues(error) == (
        "output:invalid,advice[0].steps[1]:string_type"
    )


@pytest.mark.parametrize("location,expected", [
    (("advice", 1, "taskPlan", "steps"), "advice[1].steps"),
    (("advice", 2, "taskPlan", "acceptanceChecks", 3), "advice[2].acceptanceChecks[3]"),
    (("advice", 3, "taskPlan", "steps", 4), "advice[].steps[]"),
    (("advice", 123456, "citationIds", 2), "advice[].citationIds[2]"),
    (("advice", 1, "citationIds", 3), "advice[1].citationIds[]"),
    (("advice", -1, "citationIds", -1), "advice[].citationIds[]"),
    (("advice", 0, "private-key", 1), "output"),
    (("advice[0].steps",), "output"),
])
def test_schema_field_indices_are_bounded_by_their_own_array(location, expected):
    assert career_planning._plan_schema_field(location) == expected


def test_validly_shaped_citations_must_still_belong_to_their_job():
    first = result().recommendations[0]
    second = first.model_copy(deep=True, update={"job_id": uuid4()})
    body = answer()
    body["advice"].append({**body["advice"][0], "jobId": str(second.job_id)})
    for index, job in enumerate([first, second], 1):
        citation = f"J{index}-E1"
        job.evidence = [RecommendationEvidence(
            citation_id=citation, skill="SQL", file_path="query.sql", line_start=1,
            line_end=1, strength="medium", explanation="查询语句", snippet="select 1",
        )]
        body["advice"][index - 1]["citationIds"] = [citation]
    parse = career_planning.parse_career_model_output
    career_planning.validate_plan(parse(body), [first, second])
    body["advice"][0]["citationIds"] = ["J2-E1"]
    with pytest.raises(career_planning.CareerPlanContractError, match="unknown_or_cross_job"):
        career_planning.validate_plan(parse(body), [first, second])
    body["advice"][0]["citationIds"] = []
    with pytest.raises(career_planning.CareerPlanContractError, match="available_citation_omitted"):
        career_planning.validate_plan(parse(body), [first, second])


def test_wire_validity_does_not_override_the_implementation_requirement():
    body = answer()
    body["advice"][0].update(deliverable="SQL 运行日志", steps=["执行 SQL 查询并保存输出"])
    plan = career_planning.parse_career_model_output(body)
    with pytest.raises(career_planning.CareerTaskEvidenceGapConflict):
        career_planning.validate_plan(plan, result().recommendations)


@pytest.mark.parametrize("text", ["  ", "长" * 201])
def test_schema_diagnostics_keep_task_text_business_limits(text):
    body = answer()
    body["advice"][0]["steps"] = [text]
    plan = career_planning.parse_career_model_output(body)
    with pytest.raises(career_planning.CareerPlanContractError, match="invalid_task_step"):
        career_planning.validate_plan(plan, result().recommendations)


@pytest.mark.parametrize("fault,expected,stage", [
    ("timeout", "model_timeout", "model_request"),
    ("network", "model_network_error", "model_request"),
    ("protocol", "model_network_error", "model_request"),
    (400, "model_request_rejected", "model_request"),
    (401, "model_auth_error", "model_request"),
    (402, "model_quota_exceeded", "model_request"),
    (403, "model_auth_error", "model_request"),
    (429, "model_rate_limited", "model_request"),
    (503, "model_http_error", "model_request"),
    ("json", "model_json_invalid", "model_request"),
    ("json-private-finish", "model_json_invalid", "model_request"),
    ("nested-citations", "model_json_invalid", "model_request"),
    ("repairable-json", "model_json_invalid", "model_request"),
    ("truncated", "model_output_truncated", "model_request"),
    ("truncated-schema", "model_output_truncated", "model_request"),
    ("truncated-valid", "model_output_truncated", "model_request"),
    ("schema", "model_output_schema_invalid", "output_schema"),
    ("missing-task", "model_output_schema_invalid", "output_schema"),
    ("missing-nested", "model_output_schema_invalid", "output_schema"),
    ("missing-gap", "model_output_schema_invalid", "output_schema"),
    ("wrong-task-type", "model_output_schema_invalid", "output_schema"),
    ("invalid-check", "model_output_schema_invalid", "output_schema"),
    ("single-citation", "model_business_validation_failed", "business_validation"),
    ("private-field", "model_output_schema_invalid", "output_schema"),
    ("private-value", "model_output_schema_invalid", "output_schema"),
    ("mixed-task", "model_output_schema_invalid", "output_schema"),
    ("array", "model_output_schema_invalid", "model_request"),
    ("internal", "model_internal_error", "model_request"),
    ("citation", "model_business_validation_failed", "business_validation"),
    ("duplicate-citation", "model_business_validation_failed", "business_validation"),
    ("one-step", "validated", None),
    ("one-check", "validated", None),
    ("nested-task", "validated", None),
    ("valid", "validated", None),
])
async def test_real_provider_failure_stage_is_safe_and_specific(
    planning, monkeypatch, caplog, fault, expected, stage,
):
    requests = []

    async def handler(request):
        requests.append(request)
        wire = json.loads(request.content)
        assert wire["max_tokens"] == 1500, "no speculative budget increase"
        assert wire["response_format"] == {"type": "json_object"}
        system = wire["messages"][0]["content"]
        example_marker = "JSON格式示例（示例值须替换，岗位编号和引用编号来自输入）：\n"
        assert "保留示例中的字段名" in system and example_marker in system
        example_json = system.split(example_marker)[1].splitlines()[0]
        wire_example = json.loads(example_json)
        assert [row["jobId"] for row in wire_example["advice"]] == [str(JOB)]
        assert set(wire_example["advice"][0]) == set(answer()["advice"][0])
        with pytest.raises(career_planning.CareerPlanContractError, match="unfilled_plan_template"):
            career_planning.parse_career_model_output(wire_example)
        if fault == "timeout":
            raise httpx.ReadTimeout("synthetic-private-material", request=request)
        if fault == "network":
            raise httpx.ConnectError("synthetic-private-material", request=request)
        if fault == "protocol":
            raise httpx.RemoteProtocolError("synthetic-private-material", request=request)
        if fault == "internal":
            raise RuntimeError("synthetic-private-material")
        if isinstance(fault, int):
            return httpx.Response(fault, json={"error": "synthetic-private-material"})
        body = answer()
        item = body["advice"][0]
        if fault == "citation":
            item["citationIds"] = ["cross-job-secret-citation"]
        if fault == "duplicate-citation":
            item["citationIds"] = ["cross-job-secret-citation"] * 2
        if fault == "missing-task":
            del item["steps"]
        if fault == "missing-gap":
            del item["keyGap"]
            item["synthetic-private-field"] = "synthetic-private-material"
        if fault == "missing-nested":
            item["taskPlan"] = {key: item.pop(key) for key in ("deliverable", "steps")}
            del item["acceptanceChecks"]
        if fault == "wrong-task-type":
            item["steps"] = {"value": "编写SQL查询"}
        if fault == "one-step":
            item["steps"] = "编写SQL查询"
        if fault == "one-check":
            item["acceptanceChecks"] = "提供可定位的源码片段"
        if fault == "nested-task":
            item["taskPlan"] = {
                key: item.pop(key) for key in ("deliverable", "steps", "acceptanceChecks")
            }
        if fault == "invalid-check":
            item["acceptanceChecks"] = {"phrase":"synthetic-private-material"}
        if fault == "single-citation":
            item["citationIds"] = "J1-E1"
        if fault == "private-field":
            item["synthetic-private-field"] = "synthetic-private-material"
        if fault == "private-value":
            item["steps"] = [{"synthetic-private-field": "synthetic-private-material"}]
        if fault in {"mixed-task", "nested-citations"}:
            task_fields = ("deliverable", "steps", "acceptanceChecks")
            item["taskPlan"] = {key: item[key] for key in task_fields}
        malformed = '{"comparison":"synthetic-private-material'
        if fault in {"json", "json-private-finish", "truncated"}:
            content = malformed
        elif fault == "nested-citations":
            for key in task_fields:
                del item[key]
            item["taskPlan"]["citationIds"] = item.pop("citationIds")
            item_json = json.dumps(item, ensure_ascii=False)[:-1]
            content = '{"advice":[' + ",".join([item_json] * 3) + "]}"
        elif fault == "repairable-json":
            content = json.dumps(body, ensure_ascii=False)[:-1]
        else:
            content = json.dumps(
                [] if fault == "array" else
                {} if fault in {"schema", "truncated-schema"} else body, ensure_ascii=False,
            )
        truncated = fault in {"truncated", "truncated-schema", "truncated-valid"}
        finish_reason = "length" if truncated else "stop"
        if fault == "json-private-finish":
            finish_reason = "synthetic-private-material"
        return httpx.Response(200, json={"choices": [{
            "finish_reason": finish_reason,
            "message": {"content": content},
        }], "usage": {"prompt_tokens": 20, "completion_tokens": 10}})

    provider = DeepSeekProvider(
        api_key="synthetic-key", base_url="https://api.deepseek.com", model="deepseek-flash",
        timeout_seconds=1, max_attempts=1, transport=httpx.MockTransport(handler),
    )
    monkeypatch.setattr(career_planning, "get_ai_provider", lambda: provider)
    monkeypatch.setattr(settings, "ai_external_enabled", True)
    monkeypatch.setattr(settings, "ai_provider", "deepseek")
    session, request, user = planning
    async_task_id = uuid4()
    with caplog.at_level(logging.WARNING, logger=career_planning.__name__):
        response = await career_planning.create_career_plan(
            session, request, user, async_task_id=async_task_id,
        )
    assert len(requests) == 1
    assert response.ai_status == expected
    assert response.plan_id and response.recommendations
    assert bool(response.ai_plan) == (expected == "validated")
    task = next(row for row in session.rows if isinstance(row, AnalysisTask))
    saved = task.input_snapshot["result"]
    assert saved["aiStatus"] == expected
    assert bool(saved["aiPlan"]) == (expected == "validated")
    if expected == "validated":
        advice = saved["aiPlan"]["advice"][0]
        assert advice["taskPlan"] == {
            "deliverable": "SQL查询源码",
            "steps": ["编写SQL查询"],
            "acceptanceChecks": ["提供可定位的源码片段"],
        }
        assert "deliverable" not in advice
    records = [r for r in caplog.records if r.name == career_planning.__name__]
    if stage:
        assert len(records) == 1 and records[0].stage == stage
        assert records[0].reason == expected
        assert f"task_id={async_task_id}" in records[0].getMessage()
        safe = str(vars(records[0]))
        assert "synthetic-key" not in safe and "synthetic-private-material" not in safe
        assert "cross-job-secret-citation" not in safe
        assert "synthetic-private-field" not in safe
        issue = {
            "private-field": "advice[0]:unexpected_field",
            "mixed-task": "advice[0]:mixed_task",
            "schema": "advice:missing,comparison:missing,focusJobId:missing",
            "missing-task": "advice[0].steps:missing",
            "missing-gap": "advice[0].keyGap:missing",
            "missing-nested": "advice[0].acceptanceChecks:missing",
            "wrong-task-type": "advice[0].steps:list_type",
            "invalid-check": "advice[0].acceptanceChecks:list_type",
            "private-value": "advice[0].steps[0]:string_type",
        }.get(fault)
        if issue:
            assert records[0].schema_issues == issue
            assert f"schema_issues={issue}" in records[0].getMessage()
            assert records[0].finish_reason == "stop"
            assert records[0].error_type == (
                "CareerPlanContractError"
                if issue.endswith((":missing", ":unexpected_field", ":mixed_task"))
                else "ValidationError"
            )
            assert "编写SQL查询" not in safe
        else:
            assert not hasattr(records[0], "schema_issues")
        if fault in {"json", "json-private-finish", "truncated"}:
            assert records[0].finish_reason == {
                "json": "stop", "json-private-finish": "other", "truncated": "length",
            }[fault]
        if fault in {"json", "json-private-finish"}:
            assert records[0].json_input_length == len('{"comparison":"synthetic-private-material')
            assert records[0].json_error_position >= 0
    else:
        assert not records


async def test_daily_limit_keeps_candidates_without_request_or_new_history(planning, monkeypatch):
    async def denied(*_):
        return False, "daily_report_limit", {}

    async def forbidden(_):
        raise AssertionError("No HTTP request is allowed after a denied budget")

    monkeypatch.setattr(career_planning, "_daily_ai_budget", denied)
    monkeypatch.setattr(career_planning, "get_ai_provider", lambda: DeepSeekProvider(
        api_key="synthetic-key", base_url="https://api.deepseek.com", model="deepseek-flash",
        timeout_seconds=1, max_attempts=1, transport=httpx.MockTransport(forbidden),
    ))
    session, request, user = planning
    response = await career_planning.create_career_plan(session, request, user)
    assert response.ai_status == "daily_report_limit" and response.recommendations
    assert response.plan_id is None and session.rows == []


async def test_local_input_budget_does_not_send_or_save(planning, monkeypatch):
    async def forbidden(_):
        raise AssertionError("No HTTP request is allowed past the input budget")

    monkeypatch.setattr(settings, "ai_per_report_input_token_limit", 1)
    monkeypatch.setattr(career_planning, "get_ai_provider", lambda: DeepSeekProvider(
        api_key="synthetic-key", base_url="https://api.deepseek.com", model="deepseek-flash",
        timeout_seconds=1, max_attempts=1, transport=httpx.MockTransport(forbidden),
    ))
    session, request, user = planning
    response = await career_planning.create_career_plan(session, request, user)
    assert response.ai_status == "model_request_budget" and response.recommendations
    assert response.plan_id is None and session.rows == []

def test_prompt_shape_tracks_current_jobs_and_never_imports_their_text():
    first = result().recommendations[0]
    first.job_title = "private-material-title"
    jobs = [first, *(first.model_copy(update={"job_id": uuid4()}) for _ in range(2))]
    prompt = career_planning._plan_prompt(jobs)
    assert "private-material-title" not in prompt
    template = json.loads(prompt.splitlines()[-1])
    assert [row["jobId"] for row in template["advice"]] == [str(j.job_id) for j in jobs]


def test_one_existing_citation_keeps_its_exact_id_and_job():
    job = result().recommendations[0]
    job.evidence = [RecommendationEvidence(
        citation_id="R1-E1", skill="SQL", file_path="query.sql", line_start=1,
        line_end=1, strength="medium", explanation="查询语句", snippet="select 1",
    )]
    body = answer()
    body["advice"][0]["citationIds"] = "R1-E1"
    plan = career_planning.parse_career_model_output(body)
    career_planning.validate_plan(plan, [job])
    assert plan.advice[0].citation_ids == ["R1-E1"]
    assert body["advice"][0]["citationIds"] == "R1-E1"


def test_conflicting_job_ids_and_mixed_shapes_do_not_get_repaired():
    body = answer()
    body["focus_job_id"] = str(uuid4())
    with pytest.raises(career_planning.CareerPlanContractError):
        career_planning.parse_career_model_output(body)
    body = answer()
    body["advice"][0]["steps"] = "a\nb"
    with pytest.raises(ValidationError):
        career_planning.parse_career_model_output(body)


def test_one_misshaped_step_preserves_all_three_jobs_and_rejects_cross_job_evidence():
    first = result().recommendations[0]
    jobs = [first, *(first.model_copy(deep=True, update={"job_id": uuid4()}) for _ in range(2))]
    body = {**answer(), "advice": []}
    for index, job in enumerate(jobs, 1):
        citation = f"J{index}-E1"
        job.evidence = [RecommendationEvidence(
            citation_id=citation, skill="SQL", file_path="query.sql", line_start=1,
            line_end=1, strength="medium", explanation="查询语句", snippet="select 1",
        )]
        body["advice"].append({
            **answer()["advice"][0], "jobId": str(job.job_id), "citationIds": [citation],
        })
    body["advice"][1]["steps"] = "写一条重复报名的查询"
    plan = career_planning.parse_career_model_output(body)
    career_planning.validate_plan(plan, jobs)
    assert [row.job_id for row in plan.advice] == [job.job_id for job in jobs]
    assert plan.advice[1].task_plan.steps == ["写一条重复报名的查询"]
    assert body["advice"][1]["steps"] == "写一条重复报名的查询"
    body["advice"][1]["citationIds"] = "J3-E1"
    with pytest.raises(career_planning.CareerPlanContractError, match="unknown_or_cross_job"):
        career_planning.validate_plan(career_planning.parse_career_model_output(body), jobs)


@pytest.mark.parametrize("variant", ["copied", "citation", "one_field", "nested"])
def test_plan_template_must_be_filled_out_for_each_job(variant):
    first = result().recommendations[0]
    jobs = [first, *(first.model_copy(update={"job_id": uuid4()}) for _ in range(2))]
    body = json.loads(career_planning._plan_prompt(jobs).splitlines()[-1])
    if variant == "citation":
        for index, row in enumerate(body["advice"], 1):
            row["citationIds"] = [f"J{index}-E1"]
    if variant in ("one_field", "nested"):
        steps = body["advice"][1]["steps"]
        body["comparison"] = answer()["comparison"]
        for row in body["advice"]:
            row.update({**answer()["advice"][0], "jobId": row["jobId"]})
        row = body["advice"][1]
        row["steps"] = steps
        if variant == "nested":
            row["taskPlan"] = {k: row.pop(k) for k in ("steps", "deliverable", "acceptanceChecks")}
    with pytest.raises(career_planning.CareerPlanContractError, match="unfilled_plan_template"):
        career_planning.parse_career_model_output(body)


def test_known_legacy_focus_alias_is_lossless_and_does_not_override_a_second_key():
    body = answer()
    body["focus_job_id"] = body.pop("focusJobId")
    assert career_planning.parse_career_model_output(body).focus_job_id == JOB
    assert "focusJobId" not in body
    body["focusJobId"] = str(JOB)
    with pytest.raises(career_planning.CareerPlanContractError, match="invalid_wire_plan_fields"):
        career_planning.parse_career_model_output(body)


@pytest.mark.parametrize("separator", ["\u2028", "\u2029", "\n", "\r"])
def test_multiline_steps_cannot_be_silently_treated_as_one(separator):
    body = answer()
    body["advice"][0]["steps"] = "核对材料" + separator + "检查记录"
    with pytest.raises(ValidationError):
        career_planning.parse_career_model_output(body)

@pytest.mark.parametrize("key", ["title", "jobTitle"])
def test_copied_job_label_requires_id_and_exact_title(key):
    jobs = result().recommendations
    body = answer()
    item = body["advice"][0]
    item[key] = jobs[0].job_title
    plan = career_planning.parse_career_model_output(body, jobs)
    career_planning.validate_plan(plan, jobs)
    assert key in item
    for field in ["jobId", key, "untrusted"]:
        changed = {**item, field: str(uuid4())}
        with pytest.raises(career_planning.CareerPlanContractError) as caught:
            career_planning.parse_career_model_output({**body, "advice": [changed]}, jobs)
        assert caught.value.schema_issues == "advice[0]:unexpected_field"


def test_bad_advice_shape_reports_only_its_index():
    body = answer()
    body["advice"].append("untrusted")
    with pytest.raises(career_planning.CareerPlanContractError) as caught:
        career_planning.parse_career_model_output(body)
    assert caught.value.schema_issues == "advice[1]:object_expected"
