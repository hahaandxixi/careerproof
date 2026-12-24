"""Build nine named, paired synthetic upload packs and manual test scripts.

No credentials, network, models or execution of sample code. Assets are derived
from role-cases.json and owned sample sources; legacy download paths stay intact.
"""

import json
import re
from pathlib import Path
from tempfile import NamedTemporaryFile
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

DEMO = Path(__file__).resolve().parent
ROOT = DEMO.parent
PUBLIC_CASES = ROOT / "jianli/public/demo-assets/cases"
REDIS_FOLLOW_UP = "CP01-Python-Redis-synthetic-v2.zip"


def load_cases():
    cases = json.loads((DEMO / "role-cases.json").read_text("utf-8"))
    jobs = json.loads((DEMO / "jobs.json").read_text("utf-8"))
    if len(cases) != 9 or len({c["caseId"] for c in cases}) != 9:
        raise ValueError("Exactly nine distinct named role cases are required")
    if {c["jobTitle"] for c in cases} != {j["title"] for j in jobs}:
        raise ValueError("Role cases must correspond to the published demo job catalog")
    return cases, {job["title"]: job for job in jobs}


def display_job_title(title):
    title = re.sub(r"[（(](?:合成演示|合成验收|离线合成|合成)[）)]", "", title)
    return (
        title.replace("CareerProof 合成演示企业", "云栈科技")
        .replace("合成演示企业", "云栈科技")
        .replace("演示企业", "云栈科技")
        .replace("演示学生", "林知远")
        .strip()
    )


# Only the published copies are edited. Keep technical terms, source line numbers and example limits.
PRACTICE_COPY = {
    "合成测试材料，不对应真实个人或组织。代码片段未执行，指标为虚构数据，不证明本人贡献或生产能力。": "练习样例，不代表真实个人或组织。代码未运行，指标仅作举例，不能据此认定个人贡献或实际效果。",
    "有用例、断言和合成缺陷记录；未执行，不提供通过率。": "含用例、断言和缺陷记录样例，未实际运行，无通过率数据。",
    "有活动方案、内容样稿和虚构指标；没有执行记录或真实用户反馈。": "含活动方案、内容样稿和示例指标，未提供实际执行记录或用户反馈。",
    "合成静态测试项目，未执行，不证明生产运行、本人贡献或能力等级。": "练习样例，未实际运行，不能据此认定个人贡献或能力水平。",
    "合成静态练习": "练习样例",
    "合成测试设计": "测试设计样例",
    "虚构案例": "练习样例",
    "虚构缺陷记录": "缺陷记录样例",
    "虚构活动漏斗分析": "活动漏斗分析样例",
    "虚构练习": "练习样例",
    "效果分析：虚构曝光": "示例数据：曝光",
    "虚构指标": "示例指标",
    "合成静态脚本": "练习脚本",
    "合成查询": "查询样例",
    "合成静态 ETL": "ETL 练习样例",
    "合成 CSV": "示例 CSV",
    "合成新增源码": "新增练习代码",
    "Synthetic Redis cache example": "Redis cache practice example",
    "测试案例：": "练习样例：",
    "name: synthetic-check": "name: practice-check"
}


def practice_copy(text):
    for source, label in PRACTICE_COPY.items():
        text = text.replace(source, label)
    return text


def project_files(case):
    source = DEMO / (
        "evidence-api" if case["slug"] == "backend" else f"roles/{case['slug']}/project"
    )
    files = {}
    if source.exists():
        files = {
            p.relative_to(source).as_posix(): p.read_bytes()
            for p in sorted(source.rglob("*"))
            if p.is_file()
        }
    explanation = DEMO / f"roles/{case['slug']}/project.txt"
    if explanation.exists():
        files["作品说明.txt"] = explanation.read_bytes()
    if not files:
        raise ValueError("Missing role-specific project material")
    files["案例说明.txt"] = (
        f"练习样例：{case['caseId']} {case['title']}\n"
        f"作品：{case['projectTitle']}；材料版本：{case['version']}\n"
        f"配套简历：{case['resumeFilename']}\n配套岗位：{case['jobTitle']}\n"
        "本材料仅供练习，不代表真实个人或组织。脚本未运行，不证明个人贡献。\n"
        f"已知边界：{case['boundary']}\n"
    ).encode("utf-8")
    return files


def refresh_redis_follow_up(archive):
    # The follow-up archive owns its additional Redis sources and explanation.
    with NamedTemporaryFile(dir=archive.parent, delete=False) as temporary:
        updated = Path(temporary.name)
    try:
        with ZipFile(archive) as source, ZipFile(updated, "w") as target:
            target.comment = source.comment
            for member in source.infolist():
                content = source.read(member)
                if member.filename == "案例说明.txt":
                    content = re.sub(
                        r"(?m)^配套岗位：([^\r\n]+)",
                        lambda match: f"配套岗位：{display_job_title(match[1])}",
                        content.decode("utf-8"),
                    ).encode("utf-8")
                target.writestr(member, practice_copy(content.decode("utf-8")).encode("utf-8"))
        updated.replace(archive)
    finally:
        updated.unlink(missing_ok=True)


def build(output=None):
    cases, jobs = load_cases()
    output = Path(output) if output else PUBLIC_CASES
    output.mkdir(parents=True, exist_ok=True)
    public_cases = []
    for case in cases:
        job_title = display_job_title(case["jobTitle"])
        public_case = {
            **case, "jobTitle": job_title, "boundary": practice_copy(case["boundary"]),
            "resumeName": case["resumeName"].replace("｜测试简历", "｜样例简历"),
            "projectName": case["projectName"].replace("｜测试项目", "｜样例项目"),
        }
        public_cases.append(public_case)
        skills = "、".join(
            r["skillName"] for r in jobs[case["jobTitle"]]["requirements"]
        )
        resume = (
            f"练习样例：{case['caseId']} {case['title']}；简历版本：{case['version']}\n"
            "简历样例，仅供练习，不代表真实个人或求职经历。\n"
            f"求职方向：{case['title']}\n学习接触：{skills}\n"
            f"练习作品：{case['projectTitle']}\n配套项目文件：{case['projectFilename']}\n"
            f"材料范围及缺口：{public_case['boundary']}\n"
            "简历中的自述需要结合对应作品核对。\n"
        )
        (output / case["resumeFilename"]).write_text(resume, encoding="utf-8", newline="\n")
        with ZipFile(
            output / case["projectFilename"], "w", compression=ZIP_DEFLATED
        ) as bundle:
            for name, content in sorted(project_files(public_case).items()):
                info = ZipInfo(name, date_time=(2026, 9, 28, 0, 0, 0))
                info.compress_type = ZIP_DEFLATED
                bundle.writestr(info, practice_copy(content.decode("utf-8")).encode("utf-8"))
        steps = (
            f"{case['title']} · 材料核对步骤 {case['version']}\n\n"
            "本套样例仅供练习，不代表真实个人或求职经历。无需运行压缩包中的代码。\n\n"
            f"1. 用求职者账号导入本套材料，在「我的材料」查看：\n"
            f"   {public_case['resumeName']}\n   {public_case['projectName']}\n"
            f"2. 在岗位发现中查找「{job_title}」，选择云栈科技的同名岗位（如有）。\n"
            "3. 用配套简历与作品查看匹配情况。是否使用外部 AI 由你决定。\n"
            f"4. 对照 {case['projectFilename']} 中的原文，核实报告引用与岗位要求。\n"
            f"5. 注意材料范围：{public_case['boundary']}\n\n"
            "练习时无需投递。请勿将样例当作个人经历。\n"
        )
        (output / case["scriptFilename"]).write_text(steps, encoding="utf-8", newline="\n")
    (output / "catalog.json").write_text(
        json.dumps(public_cases, ensure_ascii=False, indent=2), "utf-8", newline="\n"
    )
    return public_cases


if __name__ == "__main__":
    cases = build()
    refresh_redis_follow_up(PUBLIC_CASES / REDIS_FOLLOW_UP)
    (ROOT / "jianli/src/app/demo/samples.json").write_text(
        json.dumps(cases, ensure_ascii=False, indent=2) + "\n", "utf-8", newline="\n"
    )
    print(f"Built {len(cases)} paired role cases and refreshed the Redis follow-up ZIP.")
