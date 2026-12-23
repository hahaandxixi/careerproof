"""Bounded lexical retrieval that supplements skill-specific static detectors.

This module deliberately does not call the hash-vector index a semantic model.
It ranks source-exact candidate lines with a small BM25-style scorer, then lets
the existing context expander and AI citation validator enforce the hard bounds.
"""

from __future__ import annotations

import ast
import hashlib
import math
import re
from collections import Counter, OrderedDict
from dataclasses import dataclass, replace
from pathlib import PurePosixPath

from app.tools.code_analyzer import (
    CodeEvidence,
    ProjectFileSnapshot,
    _parsed_python,
    _python_function_nodes,
)
from app.tools.evidence_selection import (
    pytest_output_line,
    query_check_lines,
    requested_routes,
    selected_tables,
)
from app.tools.pytest_requests import request_helpers
from app.tools.python_conditions import _functions, _route
from app.tools.requirement_conditions import _version
from app.tools.sql_conditions import _python_sql, _sql_files, _table_name
from app.tools.test_evidence_conditions import _DOMAINS, _checks, _required, _same_route

VERSION = "hybrid-lexical-v1"
# Builder identity is part of the line-index cache key: a scoring or masking
# change must never be served from a previous build's cached terms.
BUILDER_VERSION = "lexical-line-index-v2"
MAX_CANDIDATES = 4
MAX_SCANNED_LINES = 20_000
LINE_CACHE_MAX_FILES = 64
LINE_CACHE_MAX_LINES = 150_000


@dataclass(frozen=True, slots=True)
class LineIndex:
    """Per-line term sets for one verified file snapshot (comments excluded)."""

    lines: tuple[str, ...]
    terms: tuple[frozenset[str] | None, ...]


_LINE_CACHE: OrderedDict[tuple[str, str, str], LineIndex] = OrderedDict()
_CACHED_LINES = 0
_CACHE_STATS = {"hits": 0, "misses": 0, "evictions": 0}


def line_cache_key(path: str, content: str) -> tuple[str, str, str]:
    """Stable cache identity: path, content hash and builder version."""
    return (
        path.replace("\\", "/"),
        hashlib.sha256(content.encode("utf-8")).hexdigest(),
        BUILDER_VERSION,
    )


def cache_stats() -> dict:
    """Read-only observability for the line-index cache."""
    return {
        "builderVersion": BUILDER_VERSION,
        "files": len(_LINE_CACHE),
        "lines": _CACHED_LINES,
        "hits": _CACHE_STATS["hits"],
        "misses": _CACHE_STATS["misses"],
        "evictions": _CACHE_STATS["evictions"],
    }


def clear_line_cache() -> None:
    """Drop cached indexes; tests use this to force a cold build."""
    global _CACHED_LINES
    _LINE_CACHE.clear()
    _CACHED_LINES = 0
    for key in _CACHE_STATS:
        _CACHE_STATS[key] = 0


def _line_index(file: ProjectFileSnapshot) -> LineIndex:
    """Build once per (path, content hash, builder) and reuse across requirements.

    Requirements in one report share the same uploaded files; recomputing the
    code-aware tokenizer for every line of every requirement was the dominant
    lexical-retrieval cost. The cache is bounded by file and line count so a
    long-lived worker cannot grow it without limit.
    """
    global _CACHED_LINES
    key = line_cache_key(file.path, file.content)
    cached = _LINE_CACHE.get(key)
    if cached is not None:
        _LINE_CACHE.move_to_end(key)
        _CACHE_STATS["hits"] += 1
        return cached
    lines = tuple(file.content.splitlines())
    # A directory, filename or extension cannot justify citing an arbitrary line.
    terms = tuple(
        None if _comment_only(line) else frozenset(lexical_terms(line))
        for line in lines
    )
    index = LineIndex(lines, terms)
    _CACHE_STATS["misses"] += 1
    _LINE_CACHE[key] = index
    _CACHED_LINES += len(lines)
    while len(_LINE_CACHE) > 1 and (
        len(_LINE_CACHE) > LINE_CACHE_MAX_FILES or _CACHED_LINES > LINE_CACHE_MAX_LINES
    ):
        _, evicted = _LINE_CACHE.popitem(last=False)
        _CACHED_LINES -= len(evicted.lines)
        _CACHE_STATS["evictions"] += 1
    return index


_WORD_PATTERN = re.compile(r"[A-Za-z][A-Za-z0-9_.+#-]*|[\u4e00-\u9fff]{2,}")
_CAMEL_BOUNDARY = re.compile(r"(?<=[a-z0-9])(?=[A-Z])")
_INSTALL_COMMAND = re.compile(
    r"^\s*(?:\$\s*)?(?:python[\d.]*(?:\s+-\w+)*\s+-m\s+)?pip[\d.]*\s+install\b", re.I
)
_EXCLUDED_SCOPE = re.compile(
    r"[，,。；;！？]\s*(?:但|且|并|而)?(?:没有|未涉及|不包含|不涉及)"
    r"([^，,。；;！？]+)[。；;！？]?$"
)
_SAFE_SUFFIXES = {
    ".c",
    ".cpp",
    ".cs",
    ".css",
    ".go",
    ".html",
    ".java",
    ".js",
    ".json",
    ".jsx",
    ".kt",
    ".log",
    ".md",
    ".php",
    ".properties",
    ".py",
    ".rb",
    ".rs",
    ".sh",
    ".sql",
    ".toml",
    ".ts",
    ".tsx",
    ".txt",
    ".vue",
    ".xml",
    ".yaml",
    ".yml",
}
_IGNORED_NAMES = {
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
}
_STOP_TERMS = {
    "了解",
    "具有",
    "具备",
    "掌握",
    "熟悉",
    "能够",
    "相关",
    "使用",
    "实践",
    "经验",
    "开发",
    "实现",
    "and",
    "for",
    "the",
    "use",
    "with",
}


# Negative business conditions (e.g. retry on failure) can describe working
# behavior. Look for statements about delivery or verification instead.
_CAVEATS = (
    (
        "失败或未通过的记录",
        re.compile(
            r"(?:测试|验证|验收|实测|运行|部署|试做|构建|用例)"
            r"(?:结果|仍|均|全部|已|持续|[:： ]|为)*"
            r"(?:失败|未通过|不通过|报错)|\b(?:tests? failed|[1-9]\d* failed|FAILED\b.*::)",
            re.I,
        ),
    ),
    (
        "未实现或已撤销的说明",
        re.compile(
            r"(?:尚未|暂未|并未|还未|没有|从未|未|不)(?:正式|真正|实际|完成)?"
            r"(?:实现|开发|交付|上线|完成|支持|接入|启用|提供|落地|部署|生效)"
            r"|(?:尚无|暂无|还没有)(?:实现|此项|该功能)|已(?:废弃|弃用|下线|移除|撤销)"
            r"|\b(?:not (?:yet )?(?:implemented|supported|released|available|shipped)"
            r"|unimplemented|abandoned|deprecated)\b",
            re.I,
        ),
    ),
    (
        "计划或示意内容",
        re.compile(
            r"计划(?:中|做|于|在|增加|开发|实现|支持|上线|引入|[:： ])"
            r"|(?:待|拟)(?:开发|上线|实现|接入)"
            r"|(?:仍在|等待|待|暂未)排期|需求(?:池|标题)|(?:只是|仅|只有)(?:页面)?(?:原型|草图|示例|占位)"
            r"|竞品|路线图|\b(?:TODO|planned|roadmap|placeholder|backlog|prototype)\b",
            re.I,
        ),
    ),
)
_WARNING_PREFIX = "反证线索"
_RESPONSE_NOTE = "有相同请求方法与路径的状态断言，未核实执行结果。"
_SQL_NOTE = "同表的相关 SQL 片段，执行效果待核实。"
_QUERY_NOTE = "有同一数据表的查询断言，未核实执行结果。"
_FIXTURE_NOTE = "测试引用了这段准备或清理代码，未核实执行结果。"


def retrieval_caveat(text: str) -> str:
    for label, pattern in _CAVEATS:
        if pattern.search(text):
            return f"{_WARNING_PREFIX}，原文含{label}，不能据此认定功能已完成。"
    return ""


def order_context(entries: list[CodeEvidence]) -> list[CodeEvidence]:
    """Keep a warning within the three-slot context when other clues are available."""
    assertions, ordinary, warnings = [], [], []
    for entry in entries:
        if entry.explanation.startswith(_WARNING_PREFIX):
            warnings.append(entry)
        elif note := retrieval_caveat(entry.snippet):
            warnings.append(replace(entry, explanation=note))
        elif entry.explanation in {_RESPONSE_NOTE, _QUERY_NOTE, _FIXTURE_NOTE, _SQL_NOTE}:
            assertions.append(entry)
        else:
            ordinary.append(entry)
    # A different technology's limitation in a general README should not
    # displace a same-table implementation. Keep ambiguous warnings in view.
    if len(assertions) >= 3 and all(e.explanation == _SQL_NOTE for e in assertions):
        for entry in warnings[:]:
            statements = [line.strip() for line in entry.snippet.splitlines()
                          if retrieval_caveat(line)]
            if statements and all(
                (subject := re.fullmatch(
                    r"(?:[-*#]\s*)?([A-Za-z][\w.+-]*)\s*(?:尚未|未|没有)(?:实现|接入)[。.!]?", line,
                )) and entry.skill.casefold() not in subject[1].casefold() for line in statements
            ):
                warnings.remove(entry)
                ordinary.append(entry)
    # The handler-specific check outranks documentation about the same stack.
    ordinary = assertions + ordinary
    return ordinary[:2] + warnings[:1] + ordinary[2:] + warnings[1:]


def lexical_terms(text: str) -> set[str]:
    terms: set[str] = set()
    for raw in _WORD_PATTERN.findall(text):
        if re.fullmatch(r"[\u4e00-\u9fff]+", raw):
            if len(raw) <= 4:
                terms.add(raw)
            terms.update(raw[index : index + 2] for index in range(len(raw) - 1))
            continue
        normalized = raw.lower()
        terms.add(normalized)
        for part in re.split(r"[\s_.+#-]+", _CAMEL_BOUNDARY.sub(" ", raw)):
            if len(part) >= 2:
                terms.add(part.lower())
    return {term for term in terms if term not in _STOP_TERMS and len(term) >= 2}


def _eligible(file: ProjectFileSnapshot) -> bool:
    path = PurePosixPath(file.path.replace("\\", "/"))
    name = path.name.lower()
    return (
        path.suffix.lower() in _SAFE_SUFFIXES
        and name not in _IGNORED_NAMES
        and not name.endswith((".min.js", ".map"))
    )


def _comment_only(line: str) -> bool:
    stripped = line.strip()
    return not stripped or stripped.startswith(("#", "//", "/*", "*", "<!--"))


def _weak_document_hit(
    line: str, skill: str, skill_terms: set[str], overlap: set[str],
) -> bool:
    """A bare fragment or a scope exclusion cannot supply the missing task terms."""
    if skill in line:
        return False
    if len(overlap) == 1 and re.fullmatch(r"[\u4e00-\u9fff]{2}。?", line):
        return True
    exclusion = _EXCLUDED_SCOPE.search(line)
    if not exclusion or retrieval_caveat(line) or re.search(
        r"时|(?<!规)则|失败|失效|返回|拒绝", exclusion[1]
    ):
        return False
    positive = overlap & lexical_terms(line[:exclusion.start()])
    return positive != overlap and (len(positive) < 2 or positive <= skill_terms)


def _response_assertions(
    title: str, primary: CodeEvidence | None, files: list[ProjectFileSnapshot],
    *, test_requirement: bool = False,
) -> set[tuple[str, int]]:
    """Find checks of the selected handler's response, never change its rating."""
    if not test_requirement and (
        not primary or primary.evidence_type not in {"python_code", "fastapi_route"}
    ):
        return set()
    # Avoid enriching an explicit exclusion with the very operation it excludes.
    if re.search(r"无需|不要求|不需要|无须|不必|不用|不含|不要", title):
        return set()
    requested = _required(title)
    if "冲突" in title and not any(fact.isdecimal() for fact in requested):
        requested.add("409")
    targets = requested_routes(title) if test_requirement else []
    if not requested and not targets and not re.search(r"测试|用例|断言", title):
        return set()
    domains = []
    if test_requirement:
        domains = [pattern for label, pattern in _DOMAINS.items() if label in title]
        if not targets and not domains and not re.search(r"接口|请求|HTTP|API|状态码", title, re.I):
            return set()

    # For a partial suite, an exact method and path of this version's handler
    # can support the scenarios that are present even when other checks are absent.
    routes = set()
    for source in files:
        if not source.path.endswith(".py"):
            continue
        if not test_requirement and source.path.replace("\\", "/") != primary.file_path:
            continue
        for fn, receivers, _ in _functions(source):
            for decorator, method, _, path in _route(fn, receivers):
                if not test_requirement and not (
                    decorator.lineno == primary.line_start
                    or fn.lineno <= primary.line_start <= fn.end_lineno
                ):
                    continue
                route = method, path.rstrip("/")
                if targets and route not in targets:
                    continue
                if domains and not targets and not any(
                    re.search(rf"(?:^|[/_-])(?:{p})(?:$|[/_-])", route[1], re.I) for p in domains
                ):
                    continue
                routes.add((_version(source.path), route))
    if not routes:
        return set()
    matches = set()
    for file in files:
        if not file.path.endswith(".py"):
            continue
        in_version = {r for v, r in routes if v == _version(file.path)}
        if not in_version:
            continue
        if "test_" not in file.content or not (tree := _parsed_python(file.content)):
            continue
        helpers = request_helpers(tree)
        for fn in _python_function_nodes(file.content):
            if not fn.name.startswith("test_") or any(
                getattr(getattr(d, "func", d), "attr", "") in {"skip", "skipif", "xfail"}
                for d in fn.decorator_list
            ):
                continue
            for route, facts, line in _checks(fn, helpers):
                if (not requested or requested & facts) and any(
                    _same_route(route, target) for target in in_version
                ):
                    matches.add((file.path, line))
                    break
    return matches


def _storage_lines(title: str, files: list[ProjectFileSnapshot]) -> dict[tuple[str, int], str]:
    """Group related statements by project and table, never turn them into score evidence."""
    if not (re.search(r"保存|写入|插入|存储|\binsert\b", title, re.I)
            and re.search(r"查询|查找|读取|\bselect\b", title, re.I)):
        return {}
    if re.search(r"无需|不要求|不需要|无须|不必|不用|不含|不要", title):
        return {}
    named = _table_name(title)
    domains = [pattern for label, pattern in _DOMAINS.items() if label in title]
    schema = re.search(r"唯一|约束|建表|防重|去重|索引|\bunique\b", title, re.I)
    groups = {}
    for file in files:
        if file.path.lower().endswith(".sql"):
            statements = _sql_files(file)
        elif (file.path.endswith(".py") and "execute" in file.content
              and (tree := _parsed_python(file.content))):
            statements = _python_sql(file, tree)
        else:
            continue
        for stmt in statements:
            match = re.match(
                r"(insert(?: or \w+)? into|select .+? from|create table(?: if not exists)?) (\w+)",
                stmt.sql,
            )
            if not match:
                continue
            kind, table = match[1].split()[0], match[2]
            if kind == "create" and not schema:
                continue
            if named and table != named:
                continue
            if not named and domains and not any(
                re.search(rf"(?:^|_)(?:{pattern})(?:$|_)", table, re.I) for pattern in domains
            ):
                continue
            group = groups.setdefault((_version(file.path), table), {})
            group.setdefault(kind, (file.path, stmt.line))
    matches = [g for g in groups.values() if "insert" in g and "select" in g]
    if not matches:
        return {}
    best = max(matches, key=len)
    return {best[k]: _SQL_NOTE for k in ("insert", "select", "create") if k in best}


def _related_test_lines(title, primary, files):
    """Find a check of the same table or a fixture used by the selected test."""
    if not primary or re.search(r"无需|不要求|不需要|无须|不必|不用|不含|不要", title):
        return {}
    query = primary.skill.lower() == "sql" and re.search(
        r"验证|测试|校验|断言|核对|检查|\b(?:verify|test|assert)\b", title, re.I,
    )
    fixture = primary.evidence_type == "pytest_test" and re.search(
        r"准备|清理|初始化|隔离|释放|fixture|setup|teardown", title, re.I,
    )
    if not query and not fixture:
        return {}
    source = next((f for f in files if f.path.replace("\\", "/") == primary.file_path), None)
    if not source or not source.path.endswith(".py"):
        return {}
    if not (tree := _parsed_python(source.content)):
        return {}
    if fixture:
        functions = _python_function_nodes(source.content)
        names = {
            a.arg for fn in functions if fn.lineno <= primary.line_start <= fn.end_lineno
            for a in fn.args.args
        }
        return {
            (source.path, fn.lineno): _FIXTURE_NOTE
            for fn in _python_function_nodes(source.content)
            if fn.name in names and any(
                getattr(getattr(d, "func", d), "attr", "") == "fixture" for d in fn.decorator_list
            )
        }
    tables = {
        table for call in ast.walk(tree)
        if isinstance(call, ast.Call) and call.lineno == primary.line_start
        for table in selected_tables(call)
    }
    if not tables:
        return {}
    return {
        (file.path, line): _QUERY_NOTE for file in files
        if file.path.endswith(".py") and _version(file.path) == _version(source.path)
        and "test_" in file.content
        for fn in _python_function_nodes(file.content) if fn.name.startswith("test_")
        and not any(getattr(getattr(d, "func", d), "attr", "") in {"skip", "skipif", "xfail"}
                    for d in fn.decorator_list)
        for line in query_check_lines(fn, tables)
    }


def retrieve_requirement_candidates(
    requirement_title: str,
    skill: str,
    files: list[ProjectFileSnapshot],
    *,
    limit: int = MAX_CANDIDATES,
    primary: CodeEvidence | None = None,
) -> list[CodeEvidence]:
    """Return low-strength, source-exact candidates without changing rule scores."""
    if limit < 1 or limit > MAX_CANDIDATES:
        raise ValueError(f"limit must be between 1 and {MAX_CANDIDATES}")
    skill_terms = lexical_terms(skill)
    query_terms = lexical_terms(f"{skill} {requirement_title}")
    is_pytest = skill.strip().lower() in {"pytest", "py.test"}
    compound_skill = re.fullmatch(r"[\u4e00-\u9fff]{3,}", skill.strip())
    asks_for_install = re.search(
        r"安装|依赖|环境|部署|\b(?:pip|install)\b", requirement_title, re.I
    )
    if not query_terms:
        return []

    # Share the physical line budget between lexical and assertion matching.
    # Only inspect syntax trees for files wholly inside the scanned prefix.
    indexed = []
    remaining = MAX_SCANNED_LINES
    for file in files:
        if not _eligible(file):
            continue
        index = _line_index(file)
        count = min(remaining, len(index.lines))
        indexed.append((file, index, count))
        remaining -= count
        if not remaining:
            break
    complete_files = [file for file, index, count in indexed if count == len(index.lines)]
    assertions = dict.fromkeys(_response_assertions(
        requirement_title, primary, complete_files, test_requirement=is_pytest,
    ), _RESPONSE_NOTE)
    assertions.update(_related_test_lines(requirement_title, primary, complete_files))
    storage = _storage_lines(requirement_title, complete_files) if skill.lower() == "sql" else {}
    assertions.update(storage)

    rows: list[tuple[ProjectFileSnapshot, int, str, frozenset[str]]] = []
    output_lines: dict[str, int | None] = {}
    for file, index, count in indexed:
        output_line = pytest_output_line(file.path, file.content) if is_pytest else None
        document = compound_skill and file.path.lower().endswith((".md", ".txt"))
        output_lines[file.path] = output_line
        for line_number, terms in enumerate(index.terms[:count], 1):
            if terms is None:
                continue
            overlap = query_terms & terms
            # A skill-name hit is sufficient; otherwise require two query terms
            # so generic words do not become evidence candidates.
            if (
                not (skill_terms & terms) and len(overlap) < 2
                and line_number != output_line and (file.path, line_number) not in assertions
            ):
                continue
            line = index.lines[line_number - 1]
            if not asks_for_install and overlap <= skill_terms and _INSTALL_COMMAND.match(line):
                continue
            if document and _weak_document_hit(line.strip(), skill.strip(), skill_terms, overlap):
                continue
            rows.append((file, line_number, line, terms))
    if not rows:
        return []

    document_frequency = Counter(
        term for term in query_terms for row in rows if term in row[3]
    )
    row_count = len(rows)

    def score(row: tuple[ProjectFileSnapshot, int, str, frozenset[str]]):
        file, line_number, line, terms = row
        overlap = query_terms & terms
        idf_score = sum(
            math.log(1 + (row_count + 1) / (document_frequency[term] + 1))
            for term in overlap
        )
        exact_skill = (
            2.5
            if skill.strip() and skill.strip().lower() in line.lower()
            else 0.0
        )
        code_signal = (
            0.4
            if re.search(r"[(){}=]|\b(?:class|def|function|select|insert)\b", line, re.I)
            else 0.0
        )
        output_summary = line_number == output_lines.get(file.path)
        return (
            output_summary, (file.path, line_number) in storage,
            not retrieval_caveat(line), (file.path, line_number) in assertions,
            idf_score + exact_skill + code_signal,
            -line_number, file.path,
        )

    ranked = sorted(rows, key=score, reverse=True)
    selected: list[CodeEvidence] = []
    seen_files: Counter[str] = Counter()
    for file, line_number, line, _ in ranked:
        normalized_path = file.path.replace("\\", "/")
        per_file = 3 if (file.path, line_number) in storage else 2
        if seen_files[normalized_path] >= per_file:
            continue
        seen_files[normalized_path] += 1
        selected.append(
            CodeEvidence(
                skill=skill,
                evidence_type="retrieved_context",
                file_path=normalized_path,
                line_start=line_number,
                line_end=line_number,
                snippet=line.strip()[:240],
                strength="low",
                explanation=retrieval_caveat(line) or (
                    assertions.get((file.path, line_number)) or
                    "关键词与岗位要求相关，仍需核实功能实现、运行结果和本人贡献。"
                ),
                content_hash=hashlib.sha256(file.content.encode("utf-8")).hexdigest(),
            )
        )
        if len(selected) >= limit:
            break
    return selected
