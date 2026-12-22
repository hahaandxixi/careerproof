"""Check the requested behavior, independently for each immutable project version."""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import replace
from pathlib import PurePosixPath
from uuid import UUID

from app.tools.code_analyzer import (
    DOCUMENT_RUBRICS,
    CodeEvidence,
    ProjectFileSnapshot,
    _analysis_text,
    _database_design_units,
    _operations_plan_match,
)
from app.tools.condition_evidence import anchor
from app.tools.frontend_conditions import assess_frontend
from app.tools.python_business import business_evidence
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


def _requested_term(title: str, pattern: str) -> bool:
    for match in re.finditer(pattern, title, re.I):
        prefix = re.split(r"[，。；,;]", title[max(0, match.start() - 12) : match.start()])[-1]
        if re.search(r"(?:无需|不需要|不要求|无须|不必|不用|没有|不含)", prefix):
            continue
        return True
    return False


_TABLE_IDENT = r"""[`"'\[\]]?[A-Za-z_][A-Za-z0-9_$]*[`"'\[\]]?"""
_TABLE_REF = rf"{_TABLE_IDENT}(?:\.{_TABLE_IDENT})?"
_TABLE_TARGET_PATTERNS = (
    re.compile(
        rf"(?<![A-Za-z0-9_$])({_TABLE_REF}(?:\s*[、,，/和与及]\s*{_TABLE_REF})*)\s*表"
    ),
    re.compile(rf"(?:数据)?表\s*[:：]?\s*({_TABLE_REF})", re.I),
    re.compile(rf"(?<![A-Za-z0-9_$])({_TABLE_REF})\s+table\b", re.I),
    re.compile(rf"\btable\s+({_TABLE_REF})", re.I),
)
_DB_TABLE_STOPWORDS = {
    "table", "primary", "key", "foreign", "unique", "check", "constraint", "index",
    "design", "create", "add", "alter", "schema", "database", "sql", "data", "for",
    "to", "on", "of", "and", "or", "the", "a", "an", "xxx", "xx", "tbd", "todo",
    "placeholder", "tablename", "table_name", "target_table",
}
_DB_PLACEHOLDER_TARGET = re.compile(
    r"(?:某(?:一|个)?表|占位(?:表名|表)?|表名(?:待定|占位)|待定表名|"
    r"xxx+\s*表|\bxxx+\s+table\b|<[^>]*(?:表|table)[^>]*>|"
    r"\btable\s*name\b|\btable_name\b)",
    re.I,
)


def _normalized_table_name(token: str) -> str:
    cleaned = re.sub(r'["`\'\[\]]', "", token.strip())
    return cleaned.split(".")[-1].lower()


def _target_table_names(title: str) -> set[str]:
    targets: set[str] = set()
    for pattern in _TABLE_TARGET_PATTERNS:
        for match in pattern.finditer(title):
            prefix = title[max(0, match.start(1) - 12) : match.start(1)]
            if re.search(
                r"(?:不包含|不含|不设计|不需要|无需|不用|不要|没有|不是|非|排除|除)"
                r"[^，。；,;：:]{0,6}$",
                prefix,
            ):
                continue
            for token in re.split(r"\s*[、,，/和与及]\s*", match.group(1)):
                name = _normalized_table_name(token)
                if name and name not in _DB_TABLE_STOPWORDS:
                    targets.add(name)
    return targets


def _database_design_checks(title: str, files: list[ProjectFileSnapshot]):
    relation_optional = re.search(
        r"(?:键|约束)[^，。；]{0,6}(?:或|或者|/)[^，。；]{0,6}关系"
        r"|关系[^，。；]{0,6}(?:或|或者|/)[^，。；]{0,6}(?:键|约束)",
        title,
    )
    wants = {
        "primary key": _requested_term(title, r"主键|primary\s+key"),
        "unique": _requested_term(title, r"唯一|unique|防重"),
        "not null": _requested_term(title, r"非空|not\s+null"),
        "check": _requested_term(title, r"检查约束|check\s*\("),
        "relation": not relation_optional
        and _requested_term(title, r"关系|关联|外键|foreign\s+key|references"),
    }
    units = [
        (file, unit)
        for file in files
        for unit in _database_design_units(file)
    ]
    if not units:
        return []

    def missing_labels(unit) -> list[str]:
        missing = []
        if wants["primary key"] and "primary key" not in unit.constraints:
            missing.append("主键")
        if wants["unique"] and not ({"unique", "primary key"} & set(unit.constraints)):
            missing.append("唯一约束")
        if wants["not null"] and "not null" not in unit.constraints:
            missing.append("非空约束")
        if wants["check"] and "check" not in unit.constraints:
            missing.append("CHECK 约束")
        if wants["relation"] and not unit.has_relation:
            missing.append("外键关联关系")
        return missing

    scored = []
    for file, unit in units:
        missing = missing_labels(unit)
        scored.append((len(missing), missing, file, unit))
    targets = _target_table_names(title)
    if targets:
        matching = [entry for entry in scored if entry[3].table in targets]
        if not matching:
            _, _, file, unit = min(scored, key=lambda entry: entry[0])
            return [
                anchor(
                    file,
                    "数据库设计",
                    "database_schema",
                    unit.line_start,
                    unit.line_end,
                    "medium",
                    f"未定位到标题要求的 {'、'.join(sorted(targets))} 表；仅找到数据表 "
                    f"{unit.table} 的表结构（{'、'.join(unit.constraints)}），不能作为目标表成果，"
                    "已降级为部分支持；实际建库与本人贡献仍需核实。",
                )
            ]
        scored = matching
    elif _DB_PLACEHOLDER_TARGET.search(title):
        _, _, file, unit = min(scored, key=lambda entry: entry[0])
        return [
            anchor(
                file,
                "数据库设计",
                "database_schema",
                unit.line_start,
                unit.line_end,
                "medium",
                "标题中的目标表名不明确或为占位内容，未据此确认完整支持；仅找到数据表 "
                f"{unit.table} 的表结构（{'、'.join(unit.constraints)}），已降级为部分支持；"
                "实际建库与本人贡献仍需核实。",
            )
        ]
    complete = [entry for entry in scored if entry[0] == 0]
    if complete:
        return [
            anchor(
                file,
                "数据库设计",
                "database_schema",
                unit.line_start,
                unit.line_end,
                "high",
                f"数据表 {unit.table} 的表结构包含{'、'.join(unit.constraints)}等键、"
                "约束或关系，符合本条要求；仅核验静态表结构，未验证实际建库与本人贡献。",
            )
            for _, _, file, unit in complete[:3]
        ]
    _, missing, file, unit = min(scored, key=lambda entry: entry[0])
    return [
        anchor(
            file,
            "数据库设计",
            "database_schema",
            unit.line_start,
            unit.line_end,
            "medium",
            f"找到数据表 {unit.table} 的表结构（{'、'.join(unit.constraints)}），"
            f"但缺少标题要求的{'、'.join(missing)}，仅部分支持；实际建库与本人贡献仍需核实。",
        )
    ]


def _operations_checks(title: str, files: list[ProjectFileSnapshot]):
    for file in files:
        match = _operations_plan_match(file)
        if not match:
            continue
        complete = not re.search(
            r"实际执行|执行效果|执行结果|已执行|增长数据|转化效果|实际复盘|复盘报告", title
        )
        strength = "high" if complete else "medium"
        reason = (
            "文档分别提供了目标人群、运营行动、渠道节奏与可核验指标等运营策划要素；"
            + (
                "实际执行效果和作者贡献仍需核实。"
                if complete
                else "这仍是方案内容，实际执行效果和作者贡献需另行核验。"
            )
        )
        labels = {
            "audience": "目标人群",
            "action": "运营行动",
            "channel": "渠道",
            "rhythm": "节奏",
            "metric": "效果指标",
        }
        grouped: dict[int, list[str]] = {}
        for key, number in match.items():
            grouped.setdefault(number, []).append(labels[key])
        return [
            anchor(
                file,
                "运营策划",
                "document_structure",
                number,
                number,
                strength,
                f"{'、'.join(grouped[number])}：{reason}",
            )
            for number in sorted(grouped)
        ]
    return []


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


_PYTHON_TEST_TASK = re.compile(
    r"单元测试|\bunit\s*tests?\b|"
    r"(?:异常(?:场景)?|边界值?|自动化)测试"
    r"(?!结果|记录|报告|日志|环境|平台|[和及与、][^，。；;]{0,8}记录)|"
    r"(?:编写|添加|补充|增加|新增|写|实现|设计)[^，。；;\n]{0,20}?"
    r"测试(?:用例|脚本|代码|(?=$|[\s，。；;、]))",
    re.I,
)


def _assess(skill, title, files, detected):
    if skill == "数据库设计":
        return _database_design_checks(title, files)
    if skill == "运营策划":
        return _operations_checks(title, files)
    if skill == "Python":
        if _PYTHON_TEST_TASK.search(title):
            # A function implementing the feature is not a test of it.
            return [replace(item, skill=skill) for item in (assess_tests(title, files, []) or [])]
        validation = assess_validation(title, files)
        if validation is not None:
            return validation or business_evidence(skill, title, files)
    if skill in {"Python", "FastAPI"}:
        checked = assess_python(skill, title, files, detected)
        if checked == [] and skill == "FastAPI":
            return business_evidence(skill, title, files)
        return checked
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
    supported = {
        "Python", "FastAPI", "SQL", "pytest", "React", "Vue", "Git", "活动策划",
        "数据库设计", "运营策划",
    }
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
