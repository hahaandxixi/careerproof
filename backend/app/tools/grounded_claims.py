"""Check concrete claims against the cited source, never executing uploaded code."""

from __future__ import annotations

import ast
import math
import operator
import re
import textwrap
import unicodedata

from app.tools.sql_conditions import _mask_sql

# Source snippets are not execution receipts or proof of authorship, even if
# comments, documentation or the candidate's own statement claim otherwise.
_OUTCOME = re.compile(
    r"(?:已经?|完成了?|成功|正式|现已|实际|顺利|首次)(?:正式|成功|在生产环境)?"
    r"(?:上线|部署|投产|发布到生产|投入(?:生产|使用|运行)|投放生产|交付上线)"
    r"|(?:部署|上线|投产|发布|入库|写入)(?:已)?(?:完成|成功|生效|运行)"
    r"|(?:已经?|成功)(?:写入|存入|插入|保存至).{0,8}(?:数据库|数据表|库中|表中)"
    r"|(?:服务|项目|系统|接口|应用|平台|网站)(?:现已|已经?|目前)?(?:上线|投产)(?!计划|流程|步骤)"
    r"|(?:线上|生产环境|生产中|生产服务器|生产系统).{0,8}(?:运行|可用|稳定|对外服务)"
    r"|(?:正常|稳定|成功|持续|平稳)(?:地)?(?:运行|对外服务)"
    r"|(?:服务|接口|程序|代码|系统|应用|网站).{0,8}运行(?:正常|稳定|成功|良好)"
    r"|(?:测试|用例|流水线|断言|单测|回归).{0,10}"
    r"(?:全绿|跑(?:完)?(?:绿|通)|全过|过关|均通过|都通过|全部通过|通过了|通过$|零失败|全部成功)"
    r"|\b(?:deployed|released to production|in production|went live|running stably"
    r"|(?:tests?|checks?) (?:all )?(?:passed|succeeded))\b",
    re.I,
)
_AUTHOR = re.compile(
    r"(?:本人|候选人|应聘者|求职者|作者|学生|他|她)(?:本人)?(?:已|亲自|独自|独立|一人|负责|主导|自行)*"
    r"(?:编写|撰写|完成|实现|开发|贡献了|设计|搭建|负责|主导)"
    r"|(?:独立|亲自|一手|独自|个人)(?:编写|完成|实现|开发|设计|搭建)"
    r"|(?:出自|归功于|作者是|作者为|由)(?:该)?(?:候选人|求职者|应聘者|本人)(?:之手)?"
    r"|(?:本人|个人)(?:贡献|分工|署名)(?:已经?|得到|可)(?:核实|核验完毕|确认|证实)"
    r"|\b(?:candidate (?:wrote|authored|developed|implemented)|written by the candidate)\b",
    re.I,
)
_NULLS = r"(?:空值|空项|空记录|空数据|空元素|缺失值?|空白值?|为空|None|null|NaN)"
_FILTER = re.compile(
    rf"(?:滤掉|过滤|排除|剔除|去除|去掉|移除|忽略|跳过|删除|清除|丢弃|筛掉|清理).{{0,9}}{_NULLS}"
    rf"|{_NULLS}.{{0,6}}(?:过滤|剔除|去除|跳过|丢弃|清理)"
    r"|(?:只保留|筛选出?|仅处理)非空|dropna\b"
    r"|(?:removes?|filters? out|drops?|skips?) (?:nulls?|missing values?|None)\b",
    re.I,
)
_DB = r"(?:数据库|数据表|库中|表中|关系库|MySQL|PostgreSQL|SQLite|SQL\s*表)"
_STORE = r"(?:(?:写|存|插|落)(?:入|进|到|至|回)|保存|存储|持久化)"
_WRITE = re.compile(
    rf"(?:{_STORE}|更新).{{0,12}}{_DB}"
    rf"|{_DB}.{{0,10}}(?:写入|保存|插入|持久化|更新|写操作)"
    r"|(?:入库|落库|写库|持久化存储)|(?:writes?|saves?|inserts?) .{0,20}(?:database|db)\b",
    re.I,
)
_DML = re.compile(r"^\s*(?:insert\s+into|update\s+\w+\s+set|delete\s+from|replace\s+into)\b", re.I)
_PENDING = re.compile(
    r"是否|能否|有无|不(?:等于|代表|意味着|足以|能|可|含|包含|涉及|存在|会|支持|做|执行|进行)"
    r"|并非|缺少|缺乏|无(?:法|证据|依据|记录)|未(?:见|发现|找到|看到|查到|检索到|提及|提到|记载"
    r"|提供|展示|包含|显示|说明|实现|做|执行|能|证明|证实|确认|写|存|加|减|乘|除|过滤|剔除|排除"
    r"|移除|删除|部署|上线|投产|通过)"
    r"|找(?:不到|未到)|没找到|尚未|没有|没看到|待核|待查|需(?:要)?核|建议|拟补|应(?:当|该)?补"
    r"|计划|若要|如需|假如|若(?!干)|(?:如果|若是|倘若|假设|一旦|只要|只有|每当|除非)"
    r"|\b(?:cannot|not|no evidence|unclear|whether|without|never|if|unless)\b",
    re.I,
)
_QUALIFIED = re.compile(
    r"(?:仍|还|尚)?(?:待|需要?|有待)(?:进一步|另行|人工)?(?:核|确|验|查|证)"
    r"|未(?:经)?(?:核实|核验|确认|证实|验证)|不(?:采纳|作为事实|予采纳|确定|明确|清楚)"
)

# Parse quantities only in an operation or input/output relation. Citation
# numbers, line numbers, HTTP codes and rating levels are not operands.
_NUMBER = (
    r"(?:-?\d+(?:\.\d+)?|负?[零〇一二两三四五六七八九十百千万]+(?:点[零一二三四五六七八九]+)?)"
)
_PAIR = re.compile(
    rf"(?P<x>{_NUMBER})\s*(?:°?[CF]|摄氏度?|华氏度?|度|\))?\s*(?:时|后|的输入)?[, ]*"
    rf"(?:转换|转化|换算|转|映射|对应|输出|返回|得到|得出|计算结果|结果|等于|变|->|→|=>|y\s*=)"
    rf"(?:后|的结果|值)?(?:为|成|是|到|等于|了|:|=)?\s*(?:摄氏|华氏)?\s*(?P<y>{_NUMBER})",
    re.I,
)
_FIXED = re.compile(
    rf"(?:固定|总是|恒定|直接|始终|无条件)?(?:返回|输出|return\s+)(?:值)?(?:为|是)?\s*"
    rf"(?P<y>{_NUMBER})(?![.\d]|[ \t]*(?:[*/+-]|个|条|项|列|行|组|份|段|次|种|对|张))",
    re.I,
)
_OPS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
}
_OPERAND = rf"\s*(?:常数|常量|偏移量)?\s*(?P<n>{_NUMBER})(?![个条项行次])"
_OP_CLAIMS = {
    ast.Add: re.compile(rf"加法|相加|(?:加上|加了|加回|加一个|(?<!增)加|补上|\+){_OPERAND}"),
    ast.Sub: re.compile(rf"减法|相减|(?:减去|减掉|减|(?<=[a-zA-Z0-9)])\s*-){_OPERAND}"),
    ast.Mult: re.compile(rf"乘法|相乘|(?:乘上|乘以|乘|\*){_OPERAND}"),
    ast.Div: re.compile(rf"除法|相除|(?:除以|除上|(?<=[a-zA-Z0-9)])\s*/){_OPERAND}"),
}


# Both the report and the citation check must stop a qualifier at the
# beginning of a new claim. Keep compound words such as 合并 and 一并 intact.
_CLAIM_BREAK = re.compile(
    r"[。！？；，,;:!：、?\n]|但是?|然而|而且?|并且|同时|不过|却|以及|且|\bbut\b"
    r"|(?<![合一归兼吞])并(?=(?:测试|代码|服务|程序|系统|用例|候选人|本人|项目|实际))"
)


def claim_clauses(text: str) -> list[str]:
    return _CLAIM_BREAK.split(text)


def attributed_statement(sentence: str) -> bool:
    """A scoped attribution reports a claim without endorsing it."""
    stripped = sentence.strip()
    return bool(
        re.fullmatch(r"材料中仅包含对.+的声明", stripped)
        or re.fullmatch(
            # 引用、材料、原文等限定来源的转述同样只报告声明，不作背书。
            r"(?:引用(?:材料|资料)?|参考(?:材料|资料)?|材料|原文|声明|简历|自述|汇报)"
            r"(?:内容)?中?(?:仅)?(?:提到|提及|称|写道|写明|声明|指出|记载).+",
            stripped,
        )
    ) and not re.search(r"证实|确认|验证|确实|事实|证明", sentence)


def _number(value: str) -> float:
    if value[0] in "-0123456789":
        return float(value)
    digits = str.maketrans("零〇一二两三四五六七八九", "001223456789")
    whole, _, decimal = value.removeprefix("负").translate(digits).partition("点")
    total = part = 0.0
    for char in whole:
        if char.isdigit():
            part = part * 10 + int(char)
        else:
            total += (part or 1) * {"十": 10, "百": 100, "千": 1000, "万": 10000}[char]
            part = 0
    return (-1 if value.startswith("负") else 1) * (total + part + float("0." + decimal))


def _value(node, name=None, x=None, depth=0):
    """A bounded numeric AST subset. Never resolve calls, attributes or globals."""
    if depth > 32:
        return None
    if isinstance(node, ast.Constant) and type(node.value) in (int, float):
        return node.value if abs(node.value) < 1e100 else None
    if isinstance(node, ast.Name) and node.id == name:
        return x
    if isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub | ast.UAdd):
        val = _value(node.operand, name, x, depth + 1)
        return -val if val is not None and isinstance(node.op, ast.USub) else val
    if isinstance(node, ast.BinOp) and type(node.op) in _OPS:
        a = _value(node.left, name, x, depth + 1)
        b = _value(node.right, name, x, depth + 1)
        if a is None or b is None or (isinstance(node.op, ast.Div) and b == 0):
            return None
        result = _OPS[type(node.op)](a, b)
        return result if abs(result) < 1e100 else None
    return None


def _returns(tree, x, expected):
    # Only a complete single-expression body establishes a numerical result.
    for fn in tree.body:
        if not isinstance(fn, ast.FunctionDef) or fn.decorator_list:
            continue
        args = fn.args.posonlyargs + fn.args.args
        body = fn.body[1:] if ast.get_docstring(fn) is not None else fn.body
        if len(body) != 1 or not isinstance(body[0], ast.Return):
            continue
        if x is not None and (len(args) != 1 or fn.args.kwonlyargs):
            continue
        result = _value(body[0].value, args[0].arg if args else None, x)
        if result is not None and math.isclose(result, expected, rel_tol=1e-12):
            return True
    return False


def _filters_null(node):
    if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute):
        return node.func.attr == "dropna"
    if isinstance(node, ast.comprehension):
        tests = node.ifs
    elif isinstance(node, ast.If):
        tests = [node.test]
    else:
        return False
    for test in tests:
        if not isinstance(test, ast.Compare) or len(test.ops) != 1:
            continue
        if not any(
            isinstance(v, ast.Constant) and v.value is None for v in [test.left, *test.comparators]
        ):
            continue
        if isinstance(test.ops[0], ast.IsNot | ast.NotEq):
            return True
        if isinstance(node, ast.If) and isinstance(test.ops[0], ast.Is | ast.Eq):
            return isinstance(node.body[0], ast.Continue | ast.Return)
    return False


def _writes(node):
    if not isinstance(node, ast.Call) or not isinstance(node.func, ast.Attribute):
        return False
    if node.func.attr in {"to_sql", "insert_one", "insert_many"}:
        return True
    return (
        node.func.attr in {"execute", "executemany", "executescript"}
        and node.args
        and isinstance(node.args[0], ast.Constant)
        and isinstance(node.args[0].value, str)
        and _DML.search(_mask_sql(node.args[0].value))
    )


def _trees(citations):
    for cite in citations:
        if cite.file_path.lower().endswith(".py"):
            try:
                yield ast.parse(textwrap.dedent(cite.snippet))
            except (SyntaxError, ValueError, RecursionError):
                continue  # Incomplete source cannot establish an operation.


def check_grounded_claims(text, citations, *, planned=False, suggestion=False):
    """Validate only recognizable concrete claims, using local, personal citations."""
    normalized = unicodedata.normalize("NFKC", text)
    # Keep '输入 5 时，输出 9' as one fact, without letting a previous negative
    # clause excuse the separate assertion in '没有运行记录，返回 32'。
    normalized = _PAIR.sub(lambda match: match[0].replace(",", " "), normalized)
    normalized = re.sub(
        r"(?:声称|自述|声明|提到|写道|提及)[^。;!,?\n]{1,60},(?:该|此)?(?:文本|声明|说法|结果)?"
        r"(?:不作为事实|未核实|待核验|不予采纳|未验证|未核验)",
        "",
        normalized,
    )
    for clause in claim_clauses(normalized):
        if not clause or _PENDING.search(clause) or _QUALIFIED.search(clause):
            continue
        if attributed_statement(clause):
            continue
        if (
            suggestion
            and re.match(
                r"\s*(?:请|先|再|应|需|下一步)?(?:提交|提供|上传|补充|补交|新增|补全|补写|添加|核对|验证)",
                clause,
            )
            and not re.search(r"已|成功|现有|当前|实际|确实|证明|证实", clause)
        ):
            continue
        if planned and not re.search(r"已|实际|现有|当前|代码中|原文|片段|包含|存在", clause):
            continue
        if _AUTHOR.search(clause) or (not planned and _OUTCOME.search(clause)):
            raise ValueError("AI analysis contains an unsupported ability or execution claim")
        ids = set(re.findall(r"R\d+-E\d+", clause))
        clause = re.sub(r"R\d+-E\d+", "", clause)
        filtering, writing = _FILTER.search(clause), _WRITE.search(clause)
        pairs = list(_PAIR.finditer(clause))
        fixed = [
            match
            for match in _FIXED.finditer(clause)
            if not any(pair.start() <= match.start() < pair.end() for pair in pairs)
            and not (
                re.fullmatch("[1-5][0-9]{2}", match["y"])
                and re.search("HTTP|状态码|响应|路由|接口|请求", clause, re.I)
            )
        ]
        operations = [
            (op, m["n"]) for op, regex in _OP_CLAIMS.items() for m in regex.finditer(clause)
        ]
        if not (filtering or writing or pairs or fixed or operations):
            continue
        reference = re.match(r"^\s*(?:第三方|参考)(?:示例|源码|材料|代码)", clause)
        provenance = "reference" if reference else "portfolio"
        cited = [
            e for e in citations if e.provenance == provenance and (not ids or e.citation_id in ids)
        ]
        trees = list(_trees(cited))
        nodes = [n for tree in trees for n in ast.walk(tree)]
        if filtering and not any(_filters_null(n) for n in nodes):
            raise ValueError("AI citation lacks the claimed null filter")
        if writing and not (
            any(_writes(n) for n in nodes)
            or any(
                e.file_path.lower().endswith(".sql") and _DML.search(_mask_sql(e.snippet))
                for e in cited
            )
        ):
            raise ValueError("AI citation lacks the claimed database write")
        for match in pairs + fixed:
            x = _number(match["x"]) if match in pairs else None
            if not any(_returns(tree, x, _number(match["y"])) for tree in trees):
                raise ValueError("AI citation does not establish the numeric result")
        if operations and re.search(r"返回(?:表达式|值|语句)|return\b", clause, re.I):
            nodes = [part for n in nodes if isinstance(n, ast.Return) for part in ast.walk(n)]
        for op, number in operations:
            operand = _number(number) if number is not None else None
            if not any(
                isinstance(n, ast.BinOp)
                and isinstance(n.op, op)
                and (
                    operand is None
                    or _value(n.right) == operand
                    or (op in (ast.Add, ast.Mult) and _value(n.left) == operand)
                )
                for n in nodes
            ):
                raise ValueError("AI citation lacks the claimed arithmetic operation or operand")
