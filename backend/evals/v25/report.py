"""Readable companion to result.json. All cases are controlled synthetic inputs."""

LABELS = {
    "supported": "支持",
    "partial": "部分",
    "claimed_only": "仅声明",
    "gap": "待补",
    "unsupported": "无法评估",
    "coverage": "只看覆盖",
    "accept": "接受",
    "reject": "拦截",
}


def rate(n, total):
    return f"{n}/{total}（{n / total:.1%}）" if total else "没有样本"


def render(data):
    blind = data["groups"]["blind"]
    correct = blind["true_green"]
    lines = [
        "# 职证 V2.5　证据判断离线复测",
        "",
        f"两遍输出一致。质量验收{'通过' if data['quality_passed'] else '未通过'}。",
        "本次仅测试工作树里的静态分析与受控回答校验。未运行样例代码，未连接网站、数据库或外部模型。",
        "预期由本批按岗位原文拟定，尚未由真人盲标。故意包含大量反例，不能外推为实际用户准确率。",
        "",
        f"原盲测中，系统标绿后符合预期的有 **{rate(correct, blind['actual_green'])}**，"
        f"应当标绿且被识别的有 **{rate(correct, blind['expected_green'])}**。",
        "",
        "| 分组 | 状态一致 / 计入 | 另列覆盖 | 错绿 / 实际绿 | 漏绿 / 应绿 | 原文不符 / 引用 |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for group, title in [("blind", "原盲测 29 组"), ("extra", "新增 4 组")]:
        s = data["groups"][group]
        lines.append(
            f"| {title} | {s['exact']} / {s['judged']} | {s['coverage_only']} | "
            f"{s['false_green']} / {s['actual_green']} | "
            f"{s['missed_green']} / {s['expected_green']} | "
            f"{s['bad_refs']} / {s['references']} |"
        )
    lines.extend(
        [
            "",
            "“错绿”包括只做到一部分却标为完整支持。“漏绿”指本可支持却没有标绿。原文核对按引用次数计，"
            "同一段被不同要求引用时分别计算。原文位置正确仍可能与要求无关。",
            "",
            "## 原文定位异常",
            "",
        ]
    )
    errors = [
        f"- {row['case']} · {row['key']} · {ref['file']} 第 {ref['start']}–{ref['end']} 行，"
        f"原文共 {ref['source_lines']} 行。需检查范围、文本、版本、哈希或材料归属。"
        for row in data["rows"]
        for ref in row["refs"]
        if not ref["exact"]
    ]
    lines.extend(errors or ["没有发现定位异常。"])
    lines.extend(
        [
            "",
            "## 成对检查",
            "",
            "左右两项都要与预期一致。两版同样误判也算失败。",
            "",
            "| 前后样例 | 条件 | 预期 | 实际 | 结果 |",
            "|---|---|---|---|---|",
        ]
    )
    for c in data["comparisons"]:
        before, after = (c[k].split("_")[0] for k in ("before", "after"))
        expected, actual = (" → ".join(LABELS[x] for x in c[k]) for k in ("expected", "actual"))
        lines.append(
            f"| {before} → {after} | {c['key']} | {expected} | {actual} | "
            f"{'一致' if actual == expected else '未通过'} |"
        )
    lines.extend(
        [
            "",
            "## 受控回答",
            "",
            "使用手写回答检查校验器。此处的错误接受次数不能解释为模型出错率。",
            "",
            "| 类型 | 引用 | 回答原句 | 预期 | 实际 |",
            "|---|---|---|---|---|",
        ]
    )
    for g in data["guards"]:
        lines.append(
            f"| {g['skill']} | {g['citation']} | {g['explanation']} | "
            f"{LABELS[g['expected']]} | {LABELS[g['actual']]} |"
        )
    lines.extend(
        [
            "",
            "## 状态不符的要求",
            "",
            "下表列出首个候选位置，全部原文和判定理由见同目录 result.json。",
            "",
            "| 样例 | 条件 | 预期 | 实际 | 首个候选 |",
            "|---|---|---|---|---|",
        ]
    )
    for row in data["rows"]:
        if row["expected"] == row["actual"] or row["expected"] == "coverage":
            continue
        source = "—"
        if row["refs"]:
            ref = row["refs"][0]
            source = f"{ref['file']} L{ref['start']}–{ref['end']}"
        lines.append(
            f"| {row['case']} | {row['key']} | {LABELS[row['expected']]} | "
            f"{LABELS[row['actual']]} | {source} |"
        )
    lines.extend(["", "## 覆盖检查", ""])
    for row in data["rows"]:
        if row["expected"] == "coverage":
            lines.append(f"- {row['case']} · {row['title']}　{LABELS[row['actual']]}")
    return "\n".join(lines) + "\n"
