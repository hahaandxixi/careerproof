import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {demoJobAlias,experienceJobCopy,displayJobCompany,displayOrganizationName,displayIdentity,displayJobTitle,jobScenario,displayMaterialTitle,displayOriginalFilename,identityLabel,isSampleProjectDescription,sampleProjectDescription} from "../src/lib/demo-display-identity.js";
test("ordinary identity names retain their original display",()=>{
 for(const name of ["真实姓名","小江","林晓（研发）"]){
  assert.deepEqual(displayIdentity(name,"unregistered"),{name,originalName:name,isExample:false});
  assert.equal(identityLabel(name,undefined),name);
 }
});
test("registered user ids drive display names; application ids are never identity keys",()=>{
 const userId="b5ec33cb-c669-4ae5-8a86-c1a591f5d2de";
 assert.equal(displayIdentity("原始姓名",userId).name,"林同学");assert.equal(identityLabel("原始姓名",userId),"林同学");
 for(const applicationId of ["3724815b-78c4-4229-b98a-80da1ab00209","new-application"])assert.equal(displayIdentity("原始姓名",applicationId).isExample,false);
 assert.equal(displayIdentity("原始姓名","3e1e80a0-c7e0-4203-9aa9-f770b7ba3fe3").name,"陈同学");
 assert.equal(displayIdentity("原始姓名","a12657c4-48d1-436c-96c9-857243294838").name,"周同学");
});
test("the recording candidate alias uses its exact id and preserves the original name", () => {
  const originalName = "录制审计测试同学";
  const candidateId = "4fe755da-a513-40b9-89e4-b271cec00eb8";
  assert.deepEqual(displayIdentity(originalName, candidateId), {
    name: "许同学", originalName, isExample: true,
  });
  assert.equal(identityLabel(originalName, candidateId), "许同学");
  assert.equal(identityLabel(originalName, "4fe755da-a513-40b9-89e4-b271cec00eb9"), originalName);
  assert.equal(identityLabel(originalName), originalName);
});

test("historical job and material aliases use exact IDs", () => {
  const title = "数据工程 · 合成流程验收";
  const material = "数据清洗项目 · 本地验收";
  assert.equal(displayJobTitle(title, "6c8ad563-ebf8-427c-b4a3-82905f37dbd0"), "数据工程实习生");
  assert.equal(displayMaterialTitle(material, "32593aad-3fbd-47fb-9397-70b5e6f32b95"), "数据清洗工具");
  assert.equal(displayJobTitle(title, "unregistered"), title);
  assert.equal(displayMaterialTitle(material, "unregistered"), material);
});

test("seeded library material labels show 林知远 and natural project names", () => {
  const cases = [
    ["CP01", "Python 后端", "任务管理 API"],
    ["CP04", "数据分析", "活动漏斗分析"],
    ["CP09", "数据工程", "CSV 入库管道"],
  ];
  for (const [caseId, role, project] of cases) {
    assert.equal(displayMaterialTitle(`${caseId}｜${role}｜测试简历`, randomUUID()), `林知远 · ${role}简历`);
    assert.equal(displayMaterialTitle(`${caseId}｜${project}｜测试项目`, randomUUID()), project);
    // Extra fixture segments and parenthetical walkthrough/test markers never
    // become part of the displayed material name.
    for (const title of [
      `${caseId}｜${role}｜测试简历｜视频演示`,
      `${caseId}｜${role}（视频演示）｜测试简历`,
      `${caseId}｜${role} 视频演示｜测试简历`,
      `${caseId}｜${project}｜测试项目｜视频走查`,
      `${caseId}｜${project}（视频讲解）｜测试项目`,
      `${caseId}｜${project} 视频讲解｜测试项目`,
    ]) {
      const shown = displayMaterialTitle(title, randomUUID());
      assert.doesNotMatch(shown, /CP\d{2}|[｜|]|测试|视频/u, title);
    }
  }
  // User-authored names that merely resemble a case label stay untouched.
  assert.equal(displayMaterialTitle("CP10｜自定义项目", randomUUID()), "CP10｜自定义项目");
  assert.equal(displayMaterialTitle("任务管理 API（视频演示）", randomUUID()), "任务管理 API（视频演示）");
});

test("fresh seed IDs display clean titles and identities without rewriting source values", () => {
  const id = randomUUID();
  assert.equal(displayJobTitle("软件测试工程师（合成演示）", id), "软件测试工程师");
  assert.equal(displayJobTitle(" Python (合成演示) 后端（演示） (合成示例)（合成示例） ", id), "Python 后端");
  assert.equal(displayJobTitle("场景演示工程师（自动化）", id), "场景演示工程师（自动化）");
  assert.equal(displayMaterialTitle("任务测试（合成演示）", id), "任务测试");
  assert.equal(displayMaterialTitle("合成静态测试作品", id), "公开样例作品");
  assert.equal(displayMaterialTitle("演示学生的简历（合成演示）", id), "林知远的简历");
  assert.equal(identityLabel("演示学生", id), "林知远");
  assert.deepEqual(displayIdentity("演示学生 01", id), {
    name: "林知远", originalName: "演示学生 01", isExample: true,
  });
  assert.equal(identityLabel("演示企业", id), "云栈科技");
  assert.equal(identityLabel("演示学生", "03766867-2df3-442a-8434-296275ee7545"), "林同学");
});

test("every bracketed seed suffix is projected for a fresh UUID", () => {
  for (const tag of ["合成演示", "合成验收", "离线合成", "合成"]) {
    for (const suffix of [`（${tag}）`, `(${tag})`]) {
      const id = randomUUID();
      assert.equal(displayJobTitle(`软件测试工程师${suffix}`, id), "软件测试工程师");
      assert.equal(displayJobCompany(`启航科技${suffix}`, id), "启航科技");
      assert.equal(displayOrganizationName(`启航科技${suffix}`, id), "启航科技");
      assert.equal(displayMaterialTitle(`报名服务${suffix}`, id), "报名服务");
      assert.equal(identityLabel(`林晓${suffix}`, id), "林晓");
    }
  }
  for (const [original, clean] of [
    ["演示招聘负责人", "沈若岚"], ["投递点击验收学生（合成）", "周予安"],
    ["核验界面专项 r16 Student", "陈同学"], ["补证闭环 02 student", "许同学"],
    ["补证闭环 02 enterprise", "云栈科技"], ["核验界面专项 r16 Enterprise", "云栈科技"],
    ["AI验收合成企业", "云栈科技"], ["验收企业(合成)", "云栈科技"],
  ]) assert.equal(identityLabel(original, randomUUID()), clean);
});

test("fresh titles and filenames project fixture names embedded in ordinary text", () => {
  assert.equal(displayJobTitle("后端：演示企业面向演示学生（合成验收）", randomUUID()), "后端：云栈科技面向林知远");
  assert.equal(displayMaterialTitle("作品：演示学生为演示企业开发的工具（离线合成）", randomUUID()), "作品：林知远为云栈科技开发的工具");
  assert.equal(displayOriginalFilename("演示学生（合成演示）.pdf"), "林知远.pdf");
  assert.equal(displayOriginalFilename("附件-演示企业-演示学生(合成).tar.gz"), "附件-云栈科技-林知远.tar.gz");
  assert.equal(displayOriginalFilename("附件（附件说明） V2.PDF"), "附件（附件说明） V2.PDF");
});

test("filenames remove bare fixture markers while retaining path separators and extensions", () => {
  const filenames = [
    ["简历-合成演示.pdf", "简历.pdf"],
    ["CP01-合成验收-项目.zip", "CP01-项目.zip"],
    ["离线合成_作品.zip", "作品.zip"],
    ["src/演示学生（合成演示）.py", "src/林知远.py"],
    ["合成演示.pdf", "示例材料.pdf"],
    ["src/ _离线合成__工具\\  合成示例-清单_ .TXT", "src/工具\\清单.TXT"],
    ["演示企业/合成静态测试作品--笔记.tar.gz", "云栈科技/公开样例作品-笔记.tar.gz"],
    ["src/项目-合成验收/__init__.py", "src/项目/__init__.py"],
    ["src/__init__.py", "src/__init__.py"],
  ];
  for (const [filename, expected] of filenames) {
    assert.equal(displayOriginalFilename(filename), expected, filename);
  }
});

test("the verified Python job and older sample imports have clean descriptions", () => {
  const id = "80be904d-28a1-42e2-afa6-4d60858c0345";
  assert.equal(displayJobTitle("Python 后端开发实习生（合成演示）", id), "Python 后端开发实习生");
  assert.equal(displayJobCompany("启航科技（合成演示）", id), "云栈科技");
  assert.equal(demoJobAlias(id).description, "参与课程任务 API 的开发与测试，重视可验证的项目证据。");
  const raw = { id: randomUUID(), companyName: "验收企业（合成）", description: "维护 API。合成演示数据。合成示例岗位，不是真实招聘。合成静态测试作品，未执行，不代表本人贡献。" };
  const shown = experienceJobCopy(raw);
  assert.equal(shown.description, "维护 API。公开体验岗位，不是真实招聘。公开样例作品，未执行，不代表本人贡献。");
  assert.match(raw.description, /合成演示数据/);
  assert.equal(isSampleProjectDescription(sampleProjectDescription), true);
  assert.equal(isSampleProjectDescription("合成静态测试作品，未执行，不代表本人贡献。"), true);
  assert.equal(isSampleProjectDescription("原创项目"), false);
});

test("fixture marker strings only occur in the frontend display projection", () => {
  const source = fileURLToPath(new URL("../src/", import.meta.url));
  const allowScreeningRules = resolve(source, "lib/demo-display-identity.js");
  for (const file of readdirSync(source, { recursive: true })) {
    const path = resolve(source, file);
    if (path === allowScreeningRules || !/\.(?:[cm]?[jt]sx?|css|json)$/.test(path)) continue;
    assert.doesNotMatch(readFileSync(path, "utf8"), /学生端|合成演示|合成验收|离线合成|演示学生|演示企业|合成静态测试作品|[（(]合成[）)]/, file);
  }
});

test("bare markers in a saved title are removed after identity aliases resolve", () => {
  assert.equal(displayJobTitle("接口测试 合成验收", randomUUID()), "接口测试");
  assert.equal(displayMaterialTitle("数据清洗 离线合成", randomUUID()), "数据清洗");
  assert.equal(identityLabel("CareerProof 合成演示企业", randomUUID()), "云栈科技");
});

test("historical and fresh organizations share clean display names", () => {
  const original = "职证场景实验室（虚构）";
  assert.equal(displayOrganizationName(original, "4d659934-55ec-42f7-a08c-3c26ba44a7f1"), "青禾科技");
  assert.equal(displayJobCompany(original, "0baea00e-e0eb-422a-bb43-3907d9a8a72a"), "青禾科技");
  assert.equal(displayJobCompany(original, "c21c2feb-83db-4fda-a6f9-cb964bc98295"), "青禾科技");
  assert.equal(displayJobTitle("原始岗位", "c21c2feb-83db-4fda-a6f9-cb964bc98295"), "Web 前端开发实习生");
  const legacyName = "验收企业（合成）";
  assert.equal(displayOrganizationName(legacyName, "015bf297-5cf8-46d1-94bb-cc1cb0e12a60"), "云栈科技");
  assert.equal(displayJobCompany(legacyName, "6c8ad563-ebf8-427c-b4a3-82905f37dbd0"), "云栈科技");
  for (const [name, alias] of [
    ["CareerProof 合成演示企业", "云栈科技"],
    ["合成演示企业", "云栈科技"],
    [legacyName, "云栈科技"],
    ["演示企业", "云栈科技"],
    [original, "青禾科技"],
    ["实际企业", "实际企业"],
  ]) {
    assert.equal(displayOrganizationName(name, "any-new-uuid"), alias);
    assert.equal(displayJobCompany(name, "any-new-uuid"), alias);
  }
  assert.equal(displayJobCompany("实际企业", "0baea00e-e0eb-422a-bb43-3907d9a8a72a"), "实际企业");
  for (const name of ["核验界面专项组织（离线合成）", "核验界面专项组织 2026-12-07"]) {
    assert.equal(displayOrganizationName(name, randomUUID()), "云栈科技");
    assert.equal(displayJobCompany(name, randomUUID()), "云栈科技");
  }
  const job = { id: "other", isDemo: true, companyName: original, description: "真实描述。此为职证体验岗位。" };
  assert.deepEqual(experienceJobCopy(job), { ...job, companyName: "青禾科技", description: "真实描述。" });
  assert.deepEqual(experienceJobCopy({ ...job, id: "0baea00e-e0eb-422a-bb43-3907d9a8a72a" }), {
    ...job, id: "0baea00e-e0eb-422a-bb43-3907d9a8a72a", companyName: "青禾科技", description: "真实描述。",
  });
});

test("合成验证 suffix and trailing whitespace are stripped only for unknown UUIDs", () => {
  for (const suffix of ["（合成验证）", "(合成验证)"]) {
    const id = randomUUID();
    assert.equal(displayJobTitle(`订单汇总工具开发实习生${suffix}`, id), "订单汇总工具开发实习生");
    assert.equal(displayJobTitle(`订单汇总工具开发实习生${suffix}   `, id), "订单汇总工具开发实习生");
    assert.equal(displayJobCompany(`启航科技${suffix}\t `, id), "启航科技");
    assert.equal(displayMaterialTitle(`报名服务${suffix} `, id), "报名服务");
  }
  assert.equal(displayJobTitle("订单汇总工具开发实习生（合成验证）", "6c8ad563-ebf8-427c-b4a3-82905f37dbd0"), "数据工程实习生");
  for (const title of ["语音合成工程师", "合成验证工程师", "测试（合成验证）工程师", "离线合成技术", "张合成", "图像合成（研发）", "合成求职人才库", "订单汇总 合成验证 工具"]) {
    assert.equal(displayJobTitle(title, randomUUID()), title);
  }
});

test("synthetic account and studio names only match as complete names", () => {
  const id = randomUUID();
  assert.deepEqual(displayIdentity("合成求职人", id), { name: "林知远", originalName: "合成求职人", isExample: true });
  assert.deepEqual(displayIdentity("合成岗位方", id), { name: "陈静宜", originalName: "合成岗位方", isExample: true });
  assert.equal(identityLabel("合成求职人", id), "林知远");
  assert.equal(identityLabel("合成岗位方", id), "陈静宜");
  assert.equal(identityLabel("合成求职人", "b5ec33cb-c669-4ae5-8a86-c1a591f5d2de"), "林同学");
  assert.equal(displayOrganizationName("离线合成数据工作室", id), "数据工作室");
  for (const name of ["合成求职人招聘说明", "合成岗位方团队", "合成求职人才库", "离线合成数据工作室分部", "离线合成数据工作室（北京）"]) {
    assert.equal(identityLabel(name, id), name);
    assert.equal(displayOrganizationName(name, id), name);
  }
  const raw = {
    id,
    companyName: "离线合成数据工作室分部",
    description: "欢迎合成求职人、合成岗位方与离线合成数据工作室参与。",
  };
  const copy = experienceJobCopy(raw);
  assert.equal(copy.companyName, "离线合成数据工作室分部");
  assert.equal(copy.description, raw.description);
  assert.deepEqual(raw, {
    id,
    companyName: "离线合成数据工作室分部",
    description: "欢迎合成求职人、合成岗位方与离线合成数据工作室参与。",
  });
  assert.equal(displayJobTitle("合成求职人", id), "合成求职人");
  assert.equal(displayMaterialTitle("合成岗位方", id), "合成岗位方");
});

test("岗位名只拆分明确的项目场景，保留普通括号里的招聘条件", () => {
  for (const suffix of ["（场地预约）", " (项目场景: 场地预约)", " · 项目场景：场地预约"]) {
    const title = "Python 后端开发实习生" + suffix;
    assert.equal(displayJobTitle(title), "Python 后端开发实习生");
    assert.equal(jobScenario(title), "场地预约");
  }
  for (const title of ["数据工程师（校招）", "运维（夜班）", "算法工程师（视觉方向）", "客服（场地预约）", "项目场景设计师"]) {
    assert.equal(displayJobTitle(title), title);
    assert.equal(jobScenario(title), "");
  }
});
