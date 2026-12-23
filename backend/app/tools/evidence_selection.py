"""Bounded test-source selection. Uploaded output remains an untrusted candidate."""
from __future__ import annotations

import ast
import re
import textwrap
from pathlib import PurePosixPath

from app.tools.code_analyzer import _parsed_python
from app.tools.test_evidence_conditions import _checks, _required, _same_route

OUTPUT_SUMMARY = re.compile(
    r"(?m)^[ \t]*(?:=+[ \t]*)?\d+[ \t]+(?:passed|failed|errors?|skipped)\b[^\n]*$"
)
PYTEST_COMMAND = re.compile(
    r"^\s*(?:\$\s*)?(?:python(?:3(?:\.\d+)?)?(?:\s+-\w+)*\s+-m\s+)?pytest(?:\s|$)"
)


def pytest_output_line(path: str, content: str) -> int | None:
    suffix = PurePosixPath(path).suffix.lower()
    if suffix == ".md":
        # A number in prose is not a terminal transcript. Only pair adjacent lines.
        lines = content.splitlines()
        for index in range(1, len(lines)):
            if OUTPUT_SUMMARY.match(lines[index]) and PYTEST_COMMAND.match(lines[index - 1]):
                return index + 1
        return None
    if suffix not in {".txt", ".log"}:
        return None
    # Recognize an output format, never its truth or its relation to the code.
    if (
        "pytest" not in path.lower()
        and "test session starts" not in content
        and "[100%]" not in content
    ):
        return None
    match = OUTPUT_SUMMARY.search(content)
    return content.count("\n", 0, match.start()) + 1 if match else None


def output_candidate(entry) -> bool:
    return (
        entry.provenance == "portfolio" and entry.evidence_type == "retrieved_context"
        and pytest_output_line(entry.file_path, entry.snippet) is not None
    )


def requested_routes(title: str) -> list[tuple[str, str]]:
    return [
        (method.lower(), path.rstrip("/")) for method, path in re.findall(
            r"(?<![A-Za-z])(GET|POST|PATCH|PUT|DELETE)\s+(/[a-zA-Z0-9_./{}-]+)", title, re.I,
        )
    ]


def _substantive(expr, constants: set[str]) -> bool:
    """Ignore literal checks and self-comparisons. Never execute an uploaded expression."""
    if (isinstance(expr, ast.Compare) and len(expr.ops) == 1
            and ast.dump(expr.left) == ast.dump(expr.comparators[0])):
        return False
    if isinstance(expr, ast.BoolOp):
        if isinstance(expr.op, ast.Or) and any(
            isinstance(item, ast.Constant) and bool(item.value) for item in expr.values
        ):
            return False
        return any(_substantive(item, constants) for item in expr.values)
    if isinstance(expr, ast.Tuple | ast.List | ast.Set | ast.Dict | ast.Lambda):
        return False
    return any(isinstance(node, ast.Name) and node.id not in constants for node in ast.walk(expr))


def _valid_checks(body):
    constants = set()
    for stmt in body:
        if isinstance(stmt, ast.Return | ast.Raise):
            break
        if isinstance(stmt, ast.Assign | ast.AnnAssign):
            for target in stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]:
                if isinstance(target, ast.Name):
                    if isinstance(stmt.value, ast.Constant):
                        constants.add(target.id)
                    else:
                        constants.discard(target.id)
        elif isinstance(stmt, ast.Assert):
            if _substantive(stmt.test, constants):
                yield stmt
        elif isinstance(stmt, ast.With):
            if any(isinstance(i.context_expr, ast.Call)
                   and isinstance(i.context_expr.func, ast.Attribute)
                   and i.context_expr.func.attr == "raises" for i in stmt.items) and any(
                isinstance(n, ast.Call) for line in stmt.body for n in ast.walk(line)
            ):
                yield stmt
            yield from _valid_checks(stmt.body)
        elif isinstance(stmt, ast.Expr) and isinstance(stmt.value, ast.Call):
            call = stmt.value
            if isinstance(call.func, ast.Attribute) and call.func.attr == "raises" and len(
                call.args
            ) >= 2:
                yield stmt
        elif isinstance(stmt, ast.If) and isinstance(stmt.test, ast.Constant):
            yield from _valid_checks(stmt.body if stmt.test.value else stmt.orelse)
        elif isinstance(stmt, ast.For | ast.If | ast.Try):
            yield from _valid_checks(stmt.body)
            yield from _valid_checks(stmt.orelse)


def selected_tables(expr) -> set[str]:
    """Literal SELECT targets only. A quoted query in documentation is not a call."""
    tables = set()
    for node in ast.walk(expr):
        if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                and node.func.attr == "execute" and node.args
                and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str)):
            query = node.args[0].value
            if match := re.match(r"\s*select\b[^;]*?\bfrom\s+([\w.]+)", query, re.I):
                tables.add(match[1].lower())
    return tables


def query_check_lines(fn, tables: set[str]):
    """Pair a table read with a real check in this test, excluding reassigned results."""
    checks = {id(node) for node in _valid_checks(fn.body) if isinstance(node, ast.Assert)}
    results: set[str] = set()
    for stmt in fn.body:
        if isinstance(stmt, ast.Return | ast.Raise):
            break
        if isinstance(stmt, ast.Assign | ast.AnnAssign | ast.AugAssign):
            targets = stmt.targets if isinstance(stmt, ast.Assign) else [stmt.target]
            names = {t.id for t in targets if isinstance(t, ast.Name)}
            results.difference_update(names)
            if stmt.value and selected_tables(stmt.value) & tables:
                results.update(names)
        elif id(stmt) in checks and (
            selected_tables(stmt.test) & tables or any(
                isinstance(n, ast.Name) and n.id in results for n in ast.walk(stmt.test)
            )
        ):
            yield stmt.lineno


def assertion_relevance(entry, title: str) -> int | None:
    """Prioritize checks of the requested operation inside the existing prompt quota."""
    if entry.provenance != "portfolio":
        return 0
    path = PurePosixPath(entry.file_path.replace("\\", "/"))
    is_direct = entry.evidence_type == "pytest_test"
    if not is_direct and not (
        path.suffix == ".py"
        and (re.fullmatch(r"(?:test_.*|.*_test)\.py", path.name) or "def test_" in entry.snippet)
    ):
        return 0
    source = textwrap.dedent(entry.snippet)
    tree = _parsed_python(source)
    if tree is None:
        # An incomplete excerpt may be context, never promote it as a checked test.
        return 0 if getattr(entry, "truncated_lines", 0) else None
    functions = [fn for fn in tree.body if isinstance(fn, ast.FunctionDef | ast.AsyncFunctionDef)
                 and fn.name.startswith("test_")]
    if not functions and not is_direct and not any(
        isinstance(n, ast.Assert) for n in ast.walk(tree)
    ):
        # Keep a selected request helper, not test imports and dependencies.
        return 0 if any(isinstance(n, ast.FunctionDef) for n in tree.body) else None
    targets = requested_routes(title)
    required = _required(title)
    scores = []
    for fn in functions or [tree]:
        if any(getattr(getattr(d, "func", d), "attr", "") in {"skip", "skipif", "xfail"}
               for d in getattr(fn, "decorator_list", [])):
            continue
        checks = list(_valid_checks(fn.body))
        if not checks:
            continue
        routes = list(_checks(fn)) if functions else []
        if targets and routes and not any(
            _same_route(route, target) for route, _, _ in routes for target in targets
        ):
            continue
        aligned = [facts for route, facts, _ in routes
                   if not targets or any(_same_route(route, target) for target in targets)]
        hits = set().union(*aligned) & required
        if aligned and required and not hits:
            continue
        scores.append(1 + bool(aligned) + len(hits))
    return max(scores, default=None)


def relevant_sources(entries, title: str):
    """Apply the same exclusions before initial selection and directed retrieval."""
    return [e for e in entries if assertion_relevance(e, title) is not None]


def select_test_context(
    entries, limit: int, *, direct_limit: int | None = None, requirement_title: str | None = None,
):
    if limit <= 0:
        return []
    # Only inspect expanded excerpts, not the raw single-line detector anchors
    # kept on the original report. Ranking never changes a verdict or strength.
    if direct_limit is not None or requirement_title is not None:
        ranked = [(e, assertion_relevance(e, requirement_title or "")) for e in entries]
        entries = [e for e, rank in sorted(
            ranked, key=lambda pair: pair[1] or 0, reverse=True,
        ) if rank is not None]
    personal_tests = [entry for entry in entries
                      if entry.provenance == "portfolio" and entry.evidence_type == "pytest_test"]
    outputs = [entry for entry in entries if output_candidate(entry)]
    if direct_limit is not None:
        # Only a recognized output can supplement a full set of test assertions.
        # A spare slot is not permission to send an unrelated document.
        supplement = bool(outputs) and len(personal_tests) >= direct_limit > 0
        limit = min(limit, direct_limit + int(supplement))
        if limit == 0:
            return []
    if not personal_tests:
        return entries[:limit]
    # Keep real assertion code ahead of fixtures/dependencies. With room, reserve
    # one slot for an uploaded output, explicitly NOT proof of successful execution.
    chosen = personal_tests[:max(1, limit - bool(outputs and limit > 1))]
    if outputs and len(chosen) < limit:
        chosen.append(outputs[0])
    for entry in entries:
        if len(chosen) == limit:
            break
        if entry not in chosen:
            chosen.append(entry)
    return chosen
