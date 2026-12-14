"""Check the requested behavior, independently for each immutable project version."""

from __future__ import annotations

import re
from collections import defaultdict
from pathlib import PurePosixPath
from uuid import UUID

from app.tools.code_analyzer import (
    DOCUMENT_RUBRICS,
    CodeEvidence,
    ProjectFileSnapshot,
    _analysis_text,
)
from app.tools.condition_evidence import anchor
from app.tools.frontend_conditions import assess_frontend
from app.tools.python_conditions import assess_python
from app.tools.sql_conditions import assess_sql
from app.tools.test_evidence_conditions import assess_tests
from app.tools.validation_conditions import assess_validation


def _own_statements(text):
    """Remove cited speech without moving the lines used for source anchors."""
    quoted = re.compile(
        r'“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|'
        r'"[^"\n]*"|\'[^\'\n]*\'|<!--[\s\S]*?(?:-->|$)|'
        r'(?<!\x60)\x60[^\x60\n]+\x60(?!\x60)'
    )
    text = quoted.sub(lambda m: " " + "\n" * m[0].count("\n"), text)
    lines = []
    cited = False
    fenced = False
    for line in text.splitlines():
        if re.match(r"^\s*(?:\x60{3}|~{3})", line):
            fenced = not fenced
            lines.append("")
            continue
        if fenced or re.match(r"^\s*>", line):
            lines.append("")
            continue
        if re.search(
            r"与我无关|非本人|转述|转载|转发|引自|摘自|引用(?!结束)|以下.{0,14}(?:原文|示例|模板)|"
            r"(?:同事|成员|组员|他人|别人|同学|队友).{0,8}(?:写道|原话|原文|表示|自述|说|[:：])",
            line,
        ):
            cited = True
        elif re.match(r"^\s*(?:#{1,6}\s*)?(?:我的部分|本人部分|本人自述|引用结束)", line):
            cited = False
        if cited:
            lines.append("")
            continue
        parts = re.split(r"(?<=[。；！？])", line)
        lines.append("".join(
            part for part in parts
            if not re.search(
                r"(?<![与和跟])(?:同事|组员|他人|别人|队友|其他成员)|"
                r"不负责|没有|并未|并非|未参与|未负责|未做|未曾|未进行|未实现|未开发|"
                r"将要|准备|待办|计划|TODO|尚未|未完成|未联调|待联调|未修改|未验证|未检查",
                part, re.I,
            )
        ))
    return "\n".join(lines)


def _document_checks(skill: str, title: str, files: list[ProjectFileSnapshot]):
    """Separate plan contents from claims about executing that plan."""
    docs = [f for f in files if PurePosixPath(f.path).suffix.lower() in {".md", ".txt", ".rst"}]
    if skill == "Git" and re.search(r"变更说明|修改说明|变更记录|changelog", title, re.I):
        if not re.search(r"联调|接口对接", title):
            return None
        best = []
        for file in docs:
            text = _own_statements(file.content)
            conditions = [
                r"(?:^|[\n。；，：:\s*-])(?:本次)?(?:由)?(?:本人|我(?!们))"
                r"(?:独立|主要|本次|已|负责|完成|参与|对|的|了|\s){0,6}"
                r"(?:负责|新增|修改|实现|调整|修复|开发)[^，。；\n]{3,}",
                r"(?:联调|对接)[^。；\n]{0,32}?(?:检查|核对|复测|验证|返回|响应|通过)[^。；\n]{3,}",
            ]
            if re.search(r"响应格式|返回格式|接口约定", title):
                conditions.append(r"(?:约定|响应|返回).{0,35}(?:json|xml|csv|字段|格式为).{0,36}")
            scope = re.search(conditions[0], text)
            if not scope:
                continue
            found = [scope] + [
                m for pattern in conditions[1:] if (m := re.search(pattern, text, re.I))
            ]
            requires_commit = re.search(r"提交|commit", title, re.I) and not re.search(
                r"或|任选|可用|允许", title
            )
            proof = re.search(r"(?:证明|核实|验证|确认).{0,10}(?:作者|贡献|归属|本人完成)", title)
            complete = len(found) == len(conditions) and not requires_commit and not proof
            reason = (
                "变更说明中有本人对修改范围和联调过程的自述，实际作者和贡献仍需核实。"
                if complete
                else "找到了修改范围的自述，尚未确认其余要求，实际作者和贡献仍需核实。"
            )
            lines = dict.fromkeys(text.count("\n", 0, m.end()) + 1 for m in found)
            best = [
                anchor(file, skill, "change_note", n, n, "high" if complete else "medium", reason)
                for n in lines
            ]
            if complete:
                return best
        return best

    if skill != "活动策划":
        return None
    criteria = DOCUMENT_RUBRICS[skill]
    requested = [p for p in criteria if re.search(p, title)]
    if len(requested) < 2:
        return None
    best = {}
    for file in docs:
        # Several substantive sentences can share a line. One keyword list cannot
        # satisfy multiple conditions; a rubric still needs its own description.
        hits = {}
        for number, line in enumerate(file.content.splitlines(), 1):
            for sentence in re.split(r"[。；;！？]", line):
                if re.search(r"待定|待填写|待补|模板|TODO|尚未|未提供", sentence, re.I):
                    continue
                for p in requested:
                    match = re.search(p, sentence)
                    if not match or len(sentence[match.end() :].strip(" ：:、")) < 5:
                        continue
                    detail = sentence[match.end() :]
                    if p == criteria[2] and not re.search(r"元|[¥￥]|免费|零成本", detail):
                        continue
                    if p == criteria[3] and not re.search(r"周|日|月|天|时|阶段|季", detail):
                        continue
                    if p not in hits:
                        hits[p] = (file, number)
                        break
        if len(hits) > len(best):
            best = hits
    complete = len(best) == len(requested) and not re.search(r"实际|执行效果|复盘|转化", title)
    reason = f"方案交代了 {len(best)}/{len(requested)} 项要求，执行情况和作者贡献仍需核实。"
    return [
        anchor(f, skill, "document_structure", n, n, "high" if complete else "medium", reason)
        for f, n in dict.fromkeys(best.values())
    ]


def _react_checks(title, files):
    checks = {
        "加载": (r"加载|获取列表", r"\b(?:fetch|axios\.\w+|useQuery|load\w*)\s*\("),
        "重试": (r"重试", r"(?:onClick|onRetry)\s*=\s*\{[^}]*\b(?:refetch|retry|reload|load)\w*"),
        "空状态": (
            r"空状态|空列表|无数据",
            r"(?:!\w+(?:\?\.)?\.length|\.length\s*={2,3}\s*0|isEmpty\b)",
        ),
    }
    requested = {k: v for k, (p, v) in checks.items() if re.search(p, title)}
    if not requested:
        return None
    best = {}
    for f in files:
        if not f.path.lower().endswith((".jsx", ".tsx")):
            continue
        source = _analysis_text(f)
        if not re.search(r"\b(?:return|function|React)\b|=>", source):
            continue
        hits = {
            k: (f, source.count("\n", 0, m.start()) + 1)
            for k, p in requested.items()
            if (m := re.search(p, source, re.I))
        }
        if len(hits) > len(best):
            best = hits
    # Structural hints alone cannot establish that a retry reaches that same list.
    reason = "发现" + "、".join(best) + "相关代码，仍需核实是否处理了目标列表。"
    return [
        anchor(f, "React", "react_component", n, n, "medium", reason)
        for f, n in dict.fromkeys(best.values())
    ]


def _assess(skill, title, files, detected):
    if skill == "Python":
        validation = assess_validation(title, files)
        if validation is not None:
            return validation
    if skill in {"Python", "FastAPI"}:
        return assess_python(skill, title, files, detected)
    if skill == "SQL":
        return assess_sql(title, files, detected)
    if skill == "pytest":
        return assess_tests(title, files, detected)
    if skill in {"Vue", "React"}:
        checked = assess_frontend(skill, title, files)
        if checked is not None:
            return checked
    if skill == "React":
        return _react_checks(title, files)
    if skill in {"Git", "活动策划"}:
        return _document_checks(skill, title, files)
    return None


def _version(path: str):
    # Upload paths start with the frozen UUID. Loose local files form one project.
    first, sep, _ = path.replace("\\", "/").partition("/")
    if sep:
        try:
            return UUID(first)
        except ValueError:
            pass
    return None


def assess_requirement(
    skill: str | None, title: str, files: list[ProjectFileSnapshot], detected: list[CodeEvidence]
) -> list[CodeEvidence] | None:
    """None preserves the generic skill detector. [] is an assessed missing requirement."""
    supported = {"Python", "FastAPI", "SQL", "pytest", "React", "Vue", "Git", "活动策划"}
    if not files or skill not in supported:
        return None
    groups = defaultdict(list)
    anchors = defaultdict(list)
    for f in files:
        groups[_version(f.path)].append(f)
    for e in detected:
        anchors[_version(e.file_path)].append(e)
    matched = []
    handled = False
    for version, sources in groups.items():
        checked = _assess(skill, title, sources, anchors[version])
        if checked is not None:
            handled = True
            if checked:
                matched.append(checked)
    if not handled:
        return None
    # A secondary cite can be complete (e.g. a parent table) even though the
    # combined requirement lacks persistence. Never rank that cite as a verdict.
    rank = {"high": 0, "medium": 1, "low": 2}
    matched.sort(key=lambda group: rank[group[0].strength])
    return [e for group in matched for e in group]
