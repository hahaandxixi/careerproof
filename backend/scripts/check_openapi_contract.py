"""Offline OpenAPI contract guard for CareerProof CI.

Exports the FastAPI OpenAPI document without starting a server or connecting to
PostgreSQL, verifies that critical full-stack paths and response schemas remain
present with expected HTTP methods, and optionally compares against a snapshot.

Usage:
    python scripts/check_openapi_contract.py
    python scripts/check_openapi_contract.py --write-snapshot .tmp-ci/openapi.json
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

from export_openapi import build_schema, render_schema

REQUIRED_OPERATIONS: dict[str, set[str]] = {
    "/api/v1/ready": {"get"},
    "/api/v1/health": {"get"},
    "/api/v1/auth/login": {"post"},
    "/api/v1/users/me": {"get"},
    "/api/v1/jobs": {"get", "post"},
    "/api/v1/matches": {"post"},
    "/api/v1/match-reports": {"get"},
    "/api/v1/match-reports/{report_id}": {"get"},
    "/api/v1/analysis-tasks/{task_id}": {"get"},
    "/api/v1/analysis-tasks/{task_id}/events": {"get"},
    "/api/v1/analysis-tasks/{task_id}/retry": {"post"},
    "/api/v1/career-plans": {"post"},
    "/api/v1/career-plans/async": {"post"},
    "/api/v1/career-plans/latest": {"get"},
    "/api/v1/career-plans/{plan_id}": {"get"},
}

REQUIRED_SCHEMAS: set[str] = {
    "AnalysisTaskView",
    "CareerPlanResult",
    "MatchReportHistorySummary",
    "MatchReportView",
    "TaskAccepted",
}


def validate_contract(schema: dict) -> list[str]:
    """Return a list of contract violation strings (empty when healthy)."""
    errors: list[str] = []
    if not str(schema.get("openapi", "")).startswith("3."):
        errors.append(f"Unexpected OpenAPI version: {schema.get('openapi')!r}")

    paths = schema.get("paths") or {}
    for route, methods in sorted(REQUIRED_OPERATIONS.items()):
        entry = paths.get(route)
        if not isinstance(entry, dict):
            errors.append(f"Missing required path: {route}")
            continue
        present = {k.lower() for k in entry}
        missing_methods = sorted(methods - present)
        if missing_methods:
            errors.append(f"Path {route} missing HTTP method(s): {', '.join(missing_methods)}")

    schemas = (schema.get("components") or {}).get("schemas") or {}
    for name in sorted(REQUIRED_SCHEMAS):
        if name not in schemas:
            errors.append(f"Missing required component schema: {name}")

    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--write-snapshot",
        help="Optional path to write the rendered deterministic OpenAPI JSON.",
    )
    parser.add_argument(
        "--compare-snapshot",
        help="Optional path to an expected OpenAPI JSON snapshot; fails on drift.",
    )
    args = parser.parse_args(argv)

    schema = build_schema()
    errors = validate_contract(schema)
    if errors:
        for err in errors:
            print(f"OPENAPI-CONTRACT FAIL: {err}", file=sys.stderr)
        return 2

    rendered = render_schema(schema)
    if args.write_snapshot:
        target = Path(args.write_snapshot)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(rendered, encoding="utf-8", newline="\n")

    if args.compare_snapshot:
        expected = Path(args.compare_snapshot).read_text(encoding="utf-8")
        if rendered != expected:
            print(
                f"OPENAPI-CONTRACT FAIL: schema drifted from {args.compare_snapshot}",
                file=sys.stderr,
            )
            return 3

    print(
        f"OPENAPI-CONTRACT PASS: paths={len(schema.get('paths') or {})} "
        f"schemas={len((schema.get('components') or {}).get('schemas') or {})}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
