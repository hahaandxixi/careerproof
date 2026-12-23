import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks, createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");
const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const { list, parse } = require("postcss");
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("next/") && !specifier.endsWith(".js")) {
      try { return next(specifier + ".js", context); } catch {}
      return next(specifier, context);
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(SRC, specifier.slice(2));
      for (const name of [base, `${base}.ts`, `${base}.tsx`]) {
        try { return next(pathToFileURL(name).href, context); } catch {}
      }
    }
    if (specifier.startsWith(".") && !path.extname(specifier)) {
      for (const suffix of ["", ".ts", ".tsx", ".js"]) {
        try { return next(new URL(specifier + suffix, context.parentURL).href, context); } catch {}
      }
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    if (url.endsWith("/ReportRequirementReading.module.css")) return {
      format: "module", shortCircuit: true, source: 'export default {reading:"reading",heading:"heading",weight:"weight",title:"title",status:"status"};',
    };
    if (/\.tsx?$/.test(url)) return {
      format: "module", shortCircuit: true,
      source: transform(readFileSync(fileURLToPath(url), "utf8"), {
        transforms: ["typescript", "jsx"], jsxRuntime: "automatic", filePath: url,
      }).code,
    };
    return next(url, context);
  },
});
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const load = name => import(pathToFileURL(path.join(SRC, name)).href);
const helpers = await load("lib/report-reader.ts");
const { revealEvidenceAnchor } = await load("lib/evidence-anchor.ts");
const verdicts = await load("lib/verdict-display.js");
const workspace = await load("lib/report-workspace.ts");
const guidance = await load("lib/applicant-guidance.ts");
const evidenceWorkspace = await load("lib/evidence-workspace.ts");
const radarLabels = await load("lib/skill-radar.ts");
const { default: Reader, RequirementAccordionContext } = await load("components/ReportRequirementReader.tsx");
const { default: RequirementReading } = await load("components/ReportRequirementReading.tsx");
const { default: Heatmap } = await load("components/ReportRequirementHeatmap.tsx");
const { default: AiExplanation } = await load("components/ReportAiExplanation.tsx");
const { default: SourcePanel } = await load("components/ReportSourcePanel.tsx");
const { default: PaperHeader } = await load("components/ReportPaperHeader.tsx");
const { applicantBrief, plainRequirementTitle, testRecordMatch } = await load("lib/applicant-brief.ts");
const { distinctReportSources, unsentRuleSources } = await load("lib/source-limits.ts");

test("applicant SQL summary uses recorded facts without claiming a test passed or changing the original", () => {
  const report = { evidenceContextVersion: "source-context-v8", materials: [{ id: "p1", kind: "project", materialRole: "portfolio" }] };
  const source = { filePath: "p1/save.py", projectVersionId: "p1", projectFileId: "a", lineStart: 1, lineEnd: 2, snippet: "save()", evidenceType: "sql_query",
    explanation: "找到参数化写入、同表查询、写入字段的非空联合唯一约束。按源码核对，未执行数据库操作。" };
  const schema = { ...source, evidenceType: "sql_schema", lineStart: 5, lineEnd: 7, explanation: "找到对应表的定义。" };
  const item = { verdict: "partial", requirementTitle: "保存记录，并对重复报名设置唯一约束。", evidenceList: [source, schema] };
  const original = structuredClone(item);
  const brief = applicantBrief(report, item);
  assert.match(plainRequirementTitle(item.requirementTitle), /防止重复报名/);
  assert.match(brief.finding, /保存和查询/);
  assert.match(brief.question, /两次/);
  assert.doesNotMatch(JSON.stringify(brief), /UNIQUE|INSERT|约束|测试通过|运行成功|未通过/);
  assert.deepEqual(item, original);
  for (const changed of [{provenance:"reference"}, {projectVersionId:"other"}, {snippet:""},
    {explanation:"找到参数化写入。缺少对应表的查询与对应写入字段的非空联合唯一约束。"}]) {
    assert.equal(applicantBrief(report, {...item, evidenceList:[{...source,...changed},schema]}), null);
  }
  for (const confirmationStatus of ["rejected","corrected"]) {
    assert.equal(applicantBrief(report, {...item, confirmationStatus}), null);
  }
});

test("repeated hits preserve the actual citation index, versions, provenance and unsent text", () => {
  const first = {projectVersionId:"v1", projectFileId:"a", filePath:"save.py", lineStart:5, lineEnd:7,
    evidenceType:"retrieved_context", provenance:"portfolio", snippet:"def save(): pass"};
  const item = {evidenceList:[first, {...first, citationId:"R1-E1",evidenceType:"sql_query"},
    {...first,projectVersionId:"v2"}, {...first,provenance:"reference"}, {...first,snippet:"def save(): return 1"}]};
  assert.deepEqual(distinctReportSources(item, ["R1-E1"]).map(e=>e.index), [1,2,3,4]);
  assert.deepEqual(unsentRuleSources(item).map(e=>e.index), [2,3,4]);
  assert.equal(item.evidenceList.length,5);
});

test("a test shortcut goes to the exact repeat submission, never a different version or a reference", () => {
  const source = { projectVersionId:"v1", projectFileId:"f", filePath:"notes.md", lineStart:1, lineEnd:4, snippet:"5 passed" };
  const example = {...source, lineStart:7, lineEnd:10, snippet:"再次提交返回冲突。查询结果仍是一条。"};
  const item = { requirementId:"unique", requirementTitle:"防止重复报名", verdict:"partial", skill:"SQL",
    evidenceList:[source,{...example,projectVersionId:"v2"}, {...example,provenance:"reference"}, example], aiCitationIds:[] };
  const report = { items:[item], evidenceContextVersion:"source-context-v8", analysisMode:"rules",
    materials:["v1","v2"].map((id,i)=>({kind:"project",id,materialRole:"portfolio",versionNumber:i+1,title:"活动报名"})) };
  assert.equal(testRecordMatch(report,item,source),"summary");
  assert.equal(testRecordMatch(report,item,example),"specific");
  assert.equal(testRecordMatch(report,item,item.evidenceList[2]),null);
  const html=renderToStaticMarkup(React.createElement(RequirementReading,{report,item,canOpenMaterial:true,filter:"all",origin:""}));
  assert.match(html,/href="#report-materials\/unique\/4"[^>]*>查看测试记录/);
});

test("student masthead contains the job and return link without a hidden report summary", () => {
  const report = {
    id: "base-r", jobId: "role-a", candidateName: "林舟", jobTitle: "数据工程",
    createdAt: "2026-10-29T11:52:33Z", analysisMode: "rules",
    items: [{ formulaVersion: "evidence-v4" }],
    materials: [{ kind: "project", id: "work", title: "校园报名", materialRole: "portfolio" }],
  };
  const snapshot = structuredClone(report);
  for (const compact of [true, false]) {
    const html = renderToStaticMarkup(React.createElement(PaperHeader, { report, student: true, compact }));
    assert.match(html, /href="\/reports".*我的报告.*求职者端.*<h1[^>]*>数据工程<\/h1>/);
    assert.doesNotMatch(html, /<details|报告信息|校园报名|林舟|生成于|检索|旧版规则|建议先补充|复查|对比同岗位|新报告仅自己可见/);
  }
  assert.deepEqual(report, snapshot);
});

test("saved reference material marks older excerpts without widening file access", () => {
  const render = (provenance, projectVersionId = "ref") => {
    const source = { filePath: "schema.sql", projectVersionId, projectFileId: "query", provenance,
      lineStart: 1, lineEnd: 1, snippet: "SELECT 1", contextComplete: true };
    const item = { requirementId: "sql", skill: "SQL", aiStatus: "not_used", aiCitationIds: [], evidenceList: [source] };
    const report = { analysisMode: "rules", items: [item], materials: [
      { id: "ref", kind: "project", title: "说明", versionNumber: 1, materialRole: "reference" },
      { id: "work", kind: "project", title: "实现", versionNumber: 2, materialRole: "portfolio" },
    ] };
    return renderToStaticMarkup(React.createElement(SourcePanel, { report, item }));
  };
  for (const html of [render(undefined), render("portfolio"), render("reference", "work")]) {
    assert.match(html, /第三方参考，不计评级/);
    assert.doesNotMatch(html, /查看完整文件|\/materials\/project\//);
  }
  assert.doesNotMatch(render("portfolio", "work"), /第三方参考/);
});

test("requirement scope follows saved skip IDs and treats change notes as unverified", async () => {
  const { ReportStamp } = await load("components/ReportScope.tsx");
  for (const [raw, expected] of [
    ["2026-12-15T17:31:14.123456", "2026-12-15T17:31:14.123456Z"],
    ["2026-12-15T17:31:14Z", "2026-12-15T17:31:14Z"],
    ["2026-12-16T01:31:14.123456+08:00", "2026-12-16T01:31:14.123456+08:00"],
  ]) {
    const html = renderToStaticMarkup(React.createElement(ReportStamp, { report: { createdAt: raw, items: [] } }));
    assert.match(html, new RegExp(`<time [^>]*dateTime="${expected.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`, "i"));
    assert.ok(html.includes(`生成于 ${new Date(expected).toLocaleString("zh-CN")}`));
  }
  for (const raw of [null, "", "not-a-date"]) {
    const html = renderToStaticMarkup(React.createElement(ReportStamp, { report: { createdAt: raw, items: [] } }));
    assert.match(html, /<span>生成时间未记录<\/span>/);
    assert.doesNotMatch(html, /<time|Invalid Date/);
  }
  const { RequirementScope, SavedScope } = await load("components/ReportScope.tsx");
  const step = {
    engine: "multilingual-minilm-docs-v1", searchedRequirementIds: ["second"],
    skippedRequirementIds: ["first"], semanticRequirementLimit: 8, skipReason: "requirement_limit",
  };
  const item = {
    requirementId: "first", skill: "Git", claimed: true, formulaVersion: "evidence-v5",
    evidenceList: [
      { evidenceType: "change_note", provenance: "portfolio", snippet: "以下为其他成员的原文" },
      { evidenceType: "python_code", projectVersionId: "work", provenance: "portfolio" },
      { evidenceType: "sql_query", projectVersionId: "ref", provenance: "portfolio" },
    ],
  };
  const second = { ...item, requirementId: "second", formulaVersion: "evidence-v6" };
  const report = {
    materials: [{kind:"project", id:"ref", materialRole:"reference"}, {kind:"project", id:"work", materialRole:"portfolio"}],
    items: [item, second], retrievalSummary: { steps: [step] },
  };
  const render = entry => renderToStaticMarkup(React.createElement(RequirementScope, { report, item: entry }));
  const first = render(item);
  assert.match(first, /规则 v5（旧版）.*协作说明 1 处.*项目作品 1 处.*第三方参考 1 处.*简历自述/);
  assert.match(first, /<summary[^>]*>协作说明 · 本人分工待核实.*仅查关键词和规则.*<\/summary>/);
  assert.match(first, /转述.*分工待面试核对/);
  assert.doesNotMatch(first, /<details[^>]* open/);
  assert.match(first, /本项未做语义检索.*8 项上限/);
  assert.match(renderToStaticMarkup(React.createElement(SavedScope, {report})), /1 项未做语义检索/);
  assert.doesNotMatch(render(second), /未做语义检索|8 项上限/);
  step.skipReason = "unavailable";
  assert.match(render(item), /本地语义检索不可用/);
  assert.doesNotMatch(render(item), /8 项上限/);
  delete report.retrievalSummary;
  assert.doesNotMatch(render(item), /未做语义检索|8 项上限|已查/);
  delete report.materials[1].materialRole;
  assert.match(render(item), /来源用途未记录/);
  assert.doesNotMatch(render(item), /项目作品/);
});

test("requirement reading only scrolls enough to reveal the judgment and source preview", () => {
  const { requirementReadingScroll } = helpers;
  assert.equal(requirementReadingScroll(130, { top: 200, height: 110 }, { top: 320, height: 290 }, 112, 700), 0);
  assert.equal(requirementReadingScroll(438, { top: 580, height: 110 }, { top: 700, height: 290 }, 112, 700), 160);
  assert.equal(requirementReadingScroll(-110, { top: -40, height: 110 }, { top: 80, height: 290 }, 112, 700), -222);
  assert.equal(requirementReadingScroll(380, { top: 480, height: 400 }, { top: 890, height: 290 }, 112, 700), 0);
  assert.equal(requirementReadingScroll(100, { top: 200, height: 0 }, { top: 520, height: 40 }, 112, 700), -12);
  assert.equal(requirementReadingScroll(-520, { top: 235, height: 400 }, { top: 645, height: 290 }, 112, 700), 105);
  assert.equal(requirementReadingScroll(-520, { top: 235, height: 670 }, { top: 915, height: 290 }, 112, 700), 0);
});

test("a rule-only requirement exposes an on-demand link to the second saved source", () => {
  const source = { filePath: "src/check.py", projectFileId: "fixed-file", projectVersionId: "v1", lineStart: 3, lineEnd: 3,
    snippet: "return first_row", contextComplete: true };
  const item = { requirementId: "check", skill: "Python", verdict: "supported", aiStatus: "not_used", aiCitationIds: [],
    evidenceList: [source, { ...source, projectVersionId: "v2", lineStart: 9, lineEnd: 9, snippet: "return second_row" }] };
  const report = { analysisMode: "rules", aiFallbackUsed: false, materials: [
    { id: "v1", kind: "project", title: "核对项目", versionNumber: 1 },
    { id: "v2", kind: "project", title: "核对项目", versionNumber: 2 },
  ], items: [item] };
  const html = renderToStaticMarkup(React.createElement(SourcePanel, { report, item }));
  assert.match(html, /href="#rule-source-check-2"/);
  assert.match(html, /return first_row/);
  assert.doesNotMatch(html, /return second_row/);
  assert.doesNotMatch(html, /查看完整文件/);
  const owned = renderToStaticMarkup(React.createElement(SourcePanel, { report, item, canOpenMaterial: true }));
  assert.match(owned, /href="\/materials\/project\/v1\?[^"]*fileId=fixed-file" class="action-link" tabindex="0">查看完整文件/);
  for (const evidenceList of [[], [source]]) {
    const single = renderToStaticMarkup(React.createElement(SourcePanel, { report, item: { ...item, evidenceList } }));
    assert.doesNotMatch(single, /<details|href="#rule-source-check-2"/);
  }
});

test("student source accents the exact saved match and falls back to the range when no line is attributable", () => {
  const source = { filePath: "app/routes/tasks.py", projectFileId: "file", projectVersionId: "v2", lineStart: 14, lineEnd: 17,
    snippet: '@router.post("/")\nasync def create_task(data):\n    task = await tasks.create(data)\n    return task.id',
    explanation: "return task.id", contextComplete: true };
  const item = { requirementId: "tasks", skill: "FastAPI", verdict: "supported", aiStatus: "not_used", aiCitationIds: [], evidenceList: [source] };
  const report = { analysisMode: "rules", materials: [{ id: "v2", kind: "project", title: "任务服务", versionNumber: 2 }], items: [item] };
  const render = (evidence, canOpenMaterial = true) => renderToStaticMarkup(React.createElement(SourcePanel, {
    report, item: { ...item, evidenceList: [evidence] }, canOpenMaterial,
  }));
  const exact = render(source);
  assert.match(exact, /data-surface="code-dark"/);
  assert.match(exact, /data-evidence-line="focus"><span[^>]*>17<\/span>/);
  assert.equal((exact.match(/data-evidence-line="focus"/g) ?? []).length, 1);
  const range = render({ ...source, explanation: "保存了接口实现。" });
  assert.match(range, /data-evidence-focus="range"/);
  assert.doesNotMatch(range, /data-evidence-line="focus"/);
  const admin = render(source, false);
  assert.match(admin, /data-surface="code-light"/);
  assert.doesNotMatch(admin, /data-evidence-focus|查看完整文件/);
});

const items = [
  { requirementId: "implementation", requirementTitle: "持久化", verdict: "supported", weight: 5, evidenceLevel: 3,
    evidenceList: [{ citationId: "saved-alpha", filePath: "project-v1/service.py", projectVersionId: "project-v1" }] },
  { requirementId: "tests", requirementTitle: "行为测试", verdict: "partial", weight: 4, evidenceLevel: 2,
    evidenceList: [{ citationId: "saved-beta", filePath: "project-v2/service.py", projectVersionId: "project-v2" }, { citationId: null }] },
  { requirementId: "run", requirementTitle: "运行核验", verdict: "gap", weight: 3, evidenceLevel: null, evidenceList: [] },
];
const articles = items.map(item => React.createElement("article", { key: item.requirementId, id: `requirement-${item.requirementId}` },
  React.createElement("p", null, `原文 ${item.requirementTitle}`),
  React.createElement("textarea", { defaultValue: `未保存草稿 ${item.requirementId}` })));

test("求职者看得到文件名、建议和引用位置，看不到存储编号与规则模板", async () => {
  const version = "cf2ad5bb-3c95-4e9c-a8c2-c5b400c90582";
  const savedGap = "先对照SQL读写条件、参数与事务边界，逐条核对本项岗位要求。已上传测试命名文件：" +
    version + "/test_signup.py。已有材料无需重复上传；文件存在不代表运行成功；记录真实性、业务覆盖和本人贡献仍未确认。";
  const item = { ...items[0], skill: "SQL", verdict: "partial", evidenceLevelGap: savedGap,
    explanation: "本项静态引用：" + version + "/signup.sql", formulaVersion: "evidence-v6",
    evidenceList: [{ filePath: version + "/signup.sql", evidenceType: "sql_query", projectVersionId: version,
      projectFileId: "saved-file", lineStart: 10, lineEnd: 12, snippet: "select 1", contextComplete: true }] };
  const report = { id: "r", items: [item], analysisMode: "rules", materials: [{ id: version, kind: "project", title: "报名", versionNumber: 1 }] };
  const html = renderToStaticMarkup(React.createElement(RequirementReading, {
    report, item, canOpenMaterial: true, filter: "all", origin: "",
  }));
  const copy = html.replace(/<[^>]*>/g, "");
  assert.ok(!copy.includes(version));
  assert.doesNotMatch(copy, /本项静态引用|测试命名文件|文件存在不代表|记录真实性|引用守卫|本项规则|检索线索/);
  assert.match(copy, /核对 SQL 读写条件、参数与事务边界.*test_signup\.py.*signup\.sql.*10–12/);
  assert.ok(html.includes("fileId=saved-file"));
  assert.equal(item.evidenceLevelGap, savedGap);
  const { applicantGuidance } = guidance;
  assert.equal(applicantGuidance("查看 " + version + "\\src\\test.py"), "查看 src\\test.py");
  assert.equal(applicantGuidance("检查重复报名返回的 409。"), "检查重复报名返回的 409。");
});

test("支持项和暂无法判断的要求不向求职者公开内部换算说明", () => {
  for (const [verdict, explanation] of [
    ["supported", "引用包含规则识别出的实现及完整上下文；未使用旧分数换算。"],
    ["unsupported", "当前规则不覆盖该要求。"],
  ]) {
    const item = { ...items[0], verdict, explanation, evidenceList: [] };
    const report = { id: "r", items: [item], analysisMode: "rules", materials: [] };
    const view = canOpenMaterial => renderToStaticMarkup(React.createElement(RequirementReading, {
      report, item, canOpenMaterial, filter: "all", origin: "",
    }));
    const copy = view(true).replace(/<[^>]*>/g, "");
    assert.doesNotMatch(copy, /规则识别|旧分数|规则不覆盖|规则未覆盖|可定位引用/);
    assert.match(copy, /暂无可查看的材料片段/);
    assert.ok(view(false).includes(explanation));
    assert.equal(item.explanation, explanation);
  }
});

test("requirement reading groups the saved judgment and one fixed excerpt without changing access or wording", () => {
  const item = { ...items[0], skill: "FastAPI", aiStatus: "validated", aiExplanation: "已保存的接口说明。", aiCitationIds: ["R1-E1"],
    evidenceList: [{ citationId: "R1-E1", filePath: "src/app.py", projectVersionId: "v1", projectFileId: "file-1",
      lineStart: 12, lineEnd: 12, snippet: "return inventory", contextComplete: true }] };
  const report = { id: "report", analysisMode: "ai_evidence", aiFallbackUsed: false, evidenceContextVersion: "source-context-v3",
    materials: [{ id: "v1", kind: "project", title: "库存服务", versionNumber: 1 }], items: [item] };
  const render = (canOpenMaterial, props = {}) => renderToStaticMarkup(React.createElement(RequirementReading, {
    report, item, canOpenMaterial, filter: "all", origin: "", ...props,
  }));
  const student = render(true);
  assert.match(student, /<div class="reading"><header[^>]*>.*<h3 tabindex="-1".*持久化.*已保存的接口说明。.*id="citation-R1-E1"/s);
  assert.match(student, /要求 01 · .*材料里有依据.*<h3[^>]*>持久化<\/h3>/);
  assert.match(student, /data-continuous="true"/);
  assert.doesNotMatch(student, /data-pane-preset|data-mobile-pane|<hr\b/);
  assert.doesNotMatch(student, /阅读布局|核对本报告引用的版本/);
  const disclosure = student.match(/class="report-source-toggle" aria-expanded="false" aria-controls="([^"]+)">查看代码原文（1）<\/button>/);
  assert.ok(disclosure);
  assert.ok(student.includes(`id="${disclosure[1]}" class="requirement-source-context min-w-0" hidden=""`));
  assert.match(render(false), /data-pane-preset="44-56"/);
  const narrow = render(true, { narrowReading: true });
  assert.match(narrow, /id="citation-R1-E1"[\s\S]*查看完整文件/);
  assert.doesNotMatch(narrow, /data-pane-preset=|data-mobile-pane=/);
  assert.doesNotMatch(narrow, /阅读布局/);
  const opened = renderToStaticMarkup(React.createElement(RequirementAccordionContext.Provider, {
    value: { active: true, sourceExpanded: true },
  }, React.createElement(RequirementReading, { report, item, canOpenMaterial: true, filter: "all", origin: "" })));
  assert.match(opened, /<details class="report-reading-layout"><summary>阅读布局<\/summary>.*审阅台分栏比例.*源码证据/s);
  assert.ok(opened.indexOf("阅读布局") > opened.indexOf('id="citation-R1-E1"'));
  assert.doesNotMatch(student, /下一步|对照项目材料，准备说明/);
  assert.match(student, /class="report-source-links".*href="#report-materials\/implementation\/1"[^>]*>AI 引用 · app.py · 第 1 版 · 第 12 行 ↗/s);
  assert.doesNotMatch(render(false), /href="#report-materials\//);
  assert.match(student, /库存服务 · 第 1 版 · 第 12–12 行/);
  assert.equal((student.match(/return inventory/g) ?? []).length, 1);
  assert.match(student, /fileId=file-1/);
  assert.match(opened, /class="requirement-reading-copy[^>]*>[\s\S]*href="#report-material-versions">核对本报告引用的版本 →/);
  assert.doesNotMatch(render(false), /查看完整文件/);
  const ruleItem = { ...item, aiStatus: "rules_only", explanation: "已保存的规则判断。", evidenceList: [] };
  const rules = render(true, { report: { ...report, analysisMode: "rules" }, item: ruleItem });
  assert.match(rules, /已保存的规则判断。.*暂无可查看的材料片段/s);
  assert.doesNotMatch(rules, /已保存的接口说明。|查看完整文件|report-source-toggle|class="requirement-source-context min-w-0" hidden/);
  const gap = render(true, { item: { ...item, verdict: "partial", evidenceLevelGap: "已有测试代码，缺少执行结果。" } });
  assert.match(gap, /已保存的接口说明。.*当前缺口.*已有测试代码，缺少执行结果。/s);
  assert.equal((gap.match(/已有测试代码，缺少执行结果。/g) ?? []).length, 1);
  const sparse = render(true, { item: { ...item, verdict: "partial", evidenceLevelGap: "请补充能说明这项要求的项目代码或测试记录。" } });
  assert.doesNotMatch(sparse, /下一步|请补充能说明/);
  assert.match(sparse, /app.py · 第 1 版/);
  const concrete = render(true, { report: { ...report, actionPlan: [{ requirementId: item.requirementId, source: "rules", action: "补充预约接口的响应码与测试结果。" }] },
    item: { ...item, verdict: "partial", evidenceLevelGap: "补充预约接口的响应码与测试结果。" } });
  assert.equal((concrete.match(/补充预约接口的响应码与测试结果。/g) ?? []).length, 1);
  assert.match(concrete, /下一步/);
});

test("applicant shortcuts distinguish fixed same-name files and exclude unavailable evidence from direct links", () => {
  const evidenceList = ["v1", "v2", "v3"].map((id, index) => ({
    filePath: id + "/src/order.py", projectVersionId: id, projectFileId: "fixed-" + index,
    citationId: index === 0 ? "R1-E1" : null, lineStart: 5, lineEnd: 8, snippet: "saved " + id,
  }));
  const item = { ...items[0], evidenceList, aiCitationIds: [], aiStatus: "rules_only" };
  const report = { id: "report", items: [item], analysisMode: "rules", materials: [
    { id: "v1", title: "订单处理", kind: "project", versionNumber: 1 },
    { id: "v2", title: "订单处理", kind: "project", versionNumber: 2, materialRole: "reference" },
  ] };
  const html = renderToStaticMarkup(React.createElement(RequirementReading, { report, item, canOpenMaterial: true, filter: "all", origin: "" }));
  const shortcuts = html.split('class="report-source-links">')[1].split('</div>')[0];
  assert.match(shortcuts, /href="#report-materials\/implementation\/1".*order.py · 订单处理 · 第 1 版 · 第 5–8 行/);
  assert.match(shortcuts, /<details><summary>其余 2 处来源<\/summary>.*href="#report-materials\/implementation\/2"/);
  assert.match(shortcuts, /href="#report-materials\/implementation\/2".*order.py · 订单处理 · 第 2 版 · 第 5–8 行 · 第三方参考/);
  assert.match(shortcuts, /不在本报告材料范围/);
  assert.doesNotMatch(shortcuts, /href="#rule-source-implementation-3"/);
  assert.doesNotMatch(html, /saved v3|\/materials\/project\/v3/);
  assert.equal(helpers.reportMaterialTarget(report, "report-materials/implementation/3"), null);
  assert.equal(helpers.reportMaterialTarget(report, "report-materials/implementation/0"), null);
  assert.equal(helpers.reportMaterialTarget(report, "report-materials/implementation/2?fileId=fake"), null);
  evidenceList[1].citationId = evidenceList[0].citationId;
  const second = helpers.reportMaterialTarget(report, "report-materials/implementation/2");
  assert.equal(second.material.id, "v2");
  assert.equal(second.fileId, "fixed-1");
  assert.equal(second.reference, true);
  assert.deepEqual([second.lineStart, second.lineEnd], [5, 8]);
  evidenceList[1].projectFileId = null;
  evidenceList[1].citationId = null;
  assert.equal(helpers.reportMaterialTarget(report, "report-materials/implementation/2"), null);
  assert.match(renderToStaticMarkup(React.createElement(RequirementReading, {report, item, canOpenMaterial: true, filter: "all", origin: ""})),
    /href="#rule-source-implementation-2"[^>]*>order.py/);
});

test("a report without any readable source keeps reasons, anchors and a version check, with no source viewer", () => {
  const item = { ...items[0], aiStatus: "rules_only", evidenceList: [
    { citationId: "R1-E1", projectVersionId: "outside", projectFileId: "hidden", filePath: "secret.py", lineStart: 1, lineEnd: 3, snippet: "private content" },
    { citationId: null, projectVersionId: "pinned", projectFileId: "missing", filePath: "empty.py", lineStart: 1, lineEnd: 3, snippet: "" },
  ] };
  const report = { items: [item], analysisMode: "rules", materials: [{ id: "pinned", kind: "project", title: "项目", versionNumber: 1 }] };
  const html = renderToStaticMarkup(React.createElement(RequirementReading, { report, item, canOpenMaterial: true, filter: "all", origin: "" }));
  assert.match(html, /id="citation-R1-E1">不在本报告材料范围 · 不能展示/);
  assert.match(html, /id="rule-source-implementation-2">来源暂不可读 · 本条引用缺少/);
  assert.match(html, /href="#report-material-versions">核对本报告引用的版本/);
  assert.doesNotMatch(html, /secret\.py|empty\.py|private content|report-source-toggle|查看完整文件|阅读布局|\/materials\/project\//);
});

test("shallow source disclosure is scoped to its citation and yields to the selected reading layout", async () => {
  const window = Object.assign(new EventTarget(), { location: { hash: "#citation-saved-alpha" } });
  const source = readFileSync(path.join(SRC, "components/ReportEvidenceWorkspace.tsx"), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const compile = new Function("require", "module", "exports", "window", code);
  const sourceLabels = await load("lib/source-label.ts");
  const followUp = await load("lib/report-follow-up.ts");
  const report = { items, materials: [], analysisMode: "rules", actionPlan: [] };
  function panel(item, narrowReading = false) {
    const states = [];
    let cursor = 0, mount;
    const hooks = {
      useCallback: callback => callback,
      useContext: () => null,
      useEffect: effect => { mount = effect; },
      useId: () => `source-${item.requirementId}`,
      useRef: current => ({ current }),
      useState(initial) {
        const index = cursor++;
        if (!(index in states)) states[index] = initial;
        return [states[index], next => { states[index] = typeof next === "function" ? next(states[index]) : next; }];
      },
    };
    const modules = {
      react: hooks, "react/jsx-runtime": require("react/jsx-runtime"),
      "@/lib/evidence-workspace": evidenceWorkspace, "@/lib/report-workspace": workspace,
      "@/lib/applicant-guidance": guidance,
      "@/lib/report-follow-up": followUp, "@/lib/report-reader": helpers, "@/lib/source-label": sourceLabels,
      "./ReportRequirementReader": { default: Reader, __esModule: true },
    };
    const mod = { exports: {} };
    compile(id => modules[id], mod, mod.exports, window);
    const render = () => {
      cursor = 0;
      return mod.exports.RequirementActionPanel({ report, item, continuousReading: true, narrowReading, sourcePanel: React.createElement("pre", null, "saved source") });
    };
    render();
    const cleanup = mount();
    const nodes = node => !node || typeof node !== "object" ? [] : [node, ...React.Children.toArray(node.props?.children).flatMap(nodes)];
    const by = (prop, value) => nodes(render()).find(node => node.props[prop] === value)?.props;
    return {
      cleanup, render, by, code: () => by("id", `source-${item.requirementId}`), toggle: () => by("className", "report-source-toggle"),
      openLayout: open => by("className", "report-reading-layout").onToggle({ currentTarget: { open } }),
    };
  }
  const desktop = panel(items[0]);
  const narrow = panel(items[1], true);
  try {
    assert.equal(desktop.toggle()["aria-expanded"], true);
    assert.equal(desktop.code().hidden, false);
    assert.equal(narrow.code().hidden, true);
    desktop.toggle().onClick();
    assert.equal(desktop.code().hidden, true);
    desktop.openLayout(true);
    assert.equal(desktop.render().props["data-pane-preset"], "44-56");
    assert.equal(desktop.code().hidden, false);
    assert.equal(desktop.toggle(), undefined);
    assert.equal(desktop.by("aria-orientation", "vertical").tabIndex, 0);
    desktop.by("data-preset-option", "100-0").onClick();
    assert.equal(desktop.render().props["data-pane-preset"], "100-0");
    assert.equal(desktop.toggle(), undefined);
    desktop.openLayout(false);
    assert.equal(desktop.code().hidden, true);

    window.location.hash = "#rule-source-tests-2";
    window.dispatchEvent(new Event("hashchange"));
    assert.equal(narrow.code().hidden, false);
    assert.equal(desktop.code().hidden, true);
    narrow.openLayout(true);
    assert.equal(narrow.render().props["data-continuous"], true);
    narrow.by("data-mobile-tab", "source").onClick({ currentTarget: null });
    assert.equal(narrow.render().props["data-mobile-pane"], "source");
    assert.equal(narrow.toggle(), undefined);
    narrow.by("data-mobile-tab", "report").onClick({ currentTarget: null });
    assert.equal(narrow.render().props["data-mobile-pane"], "report");
  } finally {
    desktop.cleanup();
    narrow.cleanup();
  }
});

test("readable AI links keep the saved narrative and never map cross-item history to another source",()=>{
 const item={...items[0],skill:"FastAPI",aiStatus:"validated",aiExplanation:"R1-E1包含接口实现。",aiInformationGap:null,aiSuggestion:null,aiCitationIds:["R1-E1"],evidenceList:[{citationId:"R1-E1",filePath:"app.py",lineStart:12,lineEnd:20,snippet:"return items",contextComplete:true}]};
 const report={analysisMode:"ai_evidence",aiFallbackUsed:false,evidenceContextVersion:"source-context-v3",materials:[],items:[item]};
 const before=JSON.stringify(report);
 const rendered=renderToStaticMarkup(React.createElement(AiExplanation,{report,item}));
 assert.match(rendered,/app.py · 12–20行/);assert.match(rendered,/#citation-R1-E1/);assert.match(rendered,/包含接口实现/);
 assert.equal((rendered.match(/href="#citation-R1-E1"/g)??[]).length,1);
 const extra={...item,aiCitationIds:["R1-E1","R1-E2"],evidenceList:[...item.evidenceList,{citationId:"R1-E2",filePath:"test.py",lineStart:3,lineEnd:5,snippet:"assert result",contextComplete:true}]};
 const extraHtml=renderToStaticMarkup(React.createElement(AiExplanation,{report,item:extra}));
 assert.equal((extraHtml.match(/href="#citation-R1-E1"/g)??[]).length,1);
 assert.match(extraHtml,/其他解释来源/);assert.match(extraHtml,/#citation-R1-E2/);
 const invalid={...item,aiExplanation:"R2-E1包含接口实现。"};
 const rejected=renderToStaticMarkup(React.createElement(AiExplanation,{report,item:invalid}));
 assert.match(rejected,/未与本项来源对齐/);assert.match(rejected,/R2-E1包含接口实现/);assert.doesNotMatch(rejected,/href="#citation-R2-E1"/);
 assert.match(rejected,/请核对本项固定来源/);
 assert.doesNotMatch(rejected,/下方固定来源/);
 assert.equal(JSON.stringify(report),before);
});

test("the partial-AI disclosure offers exact links to every unsent source, with the remainder collapsed", () => {
  const cited = { citationId: "R1-E1", filePath: "app.py", lineStart: 1, lineEnd: 1, snippet: "return response" };
  for (const count of [0, 1, 3, 5]) {
    const item = { ...items[0], aiStatus: "validated", aiExplanation: "R1-E1含接口实现。", aiCitationIds: [cited.citationId],
      evidenceList: [cited, ...Array.from({ length: count }, (_, i) => ({ ...cited, citationId: null, filePath: `unsent-${i}.py` }))] };
    const report = { analysisMode: "ai_evidence", aiFallbackUsed: false, materials: [], items: [item] };
    const html = renderToStaticMarkup(React.createElement(AiExplanation, { report, item }));
    assert.equal(html.includes("本次 AI 只分析了部分来源"), count > 0);
    if (count) assert.match(html, /本次 AI 只分析了部分来源[\s\S]*含接口实现/);
    assert.equal((html.match(/href="#rule-source-/g) ?? []).length, count);
    if (count > 3) assert.match(html, /<details><summary[^>]*>查看其余 2 条未分析来源<\/summary>.*unsent-4\.py/);
    else assert.doesNotMatch(html, /查看其余/);
  }
});

test("a legacy scope limit precedes the saved explanation without inventing source links", () => {
  const item = { ...items[0], aiStatus: "validated", aiExplanation: "保留的解释。", aiCitationIds: [],
    aiInformationGap: "规则层保存了未发送证据", evidenceList: [] };
  const report = { analysisMode: "ai_evidence", aiFallbackUsed: false, materials: [], items: [item] };
  const html = renderToStaticMarkup(React.createElement(AiExplanation, {report,item}));
  assert.match(html, /旧记录仅保存了分析范围提示[\s\S]*保留的解释/);
  assert.doesNotMatch(html, /href="#rule-source-|本次 AI 只分析了部分来源/);
});

test("adopted sources use the fixed version or relative path for collisions, including a sent source the AI did not cite", () => {
  const cited = { citationId: "R1-E1", projectVersionId: "v1", filePath: "v1/src/check.py", lineStart: 4, lineEnd: 4, snippet: "return value" };
  const item = { ...items[0], aiStatus: "validated", aiExplanation: "R1-E1 固定依据。", aiCitationIds: ["R1-E1"],
    evidenceList: [cited, { ...cited, citationId:null, projectVersionId:"v2", filePath:"v2/src/check.py" },
      { ...cited, citationId:"R1-E2", filePath:"v1/tests/check.py" }] };
  const report = { analysisMode: "ai_evidence", aiFallbackUsed: false, materials: [
    { kind:"project", id:"v1", title:"项目", versionNumber:1 },
    { kind:"project", id:"v2", title:"项目", versionNumber:2 },
  ], items: [item] };
  const html = renderToStaticMarkup(React.createElement(AiExplanation, { report, item }));
  assert.match(html, /href="#citation-R1-E1"[^>]*>src\/check\.py · 项目 · 第 1 版 · 4–4行/);
  assert.match(html, /href="#rule-source-implementation-2"[^>]*>check\.py · 项目 · 第 2 版 · 4–4行/);
  assert.match(html, /aria-label="其他来源"[^>]*><a href="#citation-R1-E2"[^>]*>tests\/check\.py · 项目 · 第 1 版 · 4–4行/);
  const invalid = { ...item, aiExplanation: "R2-E9 不属于本项。" };
  const sources = renderToStaticMarkup(React.createElement(SourcePanel, { report, item:invalid }));
  assert.match(sources, /href="#rule-source-implementation-2"/);
  assert.match(sources, /href="#citation-R1-E2"/);
});

test("initial selection preserves the existing evidence priority without sorting the saved report", () => {
  const before = JSON.stringify(items);
  assert.equal(helpers.initialReportRequirement(items), "tests");
  assert.equal(helpers.initialReportRequirement([items[0]]), "implementation");
  assert.equal(helpers.initialReportRequirement([]), null);
  assert.equal(JSON.stringify(items), before);
});

test("saved citation and rule-source identities resolve exactly across same-name files and versions", () => {
  for (const [anchor, expected] of [
    ["requirement-implementation", "implementation"], ["growth-tests", "tests"], ["supplement-tests", "tests"],
    ["citation-saved-alpha", "implementation"], ["citation-saved-beta", "tests"],
    ["rule-source-tests-2", "tests"], ["citation-R2-E999", null],
    ["growth-tests?other=1", null], ["rule-source-tests-1", null],
  ]) assert.equal(helpers.requirementForReportAnchor(items, anchor), expected, anchor);
  assert.equal(helpers.reportEntryRequirement(items, "#citation-saved%2Dbeta"), "tests");
  assert.equal(helpers.reportEntryRequirement(items, "#%broken"), null);
});

test("enterprise reply entry selects its saved requirement and never overrides a known citation", () => {
  assert.equal(helpers.reportEntryRequirement(items, "", "?enterpriseReply=run"), "run");
  assert.equal(helpers.reportEntryRequirement(items, "#report-matching", "?enterpriseReply=run"), null);
  assert.equal(helpers.reportEntryRequirement(items, "#report-matching", "?requirement=run"), "run");
  assert.equal(helpers.reportEntryRequirement(items, "#report-supplement", "?requirement=run&enterpriseReply=tests"), "run");
  assert.equal(helpers.reportEntryRequirement(items, "#citation-saved-alpha", "?requirement=run"), "implementation");
  assert.equal(helpers.reportEntryRequirement(items, "#report-matching", "?requirement=unknown&enterpriseReply=run"), null);
  assert.equal(helpers.reportEntryRequirement(items, "#report-matching", "?requirement=&enterpriseReply=run"), null);
  assert.equal(helpers.reportEntryRequirement(items, "#citation-saved-alpha", "?enterpriseReply=run"), "implementation");
  assert.equal(helpers.reportEntryRequirement(items, "", "?enterpriseReply=unknown"), null);
});

test("real reader SSR keeps every article and draft mounted, with one visible selected panel", () => {
  const html = renderToStaticMarkup(React.createElement(Reader, { items }, articles));
  for (const item of items) {
    if (item.verdict !== "supported") assert.ok(html.includes(`href="#requirement-${item.requirementId}"`));
    assert.ok(html.includes(`id="requirement-${item.requirementId}"`));
    assert.ok(html.includes(`未保存草稿 ${item.requirementId}`));
  }
  assert.equal((html.match(/aria-current="true"/g) ?? []).length, 1);
  assert.equal((html.match(/<div hidden="">/g) ?? []).length, 2);
  assert.ok(!html.includes("正在查看") && !html.includes("当前筛选"));
  // The chip index replaced the old rail + prev/next pair; it must list every requirement as a link.
  assert.equal((html.match(/class="report-index-chip"/g) ?? []).length, items.length);
});

test("applicant reader lifts rows 3px and lets both desktop columns set the paper height", () => {
  const pathToCss = path.join(SRC, "components/ReportDetail.module.css");
  const css = parse(readFileSync(pathToCss, "utf8"), { from: pathToCss });
  const declarations = (node, selector) => {
    const values = new Map();
    node.walkRules(rule => {
      if (rule.selector.includes(selector)) rule.walkDecls(({ prop, value }) => values.set(prop, value));
    });
    return values;
  };
  const hover = css.nodes.find(node => node.type === "atrule" && node.params === "(any-hover: hover) and (any-pointer: fine)" && declarations(node, ".report-accordion-surface").has("transform"));
  const hovered = declarations(hover, '.report-accordion-list:not([data-source-locked="true"]) > .report-accordion-item[data-expanded="false"]:is(:hover');
  assert.equal(hovered.get("transform"), "translateY(-3px)");
  assert.equal(hovered.get("box-shadow"), "var(--surface-hover-shadow)");
  const tokens = parse(readFileSync(path.join(SRC, "app/styles/tokens.css"), "utf8"));
  assert.equal(list.comma(declarations(tokens, ":root").get("--surface-hover-shadow")).length, 2);
  const expanded = css.nodes.find(node => node.type === "rule" && node.selector.includes('[data-expanded="true"] .report-accordion-surface'));
  assert.equal(expanded.nodes.find(node => node.prop === "transform").value, "translateY(-3px)");
  assert.equal(expanded.nodes.find(node => node.prop === "border-color").value, "var(--brand-border)");
  assert.equal(expanded.nodes.find(node => node.prop === "box-shadow").value, "var(--requirement-expanded-shadow)");
  assert.equal(list.comma(declarations(css, ".report-accordion-item").get("--requirement-expanded-shadow")).length, 2);
  const body = css.nodes.find(node => node.type === "rule" && node.selector === ".workspace :global(.report-accordion-body)");
  assert.match(body.nodes.find(node => node.prop === "transition").value, /grid-template-rows var\(--requirement-disclosure-duration\)[\s\S]*opacity var\(--requirement-disclosure-duration\)/);
  assert.equal(body.nodes.find(node => node.prop === "grid-template-rows").value, "0fr");
  assert.equal(declarations(css, '.report-accordion-body[data-expanded="true"]').get("grid-template-rows"), "1fr");
  assert.equal(declarations(css, ".report-accordion-content").get("overflow"), "clip");
  const railHover = css.nodes.find(node => node.type === "atrule" && node.params === "(hover: hover)");
  assert.equal(declarations(railHover, ".report-rail-card:hover").get("transform"), "translateY(-2px)");
  assert.equal(declarations(railHover, ".report-rail-card:hover").get("box-shadow"), "var(--surface-hover-shadow)");
  const desktop = css.nodes.find(node => node.type === "atrule" && node.params === "(min-width: 56rem)");
  const columns = declarations(desktop, ".report-reading-desk:has(> .report-accordion)");
  assert.equal(columns.get("grid-template-areas"), '"requirements rail"');
  assert.equal(columns.get("align-items"), "start");
  assert.equal(declarations(desktop, ".report-accordion)").get("grid-area"), "requirements");
  assert.equal(declarations(desktop, ".report-comparison-disclosure").get("grid-column"), "1 / -1");
  const rail = declarations(desktop, ".report-overview-band");
  assert.equal(rail.get("position"), "sticky");
  assert.equal(rail.get("grid-area"), "rail");
  assert.match(rail.get("top"), /--report-sticky-offset/);
  assert.equal(declarations(css, ".report-accordion-surface").get("background"), "var(--paper-bg)");
  assert.equal(declarations(css, ".report-accordion-list)").get("gap"), ".5rem");
  const trigger = declarations(css, ".report-accordion-trigger");
  assert.match(trigger.get("grid-template-columns"), /minmax\(5\.5rem, max-content\) \.625rem$/);
  assert.equal(declarations(css, ".report-accordion-status").get("grid-area"), "1 / 3");
  assert.equal(declarations(css, ".report-accordion-hint").get("grid-area"), "1 / 3");
  for (const node of [".report-accordion)", ".report-overview-band", ".report-rail-card"]) {
    const styles = declarations(css, node);
    assert.ok(!["absolute", "fixed"].includes(styles.get("position")));
    assert.ok(!styles.has("height"));
  }
  const reduced = css.nodes.find(node => node.type === "atrule" && node.params === "(prefers-reduced-motion: reduce)" &&
    declarations(node, ".report-accordion-body").has("transition"));
  assert.equal(declarations(reduced, ".report-accordion-surface").get("transform"), "none");
  assert.equal(declarations(reduced, ".report-accordion-body").get("transition"), "none");
  assert.equal(declarations(reduced, ".report-accordion-hint").get("transition"), "none");
});

test("applicant report uses one accordion and retains filtered links in the saved facts table", () => {
  const render = (filter, selectedRequirementId) => renderToStaticMarkup(React.createElement(Reader, {
    items, filter, selectedRequirementId,
    overview: React.createElement(Heatmap, { items, filter, selectedRequirementId }),
  }, articles));
  const html = render("supported", "implementation");
  const [index, side] = html.split("</ol>");
  const rows = index.split('<li class="report-accordion-item"').slice(1);
  assert.equal(rows.length, items.length);
  for (const [i, row] of rows.entries()) {
    const id = items[i].requirementId;
    assert.ok(row.includes('aria-controls="report-accordion-body-' + id + '"'));
    assert.ok(row.includes('<article id="requirement-' + id + '"'));
    assert.equal(row.match(/<article /g)?.length, 1);
    assert.match(row, /report-accordion-chevron.*report-accordion-body.*<article /s);
  }
  assert.equal((index.match(/class="report-accordion-body" data-expanded="false" inert=""/g) ?? []).length, 2);
  assert.doesNotMatch(side, /<article/);
  assert.match(side, /class="report-radar-chart"/);
  assert.doesNotMatch(html, /report-status-counts|report-overview-details|report-radar-disclosure/);
  assert.doesNotMatch(html, /report-index-chip|report-requirement-links/);
  assert.match(html, /class="report-accordion-trigger" aria-expanded="true" aria-controls="report-accordion-body-implementation"/);
  assert.equal((html.match(/class="report-accordion-item" hidden=""/g) ?? []).length, 2);
  assert.match(html, /<details class="report-requirement-facts">.*<table .*href="#requirement-implementation"/s);
  assert.match(html, /class="report-radar-facts-link" href="#requirement-implementation"/);
  assert.doesNotMatch(html, /class="report-radar-facts-link" href="#requirement-tests"/);
  assert.match(html, /id="requirement-tests"/);
  const empty = render("other", null);
  assert.match(empty, /查看全部要求/);
  assert.doesNotMatch(empty, /class="report-radar-facts-link"/);
});

const elementNodes = node => React.isValidElement(node) ? [node, ...React.Children.toArray(node.props.children).flatMap(elementNodes)] : [];
const byClass = (tree, name) => elementNodes(tree).find(node => node.props.className === name);

// Drive the same parent, dialog, source disclosure, and radar handlers used
// by the page. The synthetic commit queue models React state, not pointer hit testing.
async function mountApplicantReport(t, suffix = "") {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const original = { window: globalThis.window, document: globalThis.document };
  const history = [];
  const url = new URL(`https://test.invalid/reports/report${suffix}`);
  let previousUrl = "";
  const report = { id: "report", jobId: "job", analysisMode: "rules", actionPlan: [],
    materials: ["project-v1", "project-v2"].map((id, index) => ({ id, kind: "project", title: "项目", versionNumber: index + 1 })),
    items: items.map(item => ({ ...item, evidenceList: item.evidenceList.map(source => ({
      filePath: "service.py", snippet: "saved", projectFileId: "saved-file-" + item.requirementId, lineStart: 2, lineEnd: 2, ...source,
    })) })),
  };
  const window = Object.assign(new EventTarget(), {
    location: url,
    history: {
      pushState(_state, _title, next) { previousUrl = url.href; url.href = new URL(next, url).href; history.push(url.href); },
      replaceState(_state, _title, next) { url.href = new URL(next, url).href; },
    },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  });
  Object.assign(globalThis, { window, document: { getElementById: () => null } });

  const scopes = [];
  const makeScope = () => {
    const scope = { slots: [], id: `fixture-${scopes.length}` };
    scopes.push(scope);
    return scope;
  };
  let scope, cursor, effects, dirty;
  const dependenciesChanged = (slot, deps) => !slot || !deps || deps.some((dep, i) => !Object.is(dep, slot.deps[i]));
  const memoValue = (makeValue, deps) => {
    const index = cursor++;
    if (dependenciesChanged(scope.slots[index], deps)) scope.slots[index] = { deps, value: makeValue() };
    return scope.slots[index].value;
  };
  const queueEffect = (run, deps) => {
    const slots = scope.slots;
    const index = cursor++;
    const previous = slots[index];
    if (dependenciesChanged(previous, deps)) effects.push(() => {
      previous?.cleanup?.();
      slots[index] = { deps, cleanup: run() };
    });
  };
  function stateSlot(initial) {
    const slot = memoValue(() => ({ value: typeof initial === "function" ? initial() : initial }), []);
    return [slot.value, update => {
      const value = typeof update === "function" ? update(slot.value) : update;
      dirty ||= !Object.is(slot.value, value);
      slot.value = value;
    }];
  }
  const react = {
    ...React, useMemo: memoValue, useEffect: queueEffect, useLayoutEffect: queueEffect,
    useCallback: (callback, deps) => memoValue(() => callback, deps),
    useRef: current => memoValue(() => ({ current }), []),
    useId: () => scope.id,
    useContext: () => scope.context,
    useState: stateSlot,
  };
  const render = (element, frame, context = null) => {
    scope = frame;
    scope.context = context;
    cursor = 0;
    effects = [];
    const tree = element.type(element.props);
    for (const run of effects) run();
    return tree;
  };
  t.after(() => {
    for (const { slots } of scopes) for (const slot of slots) slot.cleanup?.();
    Object.assign(globalThis, original);
  });

  const modules = {
    react, "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: "a" }, "next/navigation": { useSearchParams: () => url.searchParams },
    "@/lib/api/client": { api: { getReport: async () => report }, errorMessage: error => error.message },
    "@/lib/demo-display-identity.js": await load("lib/demo-display-identity.js"),
    "@/lib/evidence-anchor": await load("lib/evidence-anchor.ts"),
    "@/lib/evidence-workspace": evidenceWorkspace, "@/lib/report-reader": helpers, "@/lib/report-workspace": workspace,
    "@/lib/matching-funnel": { matchedReport: () => {} },
    "@/lib/report-review-session": await load("lib/report-review-session.ts"),
    "@/lib/report-navigation": await load("lib/report-navigation.ts"),
    "@/lib/report-timestamp": await load("lib/report-timestamp.ts"),
    "@/lib/applicant-guidance": guidance,
    "@/lib/report-follow-up": await load("lib/report-follow-up.ts"), "@/lib/source-label": await load("lib/source-label.ts"),
    "@/lib/source-limits": await load("lib/source-limits.ts"),
    "@/lib/applicant-brief": await load("lib/applicant-brief.ts"),
    "@/lib/material-report-link": await load("lib/material-report-link.ts"),
    "@/lib/skill-radar": radarLabels, "@/lib/support-index.js": await load("lib/support-index.js"),
    "./AuthProvider": { useAuth: () => ({ user: { id: "owner", role: "student" } }) },
    "./RequirementSupplement": { RequirementSupplementTarget: () => null },
    "./ReportDetail.module.css": {}, "./ReportRequirementReading.module.css": {},
  };
  for (const name of ["AccessGate", "ReportSupplementUpload", "EvidenceLink", "McpAccessPanel", "PracticeEntry", "ProjectFileReader", "ReportAgentEvidence",
    "ReportAiExplanation", "ReportCareerAdvice", "ReportComparisonPanel", "ReportEvidenceTimeline", "ReportPaperHeader", "ReportSections", "ReportSourcePanel"]) {
    modules[`./${name}`] = { __esModule: true, default: () => null };
  }
  modules["./ApplicationSubmit"] = { useReportDelivery: () => ({}), ReportAuthorization: () => null };
  for (const name of ["ReportScope", "ReportRequirementReader", "ReportEvidenceWorkspace", "ReportRequirementReading", "ReportRequirementHeatmap", "ReportDetail"]) {
    const source = readFileSync(path.join(SRC, "components", `${name}.tsx`), "utf8");
    const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
    const mod = { exports: {} };
    new Function("require", "module", "exports", code)(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
    modules[`./${name}`] = mod.exports;
  }
  const { default: Detail } = modules["./ReportDetail"];
  const { default: RequirementReading } = modules["./ReportRequirementReading"];
  const { default: Radar } = modules["./ReportRequirementHeatmap"];
  const { default: EvidenceWorkspace, RequirementActionPanel } = modules["./ReportEvidenceWorkspace"];
  const { RequirementAccordionContext } = modules["./ReportRequirementReader"];
  const shell = Detail({ id: report.id }).props.children;
  const shellScope = makeScope(), readerScope = makeScope(), radarScope = makeScope();
  const panelScopes = items.map(makeScope);
  const materialLinks = [];
  let accordion, radar, panels, materials;
  const rows = () => elementNodes(accordion).filter(node => node.type === "li" && node.props.children?.props.className === "job-requirement");
  const trigger = index => rows().find(node => node.key?.endsWith(items[index].requirementId))?.props.children;
  const dialog = () => elementNodes(accordion).find(node => node.props.onDismiss);
  const dialogScope = makeScope();
  const body = index => React.Children.toArray(dialog().props.children)[index];
  function commit() {
    for (let i = 0; i < 10; i++) {
      dirty = false;
      const page = render(shell, shellScope);
      const matching = page.props.children?.props?.sections.find(section => section.id === "report-matching");
      if (!matching) return; // The mocked report read hasn't finished yet.
      materials = page.props.children.props.sections.find(section => section.id === "report-materials");
      const evidence = elementNodes(matching.content).find(node => node.type === EvidenceWorkspace);
      accordion = render(evidence.type(evidence.props), readerScope);
      radar = render(elementNodes(evidence.props.overview).find(node => node.type === Radar), radarScope);
      panels = items.map((row, index) => {
        const provider = elementNodes(body(index)).find(node => node.type === RequirementAccordionContext.Provider);
        const article = elementNodes(provider).find(node => node.type === RequirementReading);
        const reading = article.type(article.props);
        const action = elementNodes(reading).find(node => node.type === RequirementActionPanel);
        const links = action.props.sourceLinks;
        if (typeof links?.type === "function") materialLinks[index] = elementNodes(links.type(links.props))
          .find(node => node.type === "a" && node.props.href.startsWith("#report-materials/"));
        return render(action, panelScopes[index], provider.props.value);
      });
      if (!dirty) return;
    }
    assert.fail("report state did not settle");
  }
  commit();
  await new Promise(setImmediate);
  commit();
  const source = index => byClass(panels[index], "report-source-toggle");
  return {
    history, trigger, body, source, url,
    anchor: () => dialog().props.anchor,
    openMaterial(index, overrides = {}) {
      let prevented = false;
      materialLinks[index].props.onClick({button: 0, preventDefault() { prevented = true; }, ...overrides});
      commit();
      return prevented;
    },
    backFromMaterial() {
      url.href = previousUrl;
      window.dispatchEvent(new Event("popstate")); commit();
      window.dispatchEvent(new Event("hashchange")); commit();
    },
    readers: anchor => elementNodes(anchor ? materials.renderSource(anchor) : materials.content)
      .filter(node => node.type === modules["./ProjectFileReader"].default).map(node => node.props),
    hash(value) { url.hash = value; window.dispatchEvent(new Event("hashchange")); commit(); },
    visible: () => items.filter((_, index) => trigger(index)).map(item => item.requirementId),
    activeFilter: () => elementNodes(accordion).find(node => node.props["aria-pressed"] && node.props["data-status"])?.props["data-status"],
    activeAxes: () => elementNodes(radar).filter(node => node.props.className === "report-radar-link").map(node => node.props.href),
    mutedAxes: () => elementNodes(radar).filter(node => node.props.className === "report-radar-muted"),
    counts: () => elementNodes(byClass(accordion, "job-counts")).find(node => node.props.role === "status").props.children,
    factCount: () => elementNodes(radar).filter(node => node.props.className === "report-radar-facts-link").length,
    dismiss() { dialog().props.onDismiss(); commit(); },
    escape() {
      let prevented = false;
      render(dialog(), dialogScope).props.onCancel({ preventDefault() { prevented = true; } });
      commit();
      return prevented;
    },
    filter(key) {
      elementNodes(accordion).find(node => node.props["data-status"] === key).props.onClick();
      commit();
    },
    expanded: () => items.flatMap((item, index) => body(index).props.hidden ? [] : [item.requirementId]),
    click(index, detail = 1) { trigger(index).props.onClick({ detail }); commit(); },
    hover(index) { trigger(index).props.onPointerEnter(); commit(); },
    leave(index) { trigger(index).props.onPointerLeave(); commit(); },
    axis(index) { return elementNodes(radar).filter(node => node.props.className === "report-radar-link")[index]; },
    focusAxis(index) { this.axis(index).props.onFocus(); commit(); },
    toggleSource(index) { source(index).props.onClick(); commit(); },
    openReadingLayout(index) {
      byClass(panels[index], "report-reading-layout").props.onToggle({ currentTarget: { open: true } });
      commit();
    },
    splitter(index) { return elementNodes(panels[index]).find(node => node.type === "hr"); },
    pressSplitter(index, key) {
      let prevented = false;
      this.splitter(index).props.onKeyDown({ key, preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      commit();
    },
    chooseRadar(id) {
      const axis = elementNodes(radar).find(node => node.props.className === "report-radar-link" && node.props.href === `#requirement-${id}`);
      let prevented = false;
      axis.props.onClick({ button: 0, preventDefault() { prevented = true; } });
      assert.equal(prevented, true);
      commit();
    },
  };
}

test("the full row and radar highlight each other without activating the dialog or editing history", async t => {
  const f = await mountApplicantReport(t);
  assert.deepEqual(f.expanded(), []);
  assert.equal(f.body(0).props.hidden, true);
  assert.equal(f.trigger(0).type, "button");
  assert.equal(f.trigger(0).props["aria-haspopup"], "dialog");
  f.hover(0);
  assert.equal(f.axis(0).props["data-highlight"], true);
  f.leave(0);
  assert.equal(f.axis(0).props["data-highlight"], undefined);
  f.focusAxis(1);
  assert.equal(f.trigger(1).props["data-highlight"], true);
  assert.deepEqual(f.expanded(), []);
  assert.deepEqual(f.history, []);
  f.click(1, 0);
  assert.deepEqual(f.expanded(), ["tests"]);
  assert.equal(f.body(1).props.hidden, false);
  f.dismiss();
  assert.deepEqual(f.expanded(), []);
  f.chooseRadar("tests");
  assert.deepEqual(f.expanded(), ["tests"]);
});

test("pointer movement cannot replace a selected article, its open source or its keyboard focus", async t => {
  const f = await mountApplicantReport(t);
  f.click(0);
  f.toggleSource(0);
  const fileLink = {};
  document.activeElement = fileLink;
  const history = [...f.history];
  f.hover(1);
  assert.equal(document.activeElement, fileLink);
  assert.deepEqual(f.expanded(), ["implementation"]);
  assert.equal(f.source(0).props["aria-expanded"], true);
  assert.equal(f.source(0).props.children, "收起代码原文");
  assert.deepEqual(f.history, history);
  f.dismiss();
  f.click(1);
  assert.equal(f.source(0).props["aria-expanded"], false);
  assert.deepEqual(f.expanded(), ["tests"]);
});

test("a material shortcut mounts only the original file reader and preserves the selected requirement, without inline code", async t => {
  const f = await mountApplicantReport(t);
  f.click(0);
  f.dismiss();
  f.click(1);
  const anchor = "report-materials/tests/1";
  f.hash("#" + anchor);
  assert.deepEqual(f.readers(anchor), [{ id: "project-v2", initialFileId: "saved-file-tests", initialLineStart: 2, initialLineEnd: 2, inReport: true }]);
  assert.deepEqual(f.readers("report-materials/tests/2"), []);
  assert.deepEqual(f.readers("report-materials/tests/3"), []);
  assert.equal(f.source(1).props["aria-expanded"], false);
  for (const back of ["", "#report-matching"]) {
    f.hash("#" + anchor);
    f.hash(back);
    assert.deepEqual(f.expanded(), ["tests"]);
    assert.equal(f.source(1).props["aria-expanded"], false);
  }
  f.hash("#report-materials");
  assert.deepEqual(f.readers().map(reader => reader.id), ["project-v1", "project-v2"]);
});

for (const initiallyOpen of [false, true]) {
  test(`material back preserves the actual code disclosure after arriving by citation (open=${initiallyOpen})`, async t => {
    const f = await mountApplicantReport(t, "?filter=supported&from=skills#citation-saved-alpha");
    assert.equal(f.source(0).props["aria-expanded"], true);
    if (!initiallyOpen) f.toggleSource(0);
    const before = f.url.href;
    for (const modifiers of [{ctrlKey:true}, {metaKey:true}, {shiftKey:true}, {altKey:true}, {button:1}]) {
      assert.equal(f.openMaterial(0, modifiers), false);
      assert.equal(f.url.href, before);
    }
    assert.equal(f.openMaterial(0), true);
    assert.equal(f.url.hash, "#report-materials/implementation/1");
    f.backFromMaterial();
    assert.equal(f.url.hash, "");
    assert.equal(f.url.searchParams.get("from"), "skills");
    assert.equal(f.url.searchParams.get("filter"), "supported");
    assert.equal(f.url.searchParams.get("requirement"), "implementation");
    assert.deepEqual(f.expanded(), ["implementation"]);
    assert.equal(f.source(0).props["aria-expanded"], initiallyOpen);
    f.hash("#citation-saved-alpha");
    assert.equal(f.source(0).props["aria-expanded"], true);
  });
}

test("material navigation records the selected row before leaving a closed older citation", async t => {
  const f = await mountApplicantReport(t);
  f.click(0);
  f.hash("#citation-saved-alpha");
  f.toggleSource(0);
  f.dismiss();
  f.click(1);
  assert.deepEqual(f.expanded(), ["tests"]);
  const entries = f.history.length;
  assert.equal(f.openMaterial(1), true);
  assert.equal(f.history.length, entries + 1);
  assert.equal(f.url.hash, "#report-materials/tests/1");
  assert.equal(f.anchor(), "report-materials/tests/1");
  f.backFromMaterial();
  assert.deepEqual(f.expanded(), ["tests"]);
  assert.equal(f.url.searchParams.get("requirement"), "tests");
  assert.equal(f.source(0).props["aria-expanded"], false);
  assert.equal(f.source(1).props["aria-expanded"], false);
  f.openMaterial(1);
  f.hash("#report-matching");
  assert.equal(f.anchor(), "report-matching");
  assert.deepEqual(f.expanded(), ["tests"]);
  assert.equal(f.source(0).props["aria-expanded"], false);
});

test("material version and comparison anchors retain the selected requirement and open source", async t => {
  const f = await mountApplicantReport(t);
  f.click(0);
  f.dismiss();
  f.click(1);
  f.toggleSource(1);
  for (const hash of ["#report-material-versions", "#report-comparison"]) {
    f.hash(hash);
    assert.deepEqual(f.expanded(), ["tests"]);
    assert.equal(f.source(1).props["aria-expanded"], true);
  }
});

test("exact citation and radar both select the right article and reset unrelated source disclosure", async t => {
  const f = await mountApplicantReport(t, "?requirement=run#citation-saved-alpha");
  assert.deepEqual(f.expanded(), ["implementation"]);
  assert.equal(f.source(0).props["aria-expanded"], true);
  f.hover(1);
  assert.deepEqual(f.expanded(), ["implementation"]);
  f.dismiss();
  f.chooseRadar("tests");
  assert.deepEqual(f.expanded(), ["tests"]);
  assert.equal(f.source(0).props["aria-expanded"], false);
});

test("filter keeps all radar positions but only the included requirements are links and counted", async t => {
  const f = await mountApplicantReport(t);
  assert.equal(f.activeAxes().length, 3);
  f.filter("gaps");
  assert.deepEqual(f.visible(), ["tests", "run"]);
  assert.deepEqual(f.activeAxes(), ["#requirement-tests", "#requirement-run"]);
  assert.equal(f.mutedAxes().length, 1);
  const muted = f.mutedAxes()[0];
  assert.equal(muted.type, "g");
  assert.equal(muted.props.onClick, undefined);
  assert.equal(muted.props.onFocus, undefined);
  assert.equal(muted.props.tabIndex, undefined);
  assert.equal(muted.props.href, undefined);
  assert.doesNotMatch(f.counts(), /有依据/);
  assert.equal(f.factCount(), 2);
  f.chooseRadar("tests");
  assert.deepEqual(f.expanded(), ["tests"]);
  f.dismiss();
  assert.deepEqual(f.visible(), ["tests", "run"]);
  assert.equal(f.url.searchParams.get("filter"), "gaps");
  f.filter("all");
  assert.equal(f.activeAxes().length, 3);
  assert.equal(f.mutedAxes().length, 0);
  assert.match(f.counts(), /1 项有依据/);
});

test("refresh and Escape preserve the original filter for excluded and included skills", async t => {
  const f = await mountApplicantReport(t, "?filter=gaps&requirement=implementation");
  assert.equal(f.activeFilter(), "gaps");
  assert.deepEqual(f.expanded(), ["implementation"]);
  assert.equal(f.escape(), true);
  assert.deepEqual(f.expanded(), []);
  assert.deepEqual(f.visible(), ["tests", "run"]);
  f.chooseRadar("tests");
  assert.deepEqual(f.expanded(), ["tests"]);
  assert.equal(f.escape(), true);
  assert.deepEqual(f.expanded(), []);
  assert.deepEqual(f.visible(), ["tests", "run"]);
});

test("an empty filter leaves no clickable radar axes until a filter switch", async t => {
  const f = await mountApplicantReport(t, "?filter=other");
  assert.deepEqual(f.activeAxes(), []);
  assert.equal(f.mutedAxes().length, 3);
  assert.equal(f.counts(), "0 项");
  assert.equal(f.factCount(), 0);
  assert.deepEqual(f.visible(), []);
  f.filter("gaps");
  assert.deepEqual(f.visible(), ["tests", "run"]);
  assert.deepEqual(f.expanded(), []);
  assert.equal(f.activeFilter(), "gaps");
});

test("the report splitter exposes the complete keyboard range and clamps at both ends", async t => {
  const f = await mountApplicantReport(t);
  f.click(0);
  f.hash("#citation-saved-alpha");
  f.openReadingLayout(0);
  assert.equal(f.splitter(0).props["aria-valuenow"], 44);
  for (const [key, width] of [["ArrowLeft", 39], ["ArrowLeft", 34], ["ArrowLeft", 30], ["ArrowLeft", 30],
    ["End", 70], ["ArrowRight", 70], ["ArrowLeft", 65], ["Home", 30], ["ArrowRight", 35]]) {
    f.pressSplitter(0, key);
    assert.equal(f.splitter(0).props["aria-valuenow"], width);
  }
});

test("a single supported pytest axis draws a non-interactive spoke and halo at its saved score", () => {
  const axes = Array.from({ length: 5 }, (_, i) => ({
    ...items[0], requirementId: "axis-" + i, formulaVersion: "evidence-v4", finalScore: null,
    verdict: "not_evaluated", requirementTitle: "要求 " + i,
  }));
  Object.assign(axes[1], { requirementTitle: "自动化测试实现与断言", skill: "pytest", verdict: "supported", finalScore: 32.5 });
  const html = renderToStaticMarkup(React.createElement(Heatmap, { items: axes, selectedRequirementId: "axis-1" }));
  assert.doesNotMatch(html, /report-radar-(?:shape|fill|edge)/);
  assert.equal(html.match(/class="report-radar-vertex"/g)?.length, 1);
  const axis = html.split('<a class="report-radar-link"')[2].split("</a>")[0];
  assert.match(axis, /href="#requirement-axis-1" aria-current="true"/);
  assert.match(axis, /class="report-radar-isolated" aria-hidden="true" pointer-events="none"/);
  const [, x, y] = axis.match(/<line x1="208" y1="190" x2="([^"]+)" y2="([^"]+)" stroke="var\(--sem-verified-fg\)"/);
  assert.ok(Math.abs(Math.hypot(x - 208, y - 190) - 154 * 32.5 / 65) < 1e-8);
  const center = 'cx="' + x + '" cy="' + y + '"';
  assert.ok(axis.includes(center + ' r="13" fill="var(--sem-verified-fg)" fill-opacity="0.16"'));
  assert.ok(axis.includes(center + ' r="7"'));
  assert.match(axis, /style="fill:var\(--sem-verified-fg\)">pytest<\/text>/);
});

test("radar isolates each supported axis across zeros, respects wraparound and excludes partial or invalid scores", () => {
  const render = rows => renderToStaticMarkup(React.createElement(Heatmap, { items: rows.map(([verdict, finalScore, confirmationStatus], i) => ({
    ...items[0], requirementId: "axis-" + i, formulaVersion: "evidence-v4", verdict, finalScore, confirmationStatus,
  })) }));
  const zero = ["gap", 0], missing = ["not_evaluated", null], backed = ["supported", 43];
  assert.equal(render([]), "");
  assert.doesNotMatch(render(Array(5).fill(missing)), /report-radar-(?:vertex|shape|fill|edge|isolated)/);
  const separate = render([["verified", 31], zero, backed, zero, zero]);
  assert.equal(separate.match(/class="report-radar-isolated"/g)?.length, 2);
  assert.equal(separate.match(/class="report-radar-vertex"/g)?.length, 5);
  assert.doesNotMatch(separate, /report-radar-(?:shape|fill|edge)/);
  const adjacent = render([backed, missing, missing, missing, backed]);
  assert.doesNotMatch(adjacent, /report-radar-isolated/);
  assert.equal(adjacent.match(/class="report-radar-fill"/g)?.length, 1);
  const invalid = render([["partial", 20], missing, ["supported", 66], ["supported", 40, "rejected"], ["supported", 0]]);
  assert.doesNotMatch(invalid, /report-radar-(?:isolated|shape|fill|edge)/);
  assert.match(invalid, /--sem-verified-fg:var\(--conclusion-attention\)/);
});

test("report overview draws one asymmetric vertex per recorded measure, with no vertex for review-only axes", () => {
  const axes = [58, 48, 0, 55, 15].map((finalScore, index) => ({ ...items[0],
    requirementId: `axis-${index}`, requirementTitle: `要求 ${index + 1}`, formulaVersion: "evidence-v4", finalScore,
    verdict: ["supported", "supported", "gap", "supported", "claimed_only"][index],
  }));
  const render = () => renderToStaticMarkup(React.createElement(Heatmap, { items: axes }));
  const html = render();
  assert.doesNotMatch(html, /项材料里有依据/);
  assert.doesNotMatch(html, /report-radar-isolated/);
  assert.match(html, /<h2 id="report-radar-heading">证据概览<\/h2><\/header><svg class="report-radar-chart"/);
  assert.match(html, /点选技能查看依据。图中仅表示材料支持度/);
  assert.equal((html.match(/class="report-radar-axis"/g) ?? []).length, 5);
  assert.equal((html.match(/class="report-radar-vertex"/g) ?? []).length, 5);
  assert.match(html, /class="report-radar-vertex" data-kind="gap" cx="208" cy="190"/);
  const firstScoreY = Number(html.match(/class="report-radar-shape" points="208,([^ ]+) /)[1]);
  assert.ok(Math.abs((190 - firstScoreY) / 154 - 58 / 65) < 1e-10);
  const gradient = /<radialGradient id="([^"]+)" gradientUnits="userSpaceOnUse" cx="208" cy="190" r="154">/g;
  const paired = renderToStaticMarkup(React.createElement(React.Fragment, null,
    React.createElement(Heatmap, { items: axes }), React.createElement(Heatmap, { items: axes })));
  const fillIds = [...paired.matchAll(gradient)].map(([, id]) => id);
  assert.equal(new Set(fillIds).size, 2);
  for (const id of fillIds) assert.ok(paired.includes(`fill="url(#${id})"`));
  axes[3] = { ...axes[3], confirmationStatus: "rejected" };
  const partial = render();
  assert.doesNotMatch(partial, /class="report-radar-shape"/);
  assert.equal((partial.match(/class="report-radar-vertex"/g) ?? []).length, 4);
  const partialFill = [...partial.matchAll(gradient)][0][1];
  assert.ok(partial.includes(`Z" fill="url(#${partialFill})"`));
});

test("nine axes keep their own judgment and never plot unassessed or disputed measurements", () => {
  const values = ["supported", "partial", "gap", "claimed_only", "unsupported", "not_evaluated", "gap", "supported", "supported"]
    .map((verdict, index) => ({
      ...items[0], requirementId: "id-" + index, requirementTitle: "要求 " + index, verdict, finalScore: 32,
      confirmationStatus: index === 7 ? "rejected" : index === 8 ? "corrected" : "pending",
      evidenceList: index === 2 ? [] : items[0].evidenceList,
    }));
  const overview = React.createElement(Heatmap, { items: values, selectedRequirementId: "id-8" });
  const html = renderToStaticMarkup(React.createElement(Reader, { items: values, selectedRequirementId: "id-8", filter: "all", overview },
    values.map(entry => React.createElement("article", { key: entry.requirementId }, entry.requirementTitle))));
  assert.equal(html.match(/class="report-accordion-status">证据不足<\/span>/g)?.length, 2);
  assert.doesNotMatch(html, /未找到证据|report-status-counts/);
  for (const label of ["材料里有依据", "部分支持", "简历提过，项目佐证不足", "暂未自动识别", "尚未评估", "本人已驳回 · 需复核", "本人标记修正 · 需复核"]) {
    assert.ok(html.includes('class="report-accordion-status">' + label + '</span>'), label);
  }
  const axes = html.split('<a class="report-radar-link"').slice(1).map(axis => axis.split("</a>")[0]);
  assert.equal(axes.length, 9);
  for (const [i, axis] of axes.entries()) {
    assert.ok(axis.includes('href="#requirement-id-' + i + '"'));
    assert.equal(axis.includes('aria-current="true"'), i === 8);
    assert.equal(axis.includes("report-radar-vertex"), [0, 1, 3].includes(i));
  }
  assert.match(html, /<summary>逐项明细<\/summary>/);
});

test("dense radar captions fit in separate boxes and facts stay available outside the chart range", () => {
  for (const count of [2, 9, 10, 11, 12, 13]) {
    const entries = Array.from({ length: count }, (_, i) => ({ ...items[0], requirementId: "row-" + i,
      requirementTitle: "数据管道校验", skill: "数据管道校验" }));
    const html = renderToStaticMarkup(React.createElement(Heatmap, { items: entries }));
    assert.equal(html.match(/class="report-radar-facts-link"/g)?.length, count);
    if (count === 2 || count === 13) {
      assert.doesNotMatch(html, /report-radar-chart|每轴表示/);
      assert.match(html, /<details class="report-requirement-facts" open=""/);
      continue;
    }
    const labels = [...html.matchAll(/<text class="report-radar-label" x="([^"]+)" y="([^"]+)"/g)]
      .map(([, x, y]) => [Number(x), Number(y)]);
    assert.equal(labels.length, count);
    assert.equal(labels[0][0], 208);
    assert.ok(labels[0][1] < labels[1][1] && labels[1][0] > 208);
    for (const [i, [x, y]] of labels.entries()) {
      assert.ok(x >= 56 && x <= 416 - 56 && y >= 10 && y <= 352 - 10);
      for (const [otherX, otherY] of labels.slice(i + 1)) {
        assert.ok(Math.abs(x - otherX) >= 112 || Math.abs(y - otherY) >= 20, "overlap on " + count + " axes");
      }
    }
  }
});

test("gaps retain their order and stay out of the student masthead", () => {
  const report = { candidateName: "林知远", jobTitle: "后端开发", createdAt: "2026-12-12T10:00:00Z",
    analysisMode:"rules", materials:[], items:[
      { ...items[0], verdict:"unsupported", weight:9 },
      { ...items[1], requirementId:"disputed", weight:8, confirmationStatus:"rejected" },
      items[2],items[1],
    ] };
  const before = JSON.stringify(report);
  const {gaps} = evidenceWorkspace.evidenceWorkspace(report.items);
  const header = props => renderToStaticMarkup(React.createElement(PaperHeader,{report, ...props}));
  assert.equal(gaps[0].requirementId, "tests");
  assert.equal(gaps.some(entry => entry.requirementId === "disputed"), false);
  assert.doesNotMatch(header({student:true}), /建议先补充|href="#requirement-|报告信息/);
  assert.match(header({student:true}), /href="#report-sharing">核对投递材料/);
  assert.doesNotMatch(header({student:true,shared:true}), /#report-sharing|查看授权/);
  assert.doesNotMatch(header({}), /建议先补充|href="#requirement-/);
  assert.equal(JSON.stringify(report), before);
});

test("shared report header keeps identity, fallback and both fixed versions accessible", () => {
  const report = {
    candidateName: "林舟", jobTitle: "后端开发", createdAt: "2026-10-22T10:00:00Z",
    analysisMode: "ai_evidence", aiProvider: "deepseek", aiFallbackUsed: true,
    summary: "保存的报告摘要", items, materials: [
      { title: "库存服务", versionNumber: 1, id: "project-v1", kind: "project" },
      { title: "库存服务", versionNumber: 2, id: "project-v2", kind: "project" },
    ],
  };
  const before = JSON.stringify(report);
  const html = renderToStaticMarkup(React.createElement(PaperHeader, { report }));
  for (const text of ["林舟", "后端开发", "本次材料 2 份", "库存服务 · 第 1 版", "库存服务 · 第 2 版", "AI 分析未完成"]) assert.ok(html.includes(text), text);
  assert.ok(!html.includes("规则证据报告"));
  assert.ok(!html.includes("规则分析"));
  assert.match(html, /<details[^>]*><summary[^>]*>本次材料 2 份/);
  assert.ok(!html.includes("模型耗时"));
  const compact = renderToStaticMarkup(React.createElement(PaperHeader, { report, compact: true }));
  assert.match(compact, /<h1[^>]*>后端开发<\/h1>.*AI 分析未完成.*href="\/reports".*<details><summary>岗位匹配报告<\/summary>.*林舟.*本次材料 2 份.*库存服务 · 第 2 版/s);
  const student = renderToStaticMarkup(React.createElement(PaperHeader, { report, student: true }));
  assert.match(student, /我的报告.*求职者端.*后端开发/s);
  assert.match(student, /未获得完整的 AI 解释 · 站内判断.*<details class="report-saved-method"><summary[^>]*>分析详情<\/summary><p>1 项没找到相关材料<\/p><\/details>/);
  assert.doesNotMatch(student, /报告信息|AI 分析未完成|库存服务|林舟|<details[^>]*open/);
  assert.doesNotMatch(student, /report-coverage-badge/);
  assert.doesNotMatch(student, /看每项要求的依据|建议先补充/);
  assert.equal(JSON.stringify(report), before);
});

/** Drive the production reader's effects with a controlled commit/animation-frame queue.
 * This checks navigation ordering, not browser geometry, native pointer or keyboard behavior. */
function navigationFixture(hash = "", search = "", props = {}) {
  const effects = [], values = [], windowListeners = new Map(), documentListeners = new Map(), frames = new Map(), events = [];
  let cursor = 0, nextFrame = 0, committedSelection, tree;
  const modules = {
    react: { Children: React.Children, createContext: React.createContext, useEffect: fn => effects.push(fn), useLayoutEffect() {}, useRef: current => ({ current }), useState: initial => {
      const i = cursor++;
      if (!(i in values)) values[i] = typeof initial === "function" ? initial() : initial;
      return [values[i], value => { values[i] = typeof value === "function" ? value(values[i]) : value; }];
    } },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "@/lib/report-reader": helpers,
    // Mirrors the real fragment navigation: same-hash no-op, pushState then a synthetic hashchange.
    "@/lib/evidence-anchor": { revealEvidenceAnchor, navigateEvidenceFragment: (hash) => {
      if (window.location.hash === hash) return;
      window.history.pushState(null, "", hash);
      window.dispatchEvent({ type: "hashchange" });
    } },
    "@/lib/verdict-display.js": verdicts,
    "@/lib/report-workspace": workspace,
    "@/lib/applicant-brief": { plainRequirementTitle },
    "@/lib/evidence-workspace": evidenceWorkspace,
    "@/lib/skill-radar": radarLabels,
  };
  const mod = { exports: {} };
  const code = transform(readFileSync(path.join(SRC, "components/ReportRequirementReader.tsx"), "utf8"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  new Function("require", "module", "exports", code)(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
  const original = { window: globalThis.window, document: globalThis.document, Element: globalThis.Element, requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  class Node {
    constructor(href) { this.href = href; }
    closest() { return { getAttribute: () => this.href }; }
  }
  const details = { tagName: "DETAILS", open: false, parentElement: null };
  const target = { parentElement: details, scrollIntoView() {
    events.push({ selected: committedSelection, open: details.open });
  } };
  globalThis.Element = Node;
  globalThis.window = { location: { hash, search }, history: { pushState(_state, _title, hash) { window.location.hash = hash; } }, dispatchEvent: event => { windowListeners.get(event.type)?.(event); return true; }, addEventListener: (name, fn) => windowListeners.set(name, fn), removeEventListener: name => windowListeners.delete(name) };
  globalThis.document = {
    addEventListener: (name, fn) => documentListeners.set(name, fn), removeEventListener: name => documentListeners.delete(name),
    getElementById: id => id === "citation-saved-alpha" || id === "growth-implementation" || id === "requirement-implementation" ? target : null,
  };
  globalThis.requestAnimationFrame = fn => { const id = ++nextFrame; frames.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = id => frames.delete(id);
  const render = () => { cursor = 0; effects.length = 0; tree = mod.exports.default({ items, children: articles, ...props }); committedSelection = values[0].selected; };
  render();
  const cleanupListeners = effects[0]();
  return {
    values, events, details, windowListeners, documentListeners,
    get tree() { return tree; },
    commit() { render(); return () => {}; },
    flush() { for (const [id, fn] of frames) { frames.delete(id); fn(); } },
    click(href, extra = {}) { let prevented = false; documentListeners.get("click")({ target: new Node(href), button: 0, preventDefault() { prevented = true; }, ...extra }); return { prevented, hash: window.location.hash }; },
    nextGap(extra = {}) {
      const nodes = value => !value || typeof value !== "object" ? [] : [value, ...React.Children.toArray(value.props?.children).flatMap(nodes)];
      const aside = nodes(tree).find(node => node.props?.className === "report-next-requirement");
      const link = nodes(aside).find(node => node.type === "a");
      assert.ok(link);
      let prevented = false;
      link.props.onClick?.({ button: 0, preventDefault() { prevented = true; }, ...extra });
      return { prevented, href: link.props.href };
    },
    hash(value) { window.location.hash = value; windowListeners.get("hashchange")(); },
    pop(value) { window.location.hash = value; windowListeners.get("popstate")?.(); },
    filter(label) {
      const nodes = value => !value || typeof value !== "object" ? [] : [value, ...React.Children.toArray(value.props?.children).flatMap(nodes)];
      const button = nodes(tree).find(node => node.type === "button" && node.props["aria-pressed"] !== undefined && React.Children.toArray(node.props.children).filter(child => typeof child === "string").join("").startsWith(label));
      assert.ok(button, label); button.props.onClick(); render();
    },
    cleanup() { cleanupListeners?.(); Object.assign(globalThis, original); },
  };
}

test("direct citation bookmark selects the saved requirement; the report shell owns expansion and scrolling", () => {
  const f = navigationFixture("#citation-saved-alpha");
  try {
    assert.equal(f.values[0].selected, "implementation");
    assert.deepEqual(f.events, [], "the reader must not perform a second local scroll");
    f.commit(); f.flush();
    assert.deepEqual(f.events, [], "the shared report shell owns reveal and scrolling");
  } finally { f.cleanup(); }
});

test("the next gap uses the controlled selection path while keeping its native link", () => {
  const selected = [];
  const f = navigationFixture("", "?requirement=implementation", {
    selectedRequirementId: "implementation",
    onRequirementChange: id => selected.push(id),
  });
  try {
    for (const extra of [{ctrlKey:true}, {metaKey:true}, {shiftKey:true}, {altKey:true}, {button:1}]) {
      assert.deepEqual(f.nextGap(extra), {prevented:false,href:"#requirement-tests"});
    }
    assert.deepEqual(selected, []);
    assert.deepEqual(f.nextGap(), {prevented:true,href:"#requirement-tests"});
    assert.deepEqual(selected, ["tests"]);
  } finally { f.cleanup(); }
  const standalone = navigationFixture("#requirement-implementation");
  try {
    standalone.commit();
    assert.deepEqual(standalone.nextGap(), {prevented:false,href:"#requirement-tests"});
    assert.equal(standalone.click("#requirement-tests").hash, "#requirement-tests");
    assert.equal(standalone.values[0].selected, "tests");
  } finally { standalone.cleanup(); }
});

test("same-fragment clicks and back/forward/growth links select the same item without local scrolling", () => {
  const f = navigationFixture();
  try {
    f.click("#citation-saved-alpha"); f.commit(); f.flush();
    assert.equal(f.values[0].selected, "implementation");
    f.click("#citation-saved-alpha"); f.commit(); f.flush();
    assert.equal(f.values[0].selected, "implementation");
    f.hash("#growth-run"); assert.equal(f.values[0].selected, "run");
    f.hash("#requirement-tests"); assert.equal(f.values[0].selected, "tests");
    f.click("#growth-implementation"); f.commit(); f.flush();
    assert.equal(f.values[0].selected, "implementation");
    assert.deepEqual(f.events, []);
  } finally { f.cleanup(); }
});

test("modified, external and unknown links keep selection, and unmount removes listeners", () => {
  const f = navigationFixture();
  try {
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) f.click("#requirement-implementation", extra);
    f.click("/reports/other#requirement-implementation"); f.click("#citation-unknown");
    assert.equal(f.values[0].selected, "tests");
    f.click("#requirement-implementation"); f.commit(); f.flush();
    assert.deepEqual(f.events, [], "selection must not scroll independently of the shell");
  } finally { f.cleanup(); }
  assert.equal(f.windowListeners.size, 0); assert.equal(f.documentListeners.size, 0);
});

// Synchronous state selection can change the clicked mobile link's href before native navigation.
test("mobile navigation commits the captured destination and cancels the changing native href", () => {
  const f = navigationFixture("#requirement-run");
  try {
    const navigation = f.click("#requirement-tests");
    assert.equal(navigation.prevented, true);
    assert.equal(navigation.hash, "#requirement-tests");
    assert.equal(f.values[0].selected, "tests");
    assert.equal(f.click("#citation-unknown").prevented, false);
    assert.equal(f.click("#requirement-run", {ctrlKey: true}).prevented, false);
  } finally { f.cleanup(); }
});


test("workspace filters partition real states, include review priority and preserve immutable inputs", () => {
 const values=[...items,{...items[0],requirementId:"review",confirmationStatus:"rejected"},{...items[0],requirementId:"outside",verdict:"unsupported"}];
 const before=JSON.stringify(values);
 assert.deepEqual(workspace.workspaceRequirements(values,"priority").map(x=>x.requirementId),["tests","run","review","outside"]);
 assert.deepEqual(workspace.workspaceRequirements(values,"supported").map(x=>x.requirementId),["implementation"]);
assert.deepEqual(workspace.workspaceRequirements(values,"gaps").map(x=>x.requirementId),["tests","run"]);
 assert.equal(workspace.workspaceRequirements(values,"other").length,2);
 assert.equal(workspace.workspaceRequirements(values,"all").length,5);
 assert.equal(JSON.stringify(values),before);
});

test("all-supported defaults to all; review-only defaults to its exact saved item", () => {
 assert.equal(workspace.initialWorkspaceFilter([items[0]]),"all");
 const value={...items[0],confirmationStatus:"corrected"};
 assert.equal(workspace.initialWorkspaceFilter([items[0],value]),"priority");
 assert.equal(helpers.initialReportRequirement([items[0],{...value,requirementId:"corrected"}]),"corrected");
 assert.equal(workspace.workspaceStatusLabel(value),"本人标记修正 · 需复核");
 assert.equal(workspace.workspaceStatusLabel({...items[0],evidenceList:[{contextComplete:false}]}),"材料里有依据");
});

test("deep links escape a mismatched filter without losing the saved anchor", () => {
 assert.equal(workspace.filterForRequirement(items,"priority","implementation"),"all");
 assert.equal(workspace.filterForRequirement(items,"priority","tests"),"priority");
 const f=navigationFixture("#citation-saved-alpha");
 try{ assert.equal(f.values[0].filter,"all"); assert.equal(f.values[0].anchor,"citation-saved-alpha"); }finally{f.cleanup();}
 assert.equal(helpers.requirementForReportAnchor(items,"judgement-tests"),"tests");
});

test("shared report header displays analysis mode once and gives missing versions no count", () => {
 const value={candidateName:"林舟",jobTitle:"后端",createdAt:"2026-10-22T10:00:00Z",items,analysisMode:"ai_evidence",aiFallbackUsed:true,summary:"旧摘要",materials:[{title:"库存",versionNumber:2,kind:"project",id:"p"}]};
 const header=renderToStaticMarkup(React.createElement(PaperHeader,{report:value}));
 assert.match(header, /<h1[^>]*>后端<\/h1>/); assert.ok(header.includes("林舟"));
 assert.equal((header.match(/AI 分析未完成/g) ?? []).length,1);
 const legacy=renderToStaticMarkup(React.createElement(PaperHeader,{report:{...value,materials:[]}}));
 assert.match(legacy,/材料版本未记录/);
 assert.doesNotMatch(legacy,/本次材料 0 份/);
});

test("one reader filter group counts saved evidence states and distinguishes review and coverage", () => {
 const values=[...items,{...items[1],requirementId:"rejected",confirmationStatus:"rejected"},{...items[0],requirementId:"outside",verdict:"unsupported"}];
 const value={candidateName:"合成学生",jobTitle:"后端",createdAt:"2026-10-27T00:00:00Z",items:values,analysisMode:"rules",aiFallbackUsed:false,materials:[]};
 const before=JSON.stringify(value);
 const html=renderToStaticMarkup(React.createElement(Reader,{items:values},...articles));
 assert.equal((html.match(/按已保存的材料支持状态筛选/g) ?? []).length,1);
 assert.match(html,/材料里有依据 <strong>1<\/strong>/);
 assert.match(html,/待补充或简历写过 <strong>2<\/strong>/);
 assert.match(html,/全部要求 <strong>5<\/strong>/);
 assert.match(html,/未覆盖或需复核 <strong>2<\/strong>/);
 assert.doesNotMatch(html,/部分(?:证据)?支持/);
 assert.equal(JSON.stringify(value),before);
});

test("the collapsed 求职者端 filter labels the action and keeps every option available", () => {
  const overview = React.createElement("div", null, "岗位要求概览");
  const html = renderToStaticMarkup(React.createElement(Reader, { items, overview, filter: "all" }, ...articles));
  assert.match(html, /<details class="report-accordion-filter"><summary>筛选要求<\/summary>/);
  assert.match(html, /全部要求 <strong>3<\/strong>/);
});

test("summary truncation changes no source identity or original text", () => {
 const value={...items[0],explanation:"保存的判断".repeat(40)}; const before=JSON.stringify(value);
 assert.ok(workspace.requirementSummary(value).endsWith("…")); assert.equal(workspace.requirementSummary(value).length,91); assert.equal(JSON.stringify(value),before);
});

test("single list and mounted panels replace the second action-list rendering", () => {
 const source=readFileSync(path.join(SRC,"components/ReportDetail.tsx"),"utf8");
 assert.equal((source.match(/<ReportEvidenceWorkspace /g)||[]).length,1);
 assert.ok(!source.includes("ReportActionLayer")); assert.ok(source.includes("<ReportRequirementReading"));
 assert.doesNotMatch(source, /PracticeEntry|模拟面试与我的核对|report-item-tools/);
 assert.ok(source.indexOf("<ReportRequirementHeatmap ") < source.indexOf("<ReportMaterialLedger "));
 assert.doesNotMatch(source, /判据与核对记录|规则判断原文|判据、声明与覆盖范围/);
 assert.ok(source.includes("<RequirementSupplementTarget"));
 assert.ok(source.includes("review(item.requirementId"));
});


test("scan summaries keep UUID paths in detailed evidence instead of removing source identities", () => {
 const value={...items[0],explanation:"本项静态引用：12345678-abcd-abcd-abcd-123456789012/service.py 第1行",evidenceLevelReason:"可引用材料提供本项实质操作的支持"};
 const before=JSON.stringify(value);
 assert.equal(workspace.requirementConclusion(value),value.evidenceLevelReason);
 assert.ok(!workspace.requirementSummary(value).includes("12345678-"));
 assert.equal(JSON.stringify(value),before);
 assert.equal(helpers.requirementForReportAnchor([value],"citation-saved-alpha"),"implementation");
});

test("returning to a report without a fragment restores its saved default, not the last visited requirement", () => {
 const f=navigationFixture();
 try {
  f.click("#requirement-implementation"); assert.equal(f.values[0].selected,"implementation");
  f.pop(""); assert.equal(f.values[0].selected,"tests");
  f.pop("#citation-saved-alpha"); assert.equal(f.values[0].selected,"implementation");
 } finally {f.cleanup();}
});

test("a short requirement set shows every saved item with one selection and no repeated count summary", () => {
 const values=[...Array.from({length:4},(_,i)=>({...items[0],requirementId:`ok${i}`})),items[2]];
 const html=renderToStaticMarkup(React.createElement(Reader,{items:values},values.map(value=>React.createElement("article",{key:value.requirementId}))));
 for(const value of values) assert.ok(html.includes(`href="#requirement-${value.requirementId}"`));
 assert.equal((html.match(/aria-current="true"/g)||[]).length,1);
 assert.ok(!html.includes("其他 4 项材料里有依据") && !html.includes("岗位匹配与补证工作台"));
 assert.equal((html.match(/aria-label="报告中的岗位要求"/g)||[]).length,1);
 assert.ok(!html.includes("岗位要求已全部满足"));
});

test("primary AI explanation is shown only for adopted saved output and preserves its citation link", () => {
 const item={...items[0],skill:"FastAPI",aiStatus:"validated",aiExplanation:"列表接口包含真实聚合处理",aiCitationIds:["saved-alpha"],confirmationStatus:"pending"};
 const report={analysisMode:"ai_evidence",aiProvider:"deepseek",aiFallbackUsed:false,items:[item],materials:[],evidenceContextVersion:"source-context-v2"};
 const before=JSON.stringify(report);
 const renderAi=(r,i=item)=>renderToStaticMarkup(React.createElement(AiExplanation,{report:r,item:i}));
 const html=renderAi(report);
 assert.equal((html.match(new RegExp(item.aiExplanation,"g"))??[]).length,1);
 assert.doesNotMatch(html,/原始解释与校验记录/);
 assert.ok(html.includes('href="#citation-saved-alpha"'));
 for(const changed of [{...report,aiFallbackUsed:true},{...report,analysisMode:"rules"},{...report,aiProvider:"mock"}]) assert.equal(renderAi(changed),"");
 for(const changed of [{...item,aiStatus:"rejected"},{...item,confirmationStatus:"corrected"},{...item,confirmationStatus:"rejected"}]) assert.equal(renderAi(report,changed),"");
 assert.equal(JSON.stringify(report),before);
});

test("an incomplete historical source keeps its readable excerpt and genuine limit without a details disclosure", () => {
 const source={citationId:"S2",filePath:"service.py",lineStart:5,lineEnd:8,snippet:"partial_source",contextComplete:false,contextNote:"缺少完整函数"};
 const item={...items[0],aiCitationIds:[],evidenceList:[{...source,citationId:"S1",contextComplete:true},source]};
 const report={analysisMode:"rules",aiFallbackUsed:false,items:[item],materials:[]};
 const html=renderToStaticMarkup(React.createElement(SourcePanel,{report,item}));
 assert.match(html,/<header[^>]*>(?:(?!<\/header>)[\s\S])*历史完整性信息不足(?:(?!<\/header>)[\s\S])*<\/header>/);
 assert.ok(html.includes("partial_source"));
 assert.doesNotMatch(html,/缺少完整函数|来源详情|其他来源/);
});

test("source directory keeps original anchors and versions with only the selected snippet rendered", () => {
 const item={...items[0],skill:"FastAPI",aiStatus:"validated",aiCitationIds:["saved-alpha"],aiExplanation:"已保存解释",evidenceList:[
  {...items[0].evidenceList[0],lineStart:12,lineEnd:13,snippet:"return items",contextComplete:true},
  {citationId:null,filePath:"project-v2/service.py",projectVersionId:"project-v2",lineStart:20,lineEnd:21,snippet:"raise Error",contextComplete:false}
 ]};
 const report={analysisMode:"ai_evidence",aiFallbackUsed:false,items:[item],materials:[{kind:"project",id:"project-v1",title:"库存",versionNumber:1},{kind:"project",id:"project-v2",title:"库存",versionNumber:2}]};
 const before=JSON.stringify(report);const html=renderToStaticMarkup(React.createElement(SourcePanel,{report,item}));
 for(const text of ['id="citation-saved-alpha"','id="rule-source-implementation-2"','return items','库存 · 第 1 版','库存 · 第 2 版']) assert.ok(html.includes(text),text);
 assert.doesNotMatch(html,/raise Error/);
 assert.equal((html.match(/<article/g)||[]).length,2);
 assert.equal((html.match(/<article[^>]* hidden=""/g)||[]).length,1);
 assert.doesNotMatch(html,/其他来源|来源详情|选择来源|引用原文|上一处|下一处|局部原文/);
 assert.equal(JSON.stringify(report),before);
});

test("twelve-source directory keeps every source and opens the exact bookmarked or clicked identity",async t=>{
 const sourceHelpers=await load("lib/source-label.ts"),limits=await load("lib/source-limits.ts");
 const item={...items[0],skill:"Python",aiCitationIds:[],evidenceList:Array.from({length:12},(_,i)=>({citationId:`R1-E${i+1}`,filePath:`v${i%2}/service.py`,projectVersionId:`v${i%2}`,lineStart:i*10+1,lineEnd:i*10+3,snippet:`source_${i}`,contextComplete:true}))};
 const report={items:[item],materials:[0,1].map(i=>({kind:"project",id:`v${i}`,title:"报名服务",versionNumber:i+1})),analysisMode:"rules",aiFallbackUsed:false};
 const before=JSON.stringify(report),html=renderToStaticMarkup(React.createElement(SourcePanel,{item,report}));
 assert.equal((html.match(/id="citation-R1-E/g)||[]).length,12);assert.equal((html.match(/<article[^>]* hidden=""/g)||[]).length,11);
 const values=[],effects=[],frames=[],listeners=new Map();let cursor=0;
 const original={window:globalThis.window,document:globalThis.document,Element:globalThis.Element,requestAnimationFrame:globalThis.requestAnimationFrame,cancelAnimationFrame:globalThis.cancelAnimationFrame};
 class Link {constructor(href){this.href=href;}closest(){return{getAttribute:()=>this.href};}}
 const hook={useState(initial){const i=cursor++;if(!(i in values))values[i]=initial;return[values[i],v=>values[i]=typeof v==="function"?v(values[i]):v];},useEffect(fn){effects.push(fn);}};
 const stub=()=>null,modules={react:hook,"react/jsx-runtime":require("react/jsx-runtime"),"@/lib/report-workspace":workspace,"@/lib/source-label":sourceHelpers,"@/lib/source-limits":limits,"@/lib/report-citations":await load("lib/report-citations.ts"),"@/lib/material-report-link":await load("lib/material-report-link.ts"),"./EvidenceSnippet":{default:stub,__esModule:true},"./EvidenceLink":{default:stub,__esModule:true},"./SourceIdentity":{SourceIdentityDetails:stub}};
 const code=transform(readFileSync(path.join(SRC,"components/ReportSourcePanel.tsx"),"utf8"),{transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code;
 const mod={exports:{}};new Function("require","module","exports",code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
 const nodes=n=>!n||typeof n!=="object"?[]:[n,...React.Children.toArray(n.props?.children).flatMap(nodes)];
 let tree;const redraw=()=>{cursor=0;effects.length=0;tree=mod.exports.default({report,item});return tree;};let cleanup;
 try{
   globalThis.Element=Link;globalThis.window={location:{hash:"#citation-R1-E12"},addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name)};
   globalThis.document={addEventListener:(name,fn)=>listeners.set(name,fn),removeEventListener:name=>listeners.delete(name),getElementById:()=>null};
   globalThis.requestAnimationFrame=fn=>(frames.push(fn),frames.length);globalThis.cancelAnimationFrame=()=>{};
   redraw();cleanup=effects[0]();redraw();assert.equal(values[0],11);
   listeners.get("click")({button:0,target:new Link("#citation-R1-E4")});redraw();assert.equal(values[0],3);
   listeners.get("click")({button:0,target:new Link("#citation-R1-E12")});redraw();assert.equal(values[0],11);
   listeners.get("click")({button:0,ctrlKey:true,target:new Link("#citation-R1-E1")});assert.equal(values[0],11);
   window.location.hash="#citation-R1-E2";listeners.get("popstate")();redraw();assert.equal(values[0],1);
   listeners.get("click")({button:0,target:new Link("#citation-other")});assert.equal(values[0],1);
   assert.equal(nodes(tree).filter(n=>n.type==="article"&&!n.props.hidden).length,1);
   listeners.get("click")({button:0,target:new Link("#citation-R1-E2")});redraw();
   assert.equal(nodes(tree).filter(n=>n.type==="article"&&!n.props.hidden).length,1);

   await t.test("return to requirement focuses the heading and respects the current motion preference", () => {
     const active = nodes(tree).find(node => node.type === "article" && !node.props.hidden);
     const href = `#requirement-${item.requirementId}`;
     const returnLink = nodes(active).find(node => node.type === "a" && node.props.href === href);
     const calls = [];
     const heading = {
       focus: options => calls.push(["focus", options]),
       scrollIntoView: options => calls.push(["scroll", options]),
     };
     document.getElementById = id => {
       assert.equal(id, href.slice(1));
       return { querySelector: () => heading };
     };
     window.dispatchEvent = () => {};

     for (const [reduced, behavior] of [[undefined, "smooth"], [false, "smooth"], [true, "instant"]]) {
       if (reduced !== undefined) {
         window.matchMedia = query => {
           assert.equal(query, "(prefers-reduced-motion: reduce)");
           return { matches: reduced };
         };
       }
       returnLink.props.onClick({});
       frames.shift()();
       assert.deepEqual(calls.splice(0), [["focus", { preventScroll: true }], ["scroll", { block: "start", behavior }]]);
     }
   });
 }finally{cleanup?.();Object.assign(globalThis,original);}
 assert.equal(JSON.stringify(report),before);
});

test("filter actions keep an included selection and a zero-count filter remains an explicit empty view", () => {
 const f=navigationFixture();
 try {
  f.filter("材料里有依据"); assert.equal(f.values[0].selected,"implementation");
  assert.equal(window.location.hash,"#requirement-implementation");
  f.filter("全部要求"); assert.equal(f.values[0].selected,"implementation");
  f.filter("未覆盖或需复核"); assert.equal(f.values[0].selected,null);
  f.pop("#requirement-tests"); assert.equal(f.values[0].selected,"tests");
 } finally {f.cleanup();}
});

test("material preview keeps an exact report return and offers materials for direct visits", async () => {
 const {default: Preview}=await load("components/MaterialPreview.tsx");
 const {AuthProvider}=await load("components/AuthProvider.tsx");
 const {SearchParamsContext}=require("next/dist/shared/lib/hooks-client-context.shared-runtime");
 const render = props => renderToStaticMarkup(React.createElement(SearchParamsContext.Provider, {value: new URLSearchParams()},
   React.createElement(AuthProvider, null, React.createElement(Preview, props))));
 const plain=render({id:"v1",kind:"project"});
 assert.match(plain, /href="\/portfolio"/);
 assert.doesNotMatch(plain, /本地 OCR/);
 const href="/reports/report-1#rule-source-req-2";
 const fromReport=render({id:"v1",kind:"project",reportReturnHref:href});
 assert.ok(fromReport.includes(`href="${href}"`));
 assert.match(fromReport, /<a\b[^>]*tabindex="0"[^>]*>← 返回报告 · 这项要求/);
 assert.doesNotMatch(fromReport, /href="\/portfolio"/);
});

test("the embedded reader selects the longest real source while leaving the fixed version's list intact", async () => {
 const {defaultProjectSource}=await load("components/ProjectFileReader.tsx");
 const files=[
  {id:"readme",relativePath:"README.md",language:null,sizeBytes:9000,lineCount:350},
  {id:"document",relativePath:"document.txt",language:"Document",sizeBytes:1500,lineCount:150},
  {id:"short",relativePath:"schema.sql",language:"SQL",sizeBytes:98,lineCount:5},
  {id:"long",relativePath:"app.py",language:"Python",sizeBytes:700,lineCount:48},
  {id:"empty",relativePath:"empty.py",language:"Python",sizeBytes:0,lineCount:1},
 ];
 const before=structuredClone(files);
 assert.equal(defaultProjectSource(files)?.id,"long");
 assert.equal(defaultProjectSource([files[2]])?.id,"short");
 assert.equal(defaultProjectSource([files[0],files[1],files[4]]),undefined);
 assert.deepEqual(files,before);
});

test("the embedded project file reader shows bytes, preserves raw copy and links to the report comparison", async t => {
  const versionId = "fixed-v2";
  const originalPath = "src/演示学生（合成演示）.py";
  const content = "\n  return saved_value\n\n";
  const files = [
    { id: "empty", relativePath: "empty.py", sizeBytes: 0 },
    { id: "selected", relativePath: originalPath, sizeBytes: 49 },
    { id: "under", relativePath: "under.py", sizeBytes: 1023 },
    { id: "boundary", relativePath: "boundary.py", sizeBytes: 1024 },
    { id: "over", relativePath: "over.py", sizeBytes: 1536 },
  ].map((file, index) => ({ ...file, language: "Python", lineCount: index + 1 }));
  const reads = [];
  const api = {
    async listProjectFiles(id) {
      assert.equal(id, versionId);
      return files;
    },
    async getProjectFile(id) {
      reads.push(id);
      return { ...files.find(file => file.id === id), projectVersionId: versionId, content };
    },
  };
  let cursor = 0;
  let slots;
  const readerSlots = [];
  const codeSlots = [];
  const effects = [];
  const lineActions = [];
  const pane = {
    scrollTop: 0, clientHeight: 240,
    getClientRects: () => [{}], getBoundingClientRect: () => ({top:200}),
    focus: options => lineActions.push(["focus", options]),
    querySelector: selector => selector === '[data-evidence-line="focus"]' && {
      getBoundingClientRect: () => ({top:1100, height:20}),
      scrollIntoView: options => lineActions.push(["line", options]),
    },
  };
  const react = {
    ...React,
    useRef: () => ({ current: pane }),
    useMemo: compute => compute(),
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], update => { slots[index] = typeof update === "function" ? update(slots[index]) : update; }];
    },
    useEffect(run, deps) {
      const index = cursor++;
      const previous = slots[index];
      if (!previous || deps.some((value, position) => !Object.is(value, previous.deps[position]))) {
        effects.push(() => {
          previous?.cleanup?.();
          slots[index] = { deps, cleanup: run() };
        });
      }
    },
  };
  const targets = [];
  const modules = {
    react, "react/jsx-runtime": require("react/jsx-runtime"),
    "@/lib/api/client": { api, errorMessage: error => error.message },
    "@/lib/demo-display-identity.js": await load("lib/demo-display-identity.js"),
    "@/lib/evidence-anchor": { navigateEvidenceFragment: href => targets.push(href) },
    "./AccessGate": { ErrorNotice: ({ message }) => React.createElement("p", { role: "alert" }, message) },
    "./EvidenceSnippet": await load("components/EvidenceSnippet.tsx"),
  };
  const source = readFileSync(path.join(SRC, "components/ProjectFileReader.tsx"), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(name => { assert.ok(name in modules, name); return modules[name]; }, mod, mod.exports);
  const renderIn = (nextSlots, draw) => {
    slots = nextSlots;
    cursor = 0;
    const tree = draw();
    for (const effect of effects.splice(0)) effect();
    return tree;
  };
  const render = () => renderIn(readerSlots, () => mod.exports.default({
    id: versionId, inReport: true, initialFileId: "selected", initialLineStart: 2, initialLineEnd: 2,
  }));
  t.after(() => { for (const slot of readerSlots) slot?.cleanup?.(); });

  for (let i = 0; i < 5; i++) {
    render();
    await new Promise(setImmediate);
  }
  const tree = render();
  const html = renderIn(codeSlots, () => renderToStaticMarkup(tree));
  assert.deepEqual(reads, ["selected"]);
  for (const [lines, size] of [[1, "0 B"], [2, "49 B"], [3, "1023 B"], [4, "1.0 KB"], [5, "1.5 KB"]]) {
    assert.ok(html.includes(`${lines} 行 · ${size}`), `${lines} lines must show ${size}`);
  }
  assert.match(html, /<button\b[^>]*aria-pressed="true"[^>]*><span class="fixed-project-file-path">src\/林知远\.py<\/span>/);
  assert.match(html, /<h4 class="fixed-project-path">src\/林知远\.py<\/h4>/);
  assert.match(html, /<pre\b[^>]*aria-label="src\/林知远\.py 内容"/);
  assert.equal((html.match(/data-evidence-line="focus"/g) ?? []).length, 1);
  assert.equal(pane.scrollTop, 790);
  assert.deepEqual(lineActions.map(([action])=>action), ["focus", "line"]);
  assert.doesNotMatch(html, /演示学生|合成演示/);
  assert.equal(files[1].relativePath, originalPath);
  assert.match(html, /class="[^"]*\bevidence-reader-dark\b[^"]*"[\s\S]*?<code>[\s\S]*?saved_value/);
  assert.match(html, /href="#report-matching"[^>]*><span[^>]*>←<\/span> 返回岗位对照/);
  const back = elementNodes(tree).find(node => node.type === "a" && node.props.href === "#report-matching");
  let prevented = 0;
  const click = { preventDefault() { prevented++; } };
  back.props.onClick({ ...click, ctrlKey: true });
  back.props.onClick(click);
  assert.equal(prevented, 1);
  assert.deepEqual(targets, ["#report-matching"]);

  const writes = [];
  const descriptor = Object.getOwnPropertyDescriptor(globalThis.navigator, "clipboard");
  Object.defineProperty(globalThis.navigator, "clipboard", {
    configurable: true,
    value: { async writeText(value) { writes.push(value); } },
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis.navigator, "clipboard", descriptor);
    else delete globalThis.navigator.clipboard;
  });
  const projectCode = elementNodes(tree).find(node => node.props.file?.id === "selected");
  const drawCode = () => renderIn(codeSlots, () => projectCode.type(projectCode.props));
  const copy = elementNodes(drawCode()).find(node => node.type === "button" && node.props.children === "复制原文");
  assert.ok(copy);
  await copy.props.onClick();
  assert.deepEqual(writes, [content]);
  assert.equal(byClass(drawCode(), "fixed-project-copy-status").props.children, "已复制原文");

  const checkReader = async (fileId, end, override = {}) => {
    const state = [];
    const requested = [];
    api.getProjectFile = async id => {
      requested.push(id);
      return { ...files.find(file => file.id === id), projectVersionId: versionId, content, ...override };
    };
    const draw = () => renderIn(state, () => mod.exports.default({
      id: versionId, inReport: true, initialFileId: fileId, initialLineStart: 2, initialLineEnd: end,
    }));
    for (let i = 0; i < 5; i++) { draw(); await new Promise(setImmediate); }
    const reader = draw();
    const html = renderIn([], () => renderToStaticMarkup(reader));
    for (const slot of state) slot?.cleanup?.();
    return { html, requested };
  };
  const missing = await checkReader("no-longer-listed", 2);
  assert.deepEqual(missing.requested, []);
  assert.match(missing.html, /此版本没有指定文件/);
  for (const [override, message] of [
    [{id:"other"}, /返回的文件与所选文件不一致/],
    [{projectVersionId:"latest"}, /文件与当前项目版本不一致/],
  ]) {
    const wrong = await checkReader("selected", 2, override);
    assert.deepEqual(wrong.requested, ["selected"]);
    assert.match(wrong.html, message);
    assert.doesNotMatch(wrong.html, /saved_value|data-evidence-line="focus"/);
  }
  const outside = await checkReader("selected", 9);
  assert.match(outside.html, /指定行号超出文件范围或无效/);
  assert.doesNotMatch(outside.html, /data-evidence-line="focus"/);
  assert.deepEqual(lineActions.map(([action])=>action), ["focus", "line"]);
});

test("report MCP access starts with a closed native disclosure and visible read-only status", async () => {
  const { default: McpAccessPanel } = await load("components/McpAccessPanel.tsx");
  const html = renderToStaticMarkup(React.createElement(McpAccessPanel, { reportId: "fixed-report" }));
  const opener = html.match(/^<details\b[^>]*>/)?.[0] ?? "";
  assert.match(opener, /class="mcp-protocol-console"/);
  assert.match(opener, /data-mcp-state="idle"/);
  assert.doesNotMatch(opener, /\bopen(?:=|\s|>)/);
  const summary = html.match(/<summary\b[^>]*>[\s\S]*?<\/summary>/)?.[0] ?? "";
  assert.match(summary, /外部工具只读连接（MCP）/);
  assert.match(summary, /data-mcp-pill="idle">未授权<\/span>/);
});

test("the report defers fixed file reads until opening materials without deferring other panels", async () => {
 const {default: Sections}=await load("components/ReportSections.tsx");
 const section=(id,content,defer)=>({id,label:id,content,defer});
 const page=renderToStaticMarkup(React.createElement(Sections,{sections:[
  section("report-matching","Original report"),
  section("report-materials","Read fixed files on open",true),
  section("report-sharing",React.createElement("textarea",{defaultValue:"Unsaved draft"})),
 ]}));
 assert.match(page,/Original report/);
 assert.match(page,/id="report-materials"/);
 assert.doesNotMatch(page,/Read fixed files on open/);
 assert.match(page,/Unsaved draft/);
});

test("same-basename rule sources at the same line use their saved relative paths", () => {
  const source = { projectVersionId: "v1", filePath: "v1/api/check.py", lineStart: 5, lineEnd: 5, snippet: "first", contextComplete: true };
  const item = { requirementId: "check", skill: "Python", verdict: "supported", aiStatus: "not_used", aiCitationIds: [],
    evidenceList: [source, { ...source, filePath: "v1/tasks/check.py", snippet: "second" }] };
  const report = { analysisMode: "rules", materials: [{ id: "v1", kind: "project", title: "固定材料", versionNumber: 1 }] };
  const html = renderToStaticMarkup(React.createElement(SourcePanel, { report, item }));
  assert.match(html, /<h4[^>]*>api\/check\.py<\/h4>/);
  assert.match(html, /href="#rule-source-check-2"[^>]*>tasks\/check\.py/);
  assert.doesNotMatch(html, />v1\//);
});
