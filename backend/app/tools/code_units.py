"""Conservative, pure-Python logic-unit boundaries for non-Python source.

``evidence_context`` may only show source that it can bound exactly. Python has
``ast``; TypeScript/JavaScript/JSX/TSX, Java and SQL need a small scanner that
understands comments, string literals and template literals well enough to pair
braces and find statement terminators. Nothing here executes, imports or
downloads anything, and no native parser (Tree-sitter, javac, node) is
required: when the scanner cannot prove a boundary it reports "unknown" and the
caller keeps its bounded contiguity window.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from pathlib import PurePosixPath

SCRIPT_SUFFIXES = frozenset({".cjs", ".js", ".jsx", ".mjs", ".ts", ".tsx"})
JAVA_SUFFIXES = frozenset({".java"})
SQL_SUFFIXES = frozenset({".sql"})
SUPPORTED_SUFFIXES = SCRIPT_SUFFIXES | JAVA_SUFFIXES | SQL_SUFFIXES

# Bounds keep one anchor lookup linear in the file even for generated sources.
MAX_LOOKBACK_LINES = 400
MAX_UNIT_LINES = 2000

_SQL_STARTERS = frozenset(
    {
        "alter",
        "begin",
        "create",
        "delete",
        "do",
        "drop",
        "grant",
        "insert",
        "merge",
        "select",
        "truncate",
        "update",
        "with",
    }
)
# Names that look like a method head but introduce a control-flow block.
_NON_DECLARATION_NAMES = frozenset(
    {
        "catch",
        "class",
        "constructor",
        "do",
        "else",
        "finally",
        "for",
        "function",
        "if",
        "import",
        "new",
        "return",
        "switch",
        "throw",
        "try",
        "typeof",
        "while",
        "with",
        "yield",
        "await",
    }
)

_JS_FUNCTION = re.compile(
    r"^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*"
    r"(?P<name>[A-Za-z_$][\w$]*)?\s*(?:<[^>(){]*>)?\s*\("
)
_JS_TYPE = re.compile(
    r"^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface)\s+"
    r"(?P<name>[A-Za-z_$][\w$]*)\b"
)
_JS_BINDING = re.compile(
    r"^(?:export\s+)?(?:const|let|var)\s+(?P<name>[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*"
    r"(?:(?:async\s+)?function\b|(?:async\s+)?\([^()]*\)\s*(?::[^=]+)?=>|"
    r"(?:async\s+)?[A-Za-z_$][\w$]*\s*=>)"
)
_JS_METHOD = re.compile(
    r"^(?:(?:public|private|protected|static|async|readonly|override|get|set)\s+)*\*?\s*"
    r"(?P<name>[A-Za-z_$][\w$]*)\s*(?:<[^>()]*>)?\s*\("
)
_JAVA_TYPE = re.compile(
    r"^(?:(?:public|private|protected|static|final|abstract|sealed)\s+)*"
    r"(?:class|interface|enum|record)\s+(?P<name>\w+)"
)
_JAVA_METHOD = re.compile(
    r"^(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|"
    r"strictfp)\s+)*(?:<[^>]+>\s*)?(?P<type>[A-Za-z_$][\w$.<>\[\],\s?]*?)\s+"
    r"(?P<name>[A-Za-z_$][\w$]*)\s*\("
)
_JAVA_CONSTRUCTOR = re.compile(
    r"^(?:(?:public|private|protected)\s+)(?P<name>[A-Z][\w$]*)\s*\("
)


@dataclass(frozen=True, slots=True)
class SourceUnit:
    """Inclusive 1-based line range of one complete syntax unit."""

    start: int
    end: int
    kind: str
    language: str


def unit_language(path: str) -> str | None:
    """Return the scanner family for a path, or None when Python/unknown."""
    suffix = PurePosixPath(path.replace("\\", "/")).suffix.lower()
    if suffix in SCRIPT_SUFFIXES:
        return "typescript" if suffix in {".ts", ".tsx"} else "javascript"
    if suffix in JAVA_SUFFIXES:
        return "java"
    if suffix in SQL_SUFFIXES:
        return "sql"
    return None


def _blank(chars: list[str], start: int, end: int) -> None:
    for index in range(start, end):
        if chars[index] != "\n":
            chars[index] = " "


def _mask(text: str, language: str) -> str:
    """Blank comments and literal bodies while preserving offsets and newlines.

    Blanking (rather than deleting) keeps every character on its original line,
    so a line number computed on the mask is the real source line. Template
    literal interpolations are blanked with the literal: their braces must not
    take part in unit pairing.
    """
    chars = list(text)
    length = len(text)
    index = 0
    while index < length:
        char = text[index]
        if language != "sql" and char == "/" and text.startswith("//", index):
            end = text.find("\n", index)
            end = length if end < 0 else end
            _blank(chars, index, end)
            index = end
            continue
        if char == "/" and text.startswith("/*", index):
            end = text.find("*/", index + 2)
            end = length if end < 0 else end + 2
            _blank(chars, index, end)
            index = end
            continue
        if language == "sql" and char == "-" and text.startswith("--", index):
            end = text.find("\n", index)
            end = length if end < 0 else end
            _blank(chars, index, end)
            index = end
            continue
        if language == "java" and text.startswith('"""', index):
            end = text.find('"""', index + 3)
            end = length if end < 0 else end + 3
            _blank(chars, index, end)
            index = end
            continue
        if char in {'"', "'"} or (char == "`" and language != "sql"):
            quote = char
            cursor = index + 1
            while cursor < length:
                if language == "sql" and text.startswith(quote * 2, cursor):
                    cursor += 2  # '' inside a SQL literal is an escaped quote
                    continue
                if text[cursor] == "\\" and language != "sql":
                    cursor += 2
                    continue
                if text[cursor] == quote:
                    cursor += 1
                    break
                if text[cursor] == "\n" and quote != "`":
                    break  # unterminated single-line literal: stop at the newline
                cursor += 1
            _blank(chars, index, min(cursor, length))
            index = min(cursor, length)
            continue
        index += 1
    return "".join(chars)


def _declaration(line: str, language: str) -> tuple[int, str] | None:
    """Return (first-column, kind) when the masked line opens a unit."""
    text = line.strip()
    if not text:
        return None
    column = len(line) - len(line.lstrip())
    if language == "sql":
        return None
    if language == "java":
        for pattern, kind in (
            (_JAVA_TYPE, "class"),
            (_JAVA_METHOD, "method"),
            (_JAVA_CONSTRUCTOR, "constructor"),
        ):
            match = pattern.match(text)
            if match and match.group("name") not in _NON_DECLARATION_NAMES:
                return column, kind
        return None
    for pattern, kind in (
        (_JS_FUNCTION, "function"),
        (_JS_TYPE, "class"),
        (_JS_BINDING, "function"),
        (_JS_METHOD, "method"),
    ):
        match = pattern.match(text)
        if not match:
            continue
        name = match.group("name") or ""
        if name in _NON_DECLARATION_NAMES:
            continue
        if kind == "method" and "." in text.split("(", 1)[0]:
            continue  # a call such as `client.send(` is not a declaration
        if kind in {"function", "method"} and name[:1].isupper():
            kind = "component"
        return column, kind
    return None


class SourceUnits:
    """Brace map and declaration index for one verified text snapshot."""

    def __init__(self, text: str, language: str) -> None:
        self.language = language
        masked = _mask(text, language)
        self.masked_lines = masked.splitlines()
        self.pairs: dict[tuple[int, int], tuple[int, int]] = {}
        if language == "sql":
            return
        stack: list[tuple[int, int]] = []
        for line_index, line in enumerate(self.masked_lines):
            for column, char in enumerate(line):
                if char == "{":
                    stack.append((line_index, column))
                elif char == "}":
                    if not stack:
                        # One extra closing brace makes every pairing suspect.
                        self.pairs = {}
                        return
                    self.pairs[stack.pop()] = (line_index, column)

    def _signature_end(self, line_index: int, column: int) -> tuple[str, int] | None:
        """First `{` or `;` outside parentheses: the body or the statement end."""
        parens = 0
        for index in range(line_index, min(len(self.masked_lines), line_index + MAX_UNIT_LINES)):
            line = self.masked_lines[index]
            start = column if index == line_index else 0
            for char_index in range(start, len(line)):
                char = line[char_index]
                if char in "([":
                    parens += 1
                elif char in ")]":
                    parens = max(0, parens - 1)
                elif parens == 0 and char == "{":
                    return "brace", index * 1_000_000 + char_index
                elif parens == 0 and char == ";":
                    return "statement", index
        return None

    def find_unit(self, start: int, end: int) -> SourceUnit | None:
        if not self.masked_lines:
            return None
        if self.language == "sql":
            return self._find_sql_unit(start, end)
        first = min(start, len(self.masked_lines)) - 1
        last = max(0, first - MAX_LOOKBACK_LINES)
        for line_index in range(first, last - 1, -1):
            declaration = _declaration(self.masked_lines[line_index], self.language)
            if declaration is None:
                continue
            column, kind = declaration
            signature = self._signature_end(line_index, column)
            if signature is None:
                continue
            boundary, position = signature
            if boundary == "brace":
                brace = (position // 1_000_000, position % 1_000_000)
                close = self.pairs.get(brace)
                if close is None:
                    continue
                unit_end = close[0] + 1
            else:
                unit_end = position + 1
            unit_start = line_index + 1
            if unit_start <= start and end <= unit_end <= len(self.masked_lines):
                return SourceUnit(unit_start, unit_end, kind, self.language)
        return None

    def _find_sql_unit(self, start: int, end: int) -> SourceUnit | None:
        """Statement spans terminated by a top-level `;` (comments already blanked)."""
        spans: list[tuple[int, int]] = []
        current: int | None = None
        parens = 0
        for index, line in enumerate(self.masked_lines):
            if current is None and line.strip():
                current = index
            for char in line:
                if char == "(":
                    parens += 1
                elif char == ")":
                    parens = max(0, parens - 1)
                elif char == ";" and parens == 0 and current is not None:
                    spans.append((current, index + 1))
                    current = None
        if current is not None and parens == 0:
            spans.append((current, len(self.masked_lines)))
        for first, last in spans:
            if first + 1 <= start and end <= last:
                text = " ".join(self.masked_lines[first:last]).strip().lower()
                keyword = re.match(r"[a-z]+", text)
                if keyword and keyword.group(0) in _SQL_STARTERS:
                    return SourceUnit(first + 1, last, "statement", "sql")
        return None


def build_units(path: str, text: str) -> SourceUnits | None:
    """Scanner for one snapshot, or None for unsupported paths."""
    language = unit_language(path)
    return None if language is None else SourceUnits(text, language)


def find_unit(
    path: str, text: str, start: int, end: int, *, units: SourceUnits | None = None
) -> SourceUnit | None:
    """Enclosing unit for the anchor range, or None when it cannot be proven."""
    if units is None:
        units = build_units(path, text)
    return None if units is None else units.find_unit(start, end)
