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
        f"测试案例：{case['caseId']} {case['title']}\n"
        f"作品：{case['projectTitle']}；材料版本：{case['version']}\n"
        f"配套简历：{case['resumeFilename']}\n配套岗位：{case['jobTitle']}\n"
        "合成静态练习，不对应真实个人或组织。脚本未执行，不证明本人贡献。\n"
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
                target.writestr(member, content)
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
        public_case = {**case, "jobTitle": job_title}
        public_cases.append(public_case)
        skills = "、".join(
            r["skillName"] for r in jobs[case["jobTitle"]]["requirements"]
        )
        resume = (
            f"测试案例：{case['caseId']} {case['title']}；简历版本：{case['version']}\n"
            f"合成候选人：{case['caseId']} 测试同学（虚构，不对应真实个人）\n"
            f"求职方向：{case['title']}\n学习接触：{skills}\n"
            f"练习作品：{case['projectTitle']}\n配套项目文件：{case['projectFilename']}\n"
            f"材料范围及缺口：{case['boundary']}\n"
            "以上是合成自述；不能以简历自述代替源码或作品证据。\n"
        )
        (output / case["resumeFilename"]).write_text(resume, encoding="utf-8")
        with ZipFile(
            output / case["projectFilename"], "w", compression=ZIP_DEFLATED
        ) as bundle:
            for name, content in sorted(project_files(public_case).items()):
                info = ZipInfo(name, date_time=(2026, 9, 28, 0, 0, 0))
                info.compress_type = ZIP_DEFLATED
                bundle.writestr(info, content)
        steps = (
            f"{case['caseId']}｜{case['title']}｜人工测试步骤 {case['version']}\n\n"
            "所有材料都是合成练习。ZIP 只上传，不在测试电脑执行其中脚本。\n"
            "1. 登录学生账号，从“学生账户”打开“个人材料”。\n"
            "   初始化后已有同名材料可直接使用。若要测试重新上传，在材料名称末尾加本轮日期，避免重名。\n"
            f"2. 简历名称填写：{case['resumeName']}；选择：{case['resumeFilename']}。\n"
            f"3. 项目名称填写：{case['projectName']}；选择：{case['projectFilename']}。\n"
            "   项目说明填：公开样例作品，未执行，不代表本人贡献。材料角色选个人作品。\n"
            "4. 等两份材料均解析完成，预览内容，对照案例编号及文件名。\n"
            f"5. 岗位发现搜索并打开：{job_title}。\n"
            "   选择云栈科技的同名岗位，不混用其他企业的要求。\n"
            f"6. 仅选择 {case['caseId']} 的对应简历与一个项目版本，不混入其他职业或历史难例。\n"
            "7. 不勾选外部 AI 同意，点击“生成我的匹配报告”，先体验不外发材料的本地规则报告。\n"
            "   需要 AI 解释时，再阅读发送范围和费用说明，明确同意后生成；不要连点重试。\n"
            f"8. 检查每条引用确实来自 {case['projectFilename']} 中的原文件。\n"
            f"9. 特别检查已知边界：{case['boundary']}\n"
            "   不能把计划说成完成、把静态代码说成运行成功，不能给无依据的高评级。\n"
            "10. 本人核对记录可选，无需填写也能继续；记录通过/失败/未测及报告地址。\n"
            "    本人采纳不是独立认证；无需追求固定分数。\n"
            "11. 如测职业推荐，仍仅选择同一套材料。AI 推荐其他方向并不自动算失败，\n"
            "    应检查推荐理由与引用是否得到材料支持。生成职业规划会另外调用模型。\n"
        )
        (output / case["scriptFilename"]).write_text(steps, encoding="utf-8")
    (output / "catalog.json").write_text(
        json.dumps(public_cases, ensure_ascii=False, indent=2), "utf-8"
    )
    return public_cases


if __name__ == "__main__":
    cases = build()
    refresh_redis_follow_up(PUBLIC_CASES / REDIS_FOLLOW_UP)
    (ROOT / "jianli/src/app/demo/samples.json").write_text(
        json.dumps(cases, ensure_ascii=False, indent=2) + "\n", "utf-8"
    )
    print(f"Built {len(cases)} paired role cases and refreshed the Redis follow-up ZIP.")
