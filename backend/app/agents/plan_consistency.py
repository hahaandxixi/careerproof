"""Structured self-consistency checks for task_plan test examples.

The helpers only accept structured mappings/lists/scalars.  They never parse
free text, call a model, or look up fixed answers: thresholds, operators and
inputs are all supplied by the caller.  When a verdict cannot be derived from
the structured information the result is ``unverifiable`` and contains only
verification steps.
"""

from __future__ import annotations

import math
from collections.abc import Mapping
from dataclasses import dataclass
from enum import Enum
from typing import Any


class ExampleKind(str, Enum):
    NORMAL = "normal"
    BOUNDARY = "boundary"
    EXCEPTION = "exception"


# Structured vocabulary shared with the prompt builder.  Keeping it here avoids
# duplicating operator semantics in free-text prompt strings.
EXAMPLE_KIND_LABELS: tuple[str, ...] = ("正常", "边界", "异常")
BOUNDARY_EQUALITY: dict[str, bool] = {
    "<": False,
    "<=": True,
    ">": False,
    ">=": True,
    "==": True,
    "!=": False,
}
SUPPORTED_OPERATORS: tuple[str, ...] = tuple(BOUNDARY_EQUALITY)


@dataclass(frozen=True)
class PlanConsistencyResult:
    status: str
    issues: tuple[str, ...] = ()
    verification_steps: tuple[str, ...] = ()
    exception_name: str | None = None


class _CannotDecide(Exception):
    def __init__(self, steps: tuple[str, ...]) -> None:
        super().__init__("; ".join(steps))
        self.steps = steps


def _is_number(value: Any) -> bool:
    return type(value) is int or (isinstance(value, float) and math.isfinite(value))


def _equal(actual: Any, expected: Any) -> bool:
    # Rounding operands before comparing changes strict thresholds and large IDs.
    if _is_number(actual) and _is_number(expected):
        return actual == expected
    return type(actual) is type(expected) and actual == expected


def _same_sum(actual: int | float, expected: Any) -> bool:
    if not _is_number(actual) or not _is_number(expected):
        return False
    if isinstance(actual, int) or isinstance(expected, int):
        return actual == expected
    # Tolerate only floating point roundoff in totals, never at filter boundaries.
    return abs(actual - expected) <= max(math.ulp(actual), math.ulp(expected))


def _compare(actual: Any, operator: str, threshold: Any) -> bool:
    if not (
        (_is_number(actual) and _is_number(threshold))
        or (isinstance(actual, str) and isinstance(threshold, str))
    ):
        raise _CannotDecide(("核对字段和阈值是否同为数字或同为字符串，再复算。",))
    if operator in {"==", "!="}:
        result = _equal(actual, threshold)
        return result if operator == "==" else not result
    left, right = actual, threshold
    if operator == "<":
        return left < right
    if operator == "<=":
        return left <= right
    if operator == ">":
        return left > right
    if operator == ">=":
        return left >= right
    raise _CannotDecide((f"原文若含 {operator} 比较，先将其改写为本工具支持的比较符号后复算。",))


def _normalize_condition(raw: Any, index: int) -> dict[str, Any]:
    if not isinstance(raw, Mapping):
        raise _CannotDecide((f"将第{index + 1}条条件整理为含field、operator、value的对象后复算。",))
    field = raw.get("field")
    operator = raw.get("operator")
    if not isinstance(field, str) or not field:
        raise _CannotDecide(("为每条条件写明结构化字段名field后复算。",))
    if not isinstance(operator, str) or operator not in BOUNDARY_EQUALITY:
        raise _CannotDecide(
            (f"条件{field}的运算符无法结构化判定，请按原文核对并改写为{SUPPORTED_OPERATORS}之一后复算。",)
        )
    if "value" in raw:
        value = raw["value"]
    elif "threshold" in raw:
        value = raw["threshold"]
    else:
        raise _CannotDecide((f"为条件{field}补充阈值value后复算。",))
    if not (isinstance(value, str) or _is_number(value)):
        raise _CannotDecide((f"条件{field}的阈值不是可比较的标量，请补充原文阈值后复算。",))
    return {"field": field, "operator": operator, "value": value}


def _normalize_rules(raw_rules: Any) -> list[dict[str, Any]]:
    if not isinstance(raw_rules, list) or not raw_rules:
        raise _CannotDecide(("按原文补充结构化规则列表rules（含when与effect）后复算。",))
    rules: list[dict[str, Any]] = []
    for rule_index, raw in enumerate(raw_rules):
        if not isinstance(raw, Mapping):
            raise _CannotDecide((f"将第{rule_index + 1}条规则整理为结构化对象后复算。",))
        effect = raw.get("effect")
        if not isinstance(effect, str) or effect not in {"error", "include", "exclude"}:
            raise _CannotDecide(
                (f"第{rule_index + 1}条规则的effect须为error/include/exclude之一。",)
            )
        raw_when = raw.get("when")
        if not isinstance(raw_when, list) or not raw_when:
            raise _CannotDecide((f"为第{rule_index + 1}条规则补充when条件列表后复算。",))
        rule: dict[str, Any] = {
            "effect": effect,
            "when": [
                _normalize_condition(condition, condition_index)
                for condition_index, condition in enumerate(raw_when)
            ],
        }
        error_type = raw.get("error_type")
        if error_type is not None:
            if not isinstance(error_type, str) or not error_type:
                raise _CannotDecide(("将error_type整理为异常类名字符串后复算。",))
            rule["error_type"] = error_type
        rules.append(rule)
    if {"include", "exclude"} <= {rule["effect"] for rule in rules}:
        raise _CannotDecide(("保留和排除条件同时出现，请先核对两者的优先顺序。",))
    return rules


def _record_id(record: Mapping[str, Any], index: int) -> str:
    identifier = record.get("id")
    return identifier if isinstance(identifier, str) and identifier else f"#{index}"


def _check_kind(kind: Any) -> ExampleKind:
    if isinstance(kind, ExampleKind):
        return kind
    if isinstance(kind, str):
        try:
            return ExampleKind(kind)
        except ValueError:
            pass
    raise _CannotDecide(("将样例类别标为normal、boundary或exception之一后复核分类。",))


def _matches(record: Mapping[str, Any], rule: Mapping[str, Any], record_id: str) -> bool:
    for condition in rule["when"]:
        field = condition["field"]
        if field not in record:
            raise _CannotDecide(
                (f"记录{record_id}缺少条件字段{field}，请补充该输入值或删去无法复算的样例。",)
            )
        if not _compare(record[field], condition["operator"], condition["value"]):
            return False
    return True


def _generic_steps() -> tuple[str, ...]:
    return (
        "逐项抄录原文的条件字段、运算符和阈值，先确认严格/非严格边界含义。",
        "对每个样例把具体输入代入同一组条件，先判断是否触发异常，再判断入选项与汇总值。",
        "分别标注正常、边界（输入恰等于阈值或端点）与异常样例，核对预期状态和数值与复算结果一致。",
    )


def check_plan_example(spec: Mapping[str, Any]) -> PlanConsistencyResult:
    """Check one structured test example against the structured rules.

    Required shape:
      kind: "normal" | "boundary" | "exception"
      records: list of objects, optional "id" plus input fields
      rules: list of {"effect": "error"|"include"|"exclude",
                      "when": [{"field", "operator", "value"}], "error_type"?}
      expected: {"status": "return"|"error", "value"?, "error_type"?}
      aggregate?: {"field": str}  # sum selected records' field; otherwise ids
    """
    if not isinstance(spec, Mapping):
        raise TypeError("check_plan_example only accepts structured mappings")

    try:
        kind = _check_kind(spec.get("kind"))
        records = spec.get("records")
        if not isinstance(records, list) or any(not isinstance(row, Mapping) for row in records):
            raise _CannotDecide(("将样例输入整理为对象列表records后复算。",))
        rules = _normalize_rules(spec.get("rules"))
        expected = spec.get("expected")
        if not isinstance(expected, Mapping):
            raise _CannotDecide(("按原文补充结构化预期expected（含status）后复算。",))
        expected_status = expected.get("status")
        if expected_status not in ("return", "error"):
            raise _CannotDecide(("将预期状态标为return或error后复算。",))
        aggregate = spec.get("aggregate")
        if aggregate is not None and (
            not isinstance(aggregate, Mapping) or not isinstance(aggregate.get("field"), str)
        ):
            raise _CannotDecide(("将汇总字段整理为aggregate.field后复算。",))

        # Evaluate error rules first; then first matching selection rule wins.
        error_rules = [rule for rule in rules if rule["effect"] == "error"]
        selection_rules = [rule for rule in rules if rule["effect"] in {"include", "exclude"}]
        # An exclude-only filter keeps unmatched records. Error conditions alone
        # describe no selection, so cannot justify a normal result.
        exclude_only = not any(rule["effect"] == "include" for rule in selection_rules)
        triggered_error: dict[str, Any] | None = None
        selected: list[Mapping[str, Any]] = []
        for index, record in enumerate(records):
            record_id = _record_id(record, index)
            for rule in error_rules:
                if _matches(record, rule, record_id):
                    triggered_error = {**rule, "record_id": record_id}
                    break
            if triggered_error is not None:
                break
            is_selected = exclude_only
            for rule in selection_rules:
                if _matches(record, rule, record_id):
                    is_selected = rule["effect"] == "include"
                    break
            if is_selected:
                selected.append(record)

        if triggered_error is not None:
            actual_status = "error"
            actual_error_type = triggered_error.get("error_type")
            actual_value: Any = None
            computed = (
                f"记录{triggered_error['record_id']}命中error规则，预期状态应为error"
                + (f"（{actual_error_type}）" if actual_error_type else "")
            )
        else:
            if not selection_rules:
                raise _CannotDecide(("请补充正常返回时应入选的条件。",))
            actual_status = "return"
            actual_error_type = None
            if aggregate is not None:
                field = aggregate["field"]
                total: int | float = 0
                for index, record in enumerate(selected):
                    record_id = _record_id(record, index)
                    if field not in record:
                        raise _CannotDecide(
                            (f"已入选记录{record_id}缺少汇总字段{field}，请补充输入值后复算。",)
                        )
                    value = record[field]
                    if not _is_number(value):
                        raise _CannotDecide(
                            (f"已入选记录{record_id}的汇总字段{field}不是数字，请按原文核对汇总口径。",)
                        )
                    total += value
                actual_value = total
            else:
                missing_id = any(
                    not isinstance(record.get("id"), str) or not record.get("id")
                    for record in records
                )
                if missing_id:
                    raise _CannotDecide(("给每条记录补充唯一的字符串id后复算入选顺序。",))
                if len({record["id"] for record in records}) != len(records):
                    raise _CannotDecide(("记录编号重复，无法据此核对入选顺序。",))
                actual_value = [record["id"] for record in selected]
            computed = f"按条件复算应返回{actual_value!r}"

        issues: list[str] = []
        if expected_status == "return" and actual_status == "error":
            issues.append(f"预期为正常返回，但{computed}，预期与条件自相矛盾。")
        elif expected_status == "error" and actual_status == "return":
            issues.append(f"预期为异常，但{computed}，预期与条件自相矛盾。")
        elif expected_status == "error" and actual_status == "error":
            expected_error_type = expected.get("error_type")
            if expected_error_type is not None:
                if not isinstance(expected_error_type, str) or not expected_error_type:
                    raise _CannotDecide(("将预期异常类型整理为异常类名字符串后复算。",))
                if actual_error_type is None:
                    raise _CannotDecide(
                        ("规则未写明error_type，请对照原文补充异常类型后再判定预期异常类型是否一致。",)
                    )
                if expected_error_type != actual_error_type:
                    issues.append(
                        f"预期异常类型{expected_error_type}与条件规定的{actual_error_type}不一致。"
                    )
        else:
            if "value" not in expected:
                raise _CannotDecide(("补充预期返回值expected.value后复算。",))
            expected_value = expected["value"]
            if aggregate is None and not isinstance(expected_value, list):
                raise _CannotDecide(("按原文将预期返回值整理为入选编号列表后复算。",))
            same = (
                _same_sum(actual_value, expected_value)
                if aggregate is not None
                else len(expected_value) == len(actual_value)
                and all(
                    _equal(actual, wanted)
                    for actual, wanted in zip(actual_value, expected_value, strict=True)
                )
            )
            if not same:
                if aggregate is not None and not _is_number(expected_value):
                    raise _CannotDecide(("预期汇总值为非数字，请按原文补充数值后复算。",))
                issues.append(
                    f"预期返回{expected_value!r}与{computed}不一致，预期与条件自相矛盾。"
                )

        if kind is ExampleKind.NORMAL and expected_status != "return":
            issues.append("正常样例的预期应为返回结果，不能预期异常。")
        if kind is ExampleKind.EXCEPTION and expected_status != "error":
            issues.append("异常样例的预期应为具体异常，不能预期正常返回。")
        if kind is ExampleKind.BOUNDARY:
            if expected_status != "return":
                issues.append("边界样例恰等于阈值或端点时不得判为越界或异常。")
            thresholds: list[tuple[str, Any]] = [
                (condition["field"], condition["value"])
                for rule in rules
                for condition in rule["when"]
            ]
            has_equal_input = any(
                field in record and _equal(record[field], threshold)
                for record in records
                for field, threshold in thresholds
            )
            if not has_equal_input:
                issues.append("边界样例没有任何输入恰等于规则的阈值或端点，需改选或改标类别。")

        if issues:
            return PlanConsistencyResult(
                status="inconsistent",
                issues=tuple(issues),
                verification_steps=(
                    "对照原文条件逐项修正输入或预期，使正常返回、边界入选/排除和异常触发与同一组条件一致。",
                ),
            )
        if "invalid" in spec:
            if actual_status != "return" or not isinstance(spec["invalid"], Mapping):
                raise _CannotDecide(("将非法输入单独列为一条记录。",))
            error = check_plan_example({
                "kind": "exception",
                "records": [spec["invalid"]],
                "rules": rules,
                "expected": {"status": "error"},
            })
            if error.status != "consistent":
                return error
            if not error.exception_name:
                raise _CannotDecide(("对照原文补充异常类型。",))
            actual_error_type = error.exception_name
        return PlanConsistencyResult(
            status="consistent",
            verification_steps=_generic_steps(),
            exception_name=actual_error_type,
        )
    except _CannotDecide as exc:
        return PlanConsistencyResult(status="unverifiable", verification_steps=exc.steps)


_KIND_LABELS = {"normal": "正常", "boundary": "边界", "exception": "异常"}


def _render_scalar(value: Any) -> str:
    return repr(value).replace("\r", " ").replace("\n", " ")


def _render_record(record: Mapping[str, Any], index: int) -> str:
    record_id = _record_id(record, index)
    if record.get("id") == "":
        record_id = "id=''"
    fields = [
        f"{key}={_render_scalar(value)}"
        for key, value in record.items()
        if key != "id"
    ]
    return f"{record_id}({'，'.join(fields)})" if fields else record_id


def _render_rule(rule: Mapping[str, Any]) -> str:
    conditions = "且".join(
        f"{condition['field']}{condition['operator']}{_render_scalar(condition['value'])}"
        for condition in rule["when"]
    )
    effect = {"include": "保留", "exclude": "排除", "error": "报错"}[rule["effect"]]
    if rule["effect"] == "error" and rule.get("error_type"):
        effect = f"抛出 {rule['error_type']}"
    return f"{conditions} 时{effect}"


def plan_example_steps(
    spec: Mapping[str, Any], result: PlanConsistencyResult
) -> tuple[str, ...]:
    """Render a consistent structured example as short pending-test steps.

    Callers must ensure the spec is structured and consistent; steps contain no
    observed results and never cite model-supplied conditions as source proof.
    """
    if result.status != "consistent":
        raise ValueError("Cannot show a contradictory test case")
    kind = _check_kind(spec.get("kind"))
    records = spec.get("records")
    if not isinstance(records, list) or any(not isinstance(row, Mapping) for row in records):
        raise _CannotDecide(("将输入整理为records后复算。",))
    rules = _normalize_rules(spec.get("rules"))
    expected = spec.get("expected")
    if not isinstance(expected, Mapping):
        raise _CannotDecide(("补充预期expected后复算。",))
    aggregate = spec.get("aggregate")
    if aggregate is not None and (
        not isinstance(aggregate, Mapping) or not isinstance(aggregate.get("field"), str)
    ):
        raise _CannotDecide(("整理汇总字段aggregate.field后复算。",))
    # Keep a record intact across the existing 200-character step boundary.
    chunks = [f"待测输入（{_KIND_LABELS[kind.value]}用例）："]
    for index, record in enumerate(records):
        row = _render_record(record, index)
        if index and len(chunks[-1]) + len(row) + 2 > 200:
            chunks.append("续上组输入：" + row)
        else:
            chunks[-1] += ("、" if index else "") + row
    if not records:
        chunks[0] += "[]"
    rules_text = "；".join(_render_rule(rule) for rule in rules)
    if expected.get("status") == "error":
        error_type = expected.get("error_type")
        expected_text = f"抛出 {error_type}" if error_type else "报错"
    elif aggregate is not None:
        expected_text = f"汇总{aggregate['field']}={_render_scalar(expected.get('value'))}"
    else:
        expected_text = f"返回{_render_scalar(expected.get('value'))}"
    steps = (
        *(line + "。" for line in chunks),
        f"判断条件：{rules_text}。预期{expected_text}，实测留空待核验。",
    )
    if "invalid" in spec and len(steps) < 3:
        row = _render_record(spec["invalid"], 0)
        steps += (f"另测非法输入：{row}。预期抛出 {result.exception_name}，单独记录。",)
    return steps


def _tuple_cases(facts):
    """Propose values on both sides of each parameter and exactly on it."""
    operators = facts["operators"]
    limits = (4,) if len(operators) == 1 else (2, 6)
    values = (0, 5, 4, 7, 1) if len(operators) == 1 else (1, 2, 4, 6, 7)
    rows = list(zip("ZPMDA", values, strict=True))

    def selected(record):
        return any(
            _compare(record[1], op, threshold)
            for op, threshold in zip(operators, limits, strict=True)
        )

    normal = ((rows, *limits), [r[0] for r in rows if selected(r)])
    equality = [r for r in rows if r[1] in limits]
    boundary = ((equality, *limits), [r[0] for r in equality if selected(r)])
    cases = [normal, boundary, (([], *limits), [])]
    errors = facts["errors"]
    if "range" in errors:
        cases.append((([], *reversed(limits)), errors["range"]))
    if "positive" in errors:
        cases.append((([], 0, *limits[1:]), errors["positive"]))
    if "container" in errors:
        cases.append((("x", *limits), errors["container"]))
    if "empty_key" in errors:
        cases.append((([("", 1)], *limits), errors["empty_key"]))
    if "negative" in errors:
        cases.append((([("X", -1)], *limits), errors["negative"]))
    elif "numeric_type" in errors and (
        "finite" not in errors or list(errors).index("numeric_type") < list(errors).index("finite")
    ):
        cases.append((([("X", "x")], *limits), errors["numeric_type"]))
    return cases


def _sum_cases(facts):
    flag, target, field = facts["flag"], facts["target"], facts["field"]

    def row(value, *, include=True):
        other = "other" if target != "other" else "alternate"
        return {flag: target if include else other, field: value}

    rows = [row(3), row(8, include=False), row(6)]
    cases = [
        ((rows,), sum(r[field] for r in rows if r[flag] == target)),
        (([row(0)],), 0),
    ]
    for name, value in (("negative", -1), ("numeric_type", "1")):
        if name not in facts["errors"]:
            continue
        guards = list(facts["errors"])
        if name == "numeric_type" and "negative" in guards and guards[0] == "negative":
            # An ordered comparison on a string could fail before the type guard.
            continue
        cases.append((([row(value)],), facts["errors"][name]))
    return cases


def source_plan_steps(facts: dict) -> list[str] | None:
    """Format static hypotheses, never observed output. Never split a literal or call."""
    cases = _tuple_cases(facts) if facts["kind"] == "filter" else _sum_cases(facts)
    steps: list[str] = []
    prefix = "待测假设："
    started_errors = False
    for index, (args, result) in enumerate(cases):
        # Values are generated here. Field names and flags contain no whitespace.
        inputs = ",".join(repr(arg).replace(", ", ",").replace(": ", ":") for arg in args)
        expected = result if isinstance(result, str) else repr(result)
        line = f"{facts['function']}({inputs}) → {expected}"
        if len(prefix + line) > 200:
            return None
        first_error = isinstance(result, str) and not started_errors
        started_errors |= first_error
        if index < 2 or first_error or len(steps[-1]) + 1 + len(line) > 200:
            steps.append(prefix + line)
        else:
            steps[-1] += "；" + line
    return steps if len(steps) <= 3 else None
