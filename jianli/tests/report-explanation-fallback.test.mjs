import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const src = fileURLToPath(new URL("../src/", import.meta.url));
const loaded = new Map();

function load(local) {
  if (local.endsWith(".module.css")) return {};
  const file = [local, `${local}.ts`, `${local}.tsx`, `${local}.js`].find(candidate => existsSync(candidate));
  assert.ok(file, local);
  if (loaded.has(file)) return loaded.get(file).exports;
  const output = { exports: {} };
  loaded.set(file, output);
  const { code } = transform(readFileSync(file, "utf8"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true, filePath: file,
  });
  new Function("require", "module", "exports", code)(specifier => {
    if (specifier.startsWith("@/")) return load(path.join(src, specifier.slice(2)));
    if (specifier.startsWith(".")) return load(path.resolve(path.dirname(file), specifier));
    return require(specifier);
  }, output, output.exports);
  return output.exports;
}

const { default: Reading } = load(path.join(src, "components/ReportRequirementReading.tsx"));
const { default: Reader } = load(path.join(src, "components/ReportRequirementReader.tsx"));
const { default: PaperHeader } = load(path.join(src, "components/ReportPaperHeader.tsx"));
const { materialReportReturn } = load(path.join(src, "lib/material-report-link.ts"));

const source = {
  citationId: "R1-E1", projectVersionId: "project-v1", projectFileId: "saved-file", filePath: "src/check.py",
  lineStart: 7, lineEnd: 7, snippet: "return checked_result", contextComplete: true, provenance: "portfolio",
};
const item = {
  requirementId: "api-check", requirementTitle: "检查接口结果", skill: "FastAPI", weight: 4,
  verdict: "supported", confirmationStatus: "pending", explanation: "规则确认保存的接口返回值。",
  evidenceList: [source], aiCitationIds: [source.citationId], aiExplanation: "模型解释占位 R1-E1",
};
const report = {
  id: "report-a", analysisMode: "ai_evidence", aiProvider: "deepseek", items: [item], actionPlan: [],
  materials: [{ id: source.projectVersionId, kind: "project", title: "项目源码", versionNumber: 1 }],
};

const { default: AiExplanation } = load(path.join(src, "components/ReportAiExplanation.tsx"));
const { RequirementSupplementTarget } = load(path.join(src, "components/RequirementSupplement.tsx"));
const retained = {
  ...item, verdict: "partial", aiStatus: "validated", aiSuggestion: "补交接口返回记录",
  aiInformationGap: "还没有接口的运行记录",
  aiTaskPlan: { deliverable: "接口记录表", steps: ["执行两种请求"], acceptanceChecks: ["保留状态码"] },
};
const repaired = {
  ...report, evidenceContextVersion: "source-context-v8-actionable-evidence-gaps",
  aiFallbackUsed: true, aiProcess: { failureStage: "salvage" }, items: [retained],
  guardAudit: { interceptions: [{requirementId: "other", action: "blocked_fallback"}] },
  actionPlan: [{requirementId: retained.requirementId, action: retained.aiSuggestion,
    source: "ai_suggestion", evidenceGap: retained.aiInformationGap, citationIds: retained.aiCitationIds}],
};

function readEntry(entry, reportPatch = {}) {
  return renderToStaticMarkup(React.createElement(Reading, {
    report: { ...repaired, ...reportPatch, items: [entry] }, item: entry, canOpenMaterial: true, filter: "all",
  }));
}

test("a cited sentence appears once and a distinct condition or action survives", () => {
  const entry = { ...retained, aiTaskPlan: null,
    aiExplanation: "R1-E1 已保存接口回复。缺少异常输出。",
    aiInformationGap: "缺少异常输出。还要核对重复提交。",
  };
  const before = JSON.stringify(entry);
  const html = readEntry(entry);
  assert.equal(html.split("缺少异常输出").length - 1, 1);
  assert.match(html, /href="#citation-R1-E1".*还要核对重复提交。.*补交接口返回记录/s);
  assert.equal(JSON.stringify(entry), before);
  const same = readEntry({ ...entry, aiInformationGap: "缺少接口返回记录。" });
  assert.match(same, /下一步.*补交接口返回记录/s);
  assert.doesNotMatch(same, /当前缺口|缺少接口返回记录/);
  const scoped = readEntry({ ...entry, aiInformationGap: "缺少失败时的接口返回记录。" });
  assert.match(scoped, /缺少失败时的接口返回记录。.*补交接口返回记录/s);
});

test("student steps stay folded and distinct without hiding the actual saved plan or copy action", () => {
  const html = renderToStaticMarkup(React.createElement(RequirementSupplementTarget, { report: repaired, item: retained }));
  assert.equal(html.split(retained.aiSuggestion).length - 1, 1);
  assert.equal(html.split(retained.aiTaskPlan.deliverable).length - 1, 1);
  assert.match(html, /<details class="supplement-reading__notes"><summary[^>]*>查看详细步骤<\/summary>.*执行两种请求.*保留状态码/s);
  assert.doesNotMatch(html, /<details[^>]+open|报告补充说明/);
  const noPlan = { ...retained, aiTaskPlan: null, aiTaskPlanWarning: "原步骤需要复查", aiInformationGap: "缺少接口返回记录。" };
  const without = renderToStaticMarkup(React.createElement(RequirementSupplementTarget, {
    report: { ...repaired, items: [noPlan], actionPlan: [{ ...repaired.actionPlan[0], evidenceGap: noPlan.aiInformationGap }] }, item: noPlan,
  }));
  assert.match(without, /原步骤需要复查.*复制补证建议/s);
  assert.doesNotMatch(without, /<details/);
});

test("partial scope is visible before expanding, and a blocked explanation gives a single notice", () => {
  const cited = { ...source, evidenceType: "pytest_test", explanation: "存在测试断言" };
  const unsent = { ...source, citationId: null, lineStart: 11, lineEnd: 12, contextComplete: false };
  const entry = { ...retained, evidenceList: [cited, unsent] };
  const html = readEntry(entry, { materials: [{ ...report.materials[0], materialRole: "portfolio" }] });
  assert.match(html, /部分片段不完整.*查看 AI 解读（只分析了部分材料）.*查看未分析的 1 处来源.*href="#rule-source-/s);
  assert.doesNotMatch(html, /本次 AI 只分析了部分来源/);
  const blocked = readEntry({ ...entry, aiStatus: "fallback" }, {
    aiFallbackUsed: false, guardAudit: { interceptions: [{ requirementId: item.requirementId, action: "blocked_fallback" }] },
  });
  assert.match(blocked, /AI 未核验通过，以下是站内判断。部分片段不完整，点材料出处查看原文。/);
  assert.doesNotMatch(blocked, /请打开原文核对/);
  assert.equal(blocked.split("AI 未核验通过").length - 1, 1);
  assert.doesNotMatch(blocked, /本项未采用 AI 解释|模型解释占位/);
});

test("saved AI attribution keeps a retained citation distinct from a failed requirement", () => {
  const bad = { ...retained, requirementId: "other", aiStatus: "fallback", aiExplanation: "不得采信这段" };
  const value = { ...repaired, items: [retained, bad] };
  const header = renderToStaticMarkup(React.createElement(PaperHeader, { report: value, student: true }));
  assert.match(header, /<details class="report-saved-method"><summary[^>]*>分析详情<\/summary><p>1 项采用了 DeepSeek 的解读 · 1 项 AI 未核验通过<\/p><\/details>/);
  assert.doesNotMatch(header.replace(/<details.*?<\/details>/s, ""), /采用了 DeepSeek|未核验通过/);
  const render = entry => renderToStaticMarkup(React.createElement(Reading, {
    report: value, item: entry, canOpenMaterial: true, filter: "all", origin: "",
  }));
  assert.match(render(retained), /DeepSeek 对原文的说明.*AI 引用 · check.py.*第 7 行/s);
  const blocked = render(bad);
  assert.match(blocked, /AI 未核验通过.*站内判断.*原文.*href="#report-materials\/other\/1".*check.py.*第 7 行/s);
  assert.doesNotMatch(blocked, /不得采信这段|AI 引用 ·/);
});

test("only blocked requirements show 站内判断 in the list and keep their evidence verdict", () => {
  const items = [retained, { ...retained, requirementId: "other", skill: "SQL", aiStatus: "fallback" },
    { ...retained, requirementId: "absent", skill: "Redis", evidenceList: [], aiCitationIds: [], aiStatus: "not_used" }];
  const html = renderToStaticMarkup(React.createElement(Reader, {
    items, selectedRequirementId: null, filter: "all", comparison: { report: { ...repaired, items } },
  }, items.map(entry => React.createElement("article", { key: entry.requirementId }))));
  const rows = html.match(/<button[^>]*class="job-requirement".*?<\/button>/gs);
  assert.equal(rows.length, 3);
  assert.doesNotMatch(rows[0] + rows[2], /data-ai-blocked|站内判断/);
  assert.doesNotMatch(rows.join(""), /未核验通过/);
  assert.match(rows[1], /SQL.*<small data-ai-blocked="true">站内判断<\/small>.*部分支持/s);
});

test("blocked items without a readable source never promise a link to it", () => {
  for (const evidenceList of [[], [{ ...source, projectVersionId: "unlisted-version", contextComplete: false }]]) {
    const html = readEntry({ ...retained, requirementId: "other", aiStatus: "fallback", evidenceList });
    assert.match(html, /AI 未核验通过，以下是站内判断。(?:部分片段不完整，)?暂无可读原文。/);
    assert.doesNotMatch(html, /请打开原文核对|点材料出处|return checked_result|href="#report-materials\//);
  }
});

test("a missing source in a partial report is not a rejected AI explanation", () => {
  for (const aiStatus of ["fallback", "not_used"]) {
    const missing = { ...retained, requirementId: "absent", evidence: null, evidenceList: [],
      aiCitationIds: [], aiExplanation: null, aiStatus };
    const value = { ...repaired, items: [retained, missing] };
    const header = renderToStaticMarkup(React.createElement(PaperHeader, { report: value, student: true }));
    assert.match(header, /1 项采用了 DeepSeek 的解读 · 1 项没找到相关材料/);
    assert.doesNotMatch(header, /未核验通过/);
  }
});

test("the saved method never presents mock, rules or provider errors as accepted AI", () => {
  const show = changes => renderToStaticMarkup(React.createElement(PaperHeader, {
    report: { ...report, items: [retained], ...changes }, student: true,
  }));
  for (const [changes, label] of [
    [{ analysisMode: "rules", aiProcess: { skippedReason: "consent_not_granted" } }, /站内判断/],
    [{ analysisMode: "rules", aiProcess: { skippedReason: "no_evidence" } }, /没有可供 AI 核对的项目片段/],
    [{ analysisMode: "rules", aiProcess: { skippedReason: "usage_budget" } }, /站内判断 · AI 用量不足/],
    [{ aiProvider: "mock" }, /示例记录 · 未调用真实 AI/],
    [{ aiFallbackUsed: true, aiProcess: { fallbackReason: "timeout" } }, /AI 请求超时 · 站内判断/],
    [{ items: [{ ...retained, aiCitationIds: ["R1-E9"] }] }, /1 项 AI 未核验通过/],
  ]) {
    const html = show(changes);
    assert.match(changes.items ? html : html.replace(/<details.*?<\/details>/s, ""), label);
    assert.doesNotMatch(html, /采用了 (?:DeepSeek|AI) 的解读|实时调用/);
  }
});

test("the first link opens the file actually cited even when another source precedes it", () => {
  const other = { ...source, citationId: "R1-E2", filePath: "before.py", projectFileId: "before" };
  const entry = { ...retained, evidenceList: [other, source] };
  const html = renderToStaticMarkup(React.createElement(Reading, {
    report: { ...report, items: [entry] }, item: entry, canOpenMaterial: true, filter: "all", origin: "",
  }));
  assert.match(html, /class="report-source-links".*href="#report-materials\/api-check\/2"[^>]*>AI 引用 · check.py.*其余 1 处来源.*before.py/s);
});

test("a checked item on a partially recovered student report keeps its own explanation, action and source", () => {
  const snapshot = JSON.stringify(repaired);
  const props = { report: repaired, item: retained };
  const html = renderToStaticMarkup(React.createElement(Reading, { ...props, canOpenMaterial: true, filter: "all" }));
  assert.match(html, /模型解释占位/);
  assert.match(html, /check.py/);
  const supplement = renderToStaticMarkup(React.createElement(RequirementSupplementTarget, props));
  assert.match(supplement, /接口记录表/);
  assert.match(supplement, /保留状态码/);
  assert.match(supplement, /补交接口返回记录/);
  assert.equal(renderToStaticMarkup(React.createElement(AiExplanation, props)), "");
  assert.equal(JSON.stringify(repaired), snapshot);
});

for (const [testCase, reportChange, itemChange] of [
  ["full fallback", { analysisMode: "rules" }, {}],
  ["missing process", { aiProcess: undefined }, {}],
  ["provider failed", { aiProcess: {failureStage:"request"} }, {}],
  ["legacy", { evidenceContextVersion: null }, {}],
  ["mock provider", { aiProvider: "mock" }, {}],
  ["guard rejected", { guardAudit: {interceptions:[{requirementId: item.requirementId, action:"blocked_fallback"}]} }, {}],
  ["manual correction", {}, {confirmationStatus: "corrected"}],
  ["rejected", {}, {confirmationStatus: "rejected"}],
  ["non-adopted", {}, {aiStatus: "fallback"}],
  ["citation missing", {}, {aiCitationIds: []}],
  ["cross-item id", {}, {aiCitationIds: ["R2-E5"]}],
  ["duplicate citation", {}, {aiCitationIds: ["R1-E1","R1-E1"]}],
  ["inline reference out of range", {}, {aiSuggestion: "请补 R2-E5 记录"}],
]) {
  test("no partial suggestion for " + testCase, () => {
    const entry = {...retained, ...itemChange};
    const props = {report:{...repaired, ...reportChange, items: [entry]}, item:entry};
    assert.equal(renderToStaticMarkup(React.createElement(AiExplanation, {...props, applicant:true})), "");
    const supplement = renderToStaticMarkup(React.createElement(RequirementSupplementTarget, props));
    assert.doesNotMatch(supplement, /接口记录表|保留状态码|补交接口返回记录/);
  });
}

for (const { name, itemStatus, reportFallback } of [
  { name: "failed explanation", itemStatus: "failed", reportFallback: false },
  { name: "report fallback", itemStatus: "validated", reportFallback: true },
]) {
  test(`${name} preserves the saved requirement, rule judgment, source and return targets`, () => {
    const entry = { ...item, aiStatus: itemStatus };
    const html = renderToStaticMarkup(React.createElement(Reading, {
      report: { ...report, items: [entry], aiFallbackUsed: reportFallback }, item: entry,
      canOpenMaterial: true, filter: "all", origin: "/reports",
    }));

    for (const value of [entry.requirementTitle, "判断依据", entry.explanation, "check.py", "return checked_result"]) {
      assert.ok(html.includes(value), value);
    }
    assert.doesNotMatch(html, /模型解释占位/);
    if (!reportFallback) assert.match(html, /本项未采用 AI 解释/);
    assert.doesNotMatch(html, /保留规则判断|仅查关键词和规则|检索线索/);
    assert.match(html, /href="#requirement-api-check"/);
    const fileHref = html.match(/href="(\/materials\/project\/project-v1\?[^" ]+)"/)?.[1];
    assert.ok(fileHref);
    const fileLink = new URL(fileHref.replaceAll("&amp;", "&"), "http://localhost");
    assert.equal(fileLink.searchParams.get("lineStart"), "7");
    assert.equal(fileLink.searchParams.get("lineEnd"), "7");
    assert.equal(fileLink.searchParams.get("fileId"), "saved-file");
    assert.equal(materialReportReturn(Object.fromEntries(fileLink.searchParams)), "/reports/report-a?filter=all&from=%2Freports#citation-R1-E1");
  });
}
