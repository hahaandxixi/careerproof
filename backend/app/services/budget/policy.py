"""Pure shared-budget policy: capacity structs, arithmetic and stable hashing.

Every function here is side-effect free: no session, no I/O, no clock. It only
decides how much capacity is already committed and how much output a physical
request may be granted. `app.services.ai_budget.SharedBudgetService` owns the
row locks, the day ordering and the transaction boundaries, and re-exports the
symbols below so existing imports stay unchanged.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from uuid import UUID

from app.core.config import settings


def inventory_hash(payload) -> str:
    return hashlib.sha256(json.dumps(payload, sort_keys=True, default=str).encode()).hexdigest()


class BudgetAdmissionError(RuntimeError):
    """A failed admission may not cause a physical HTTP retry."""


@dataclass(frozen=True, slots=True)
class BudgetPolicy:
    daily_reports: int
    daily_input: int
    daily_output: int
    report_input: int
    report_output: int

    @classmethod
    def current(cls):
        return cls(
            settings.ai_daily_report_limit,
            settings.ai_daily_input_token_limit,
            settings.ai_daily_output_token_limit,
            settings.ai_per_report_input_token_limit,
            settings.ai_per_report_output_token_limit,
        )


@dataclass(frozen=True, slots=True)
class Capacity:
    inputs: int
    outputs: int
    task_ids: frozenset[UUID]
    known_inputs: int = 0
    known_outputs: int = 0
    held_inputs: int = 0
    held_outputs: int = 0
    adjusted_inputs: int = 0
    adjusted_outputs: int = 0
    unknown_count: int = 0


def reservation_cost(row):
    if row.state == "released":
        return 0, 0
    if row.state == "settled":
        values = row.actual_input_tokens, row.actual_output_tokens
    elif row.state == "adjusted":
        values = row.adjusted_input_tokens, row.adjusted_output_tokens
    elif row.state == "held":
        values = row.input_bound, row.output_bound
    else:
        raise BudgetAdmissionError("invalid_persisted_reservation_state")
    if any(type(v) is not int or v < 0 for v in values):
        raise BudgetAdmissionError("invalid_persisted_capacity")
    return values


def approve_output(policy, daily, report, task_id, inputs, requested):
    if type(inputs) is not int or inputs < 0 or type(requested) is not int or requested < 1:
        raise BudgetAdmissionError("invalid_request_bounds")
    if task_id not in daily.task_ids and len(daily.task_ids) >= policy.daily_reports:
        raise BudgetAdmissionError("daily_report_limit")
    if daily.inputs + inputs > policy.daily_input:
        raise BudgetAdmissionError("daily_input_token_limit")
    if report.inputs + inputs > policy.report_input:
        raise BudgetAdmissionError("report_input_token_limit")
    grant = min(
        requested, policy.daily_output - daily.outputs, policy.report_output - report.outputs
    )
    if grant < 1:
        raise BudgetAdmissionError("output_token_limit")
    return grant
