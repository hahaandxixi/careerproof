// Render the task reader against checkpoint data sent by this task, before a report exists.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as displayIdentity from "../src/lib/demo-display-identity.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const wrap = fn => ({ __esModule: true, default: fn });
const code = transform(readFileSync(new URL("../src/components/MatchTaskReading.tsx", import.meta.url), "utf8"),
  { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
const revision = { kind: "project", id: "version-2", title: "CSV 入库管道", versionNumber: 2 };
const evidence = { projectVersionId: revision.id, projectFileId: "file-2", filePath: "pipeline.py", lineStart: 10, lineEnd: 12, snippet: "raise ValueError()", citationId: "R1-E1" };
const item = { requirementId: "req", requirementTitle: "校验必填字段", claimText: "处理输入数据", verdict: "supported", evidenceList: [evidence], aiExplanation: "本次模型返回的解释", aiStatus: "validated", aiCitationIds: ["R1-E1"] };

function load(relative, modules = {}) {
  const mod = { exports: {} };
  const js = transform(readFileSync(new URL(relative, import.meta.url), "utf8"), { transforms: ["typescript", "imports"] }).code;
  new Function("require", "module", "exports", js)(id => modules[id], mod, mod.exports);
  return mod.exports;
}
const readingHelpers = load("../src/lib/match-task-preview.ts", {
  "./analysis-status": load("../src/lib/analysis-status.ts"),
  "./report-workspace": load("../src/lib/report-workspace.ts"),
  "./report-citations": load("../src/lib/report-citations.ts"),
});
const pipeline = load("../src/lib/task-pipeline.ts");
function render(preview, { role = "student", status = "running", progress = 55, currentStep = null, saved, search = "" } = {}) {
  const mod = { exports: {} };
  let state = 0;
  const modules = {
    react: { useEffect() {}, useState(initial) { return [state++ === 0 ? saved ?? null : initial, () => {}]; } },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": wrap(({ children, ...props }) => React.createElement("a", props, children)),
    "next/navigation": { useSearchParams: () => new URLSearchParams(search) },
    "@/lib/api/client": {}, "@/lib/task-pipeline": pipeline,
    "@/lib/demo-display-identity.js": displayIdentity,
    "@/lib/match-task-preview": readingHelpers,
    "@/lib/source-label": { sourceLocationId: (_, source) => source.citationId, sourceRelativePath: source => source.filePath },
    "@/lib/material-report-link": { materialReportContext: () => new URLSearchParams({reportId:"r"}) },
    "@/lib/verdict-display.js": { VERDICT_LABELS: { supported: "有证据支持" } },
    "./AuthProvider": { useAuth: () => ({ user: { role } }) },
    "./AccessGate": { ErrorNotice: () => null },
    "./EvidenceSnippet": wrap(({ evidence: source }) => React.createElement("pre", null, source.snippet)),
  };
  new Function("require", "module", "exports", code)(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
  return renderToStaticMarkup(React.createElement(mod.exports.default, { task: { id: "task", taskType:"job_match", status, progress, currentStep, steps:[], reportId: status === "completed" ? "r" : null, matchPreview: preview } }));
}
const preview = { materials: [revision], jobTitle: "数据工程师", items: [item], provider: "deepseek", fallbackUsed: false };
const report = { ...preview, taskId: "task", id: "r", aiProvider: "deepseek", aiFallbackUsed: false, analysisMode: "ai_evidence" };
const complete = (saved = report, search = "", role = "student") => render(null, { role, saved, search, status: "completed", progress: 100 });

test("running match shows only stage and a genuine cited finding, never the expanded reader or reports", () => {
  const html = render(preview);
  for (const text of ["数据工程师","岗位匹配阶段","DeepSeek 发现","pipeline.py · 第 10–12 行","本次模型返回的解释"]) assert.ok(html.includes(text), text);
  assert.doesNotMatch(html, /本次使用的材料|raise ValueError|查看本次依据|选择岗位要求|本轮耗时/);
});

test("progress alone, fallback, empty, unreadable, foreign and unresolved citations never establish AI participation", () => {
  for (const bad of [
    null, { ...preview, provider: null }, { ...preview, fallbackUsed:true }, { ...preview, materials:[] },
    ...[{ aiExplanation:" " }, { aiStatus:"pending" }, { aiCitationIds:[] }, { aiCitationIds:["R1-E2"] },
      { aiExplanation:"证据来自 R1-E9。" }, { evidenceList:[{ ...evidence, lineEnd:0 }] }].map(change => ({ ...preview, items:[{ ...item, ...change }] })),
  ]) {
    const html = render(bad, { progress:85 });
    assert.doesNotMatch(html, /DeepSeek|本次模型返回的解释|data-match-ai-finding/);
  }
});

test("terminal tasks with a cleared preview restore the verified saved finding only for the same task and report", () => {
  assert.match(complete(), /DeepSeek 发现/);
  assert.doesNotMatch(complete(), /id="match-task-reading"|raise ValueError/);
  assert.doesNotMatch(complete({...report, taskId:"other"}), /DeepSeek|本次模型返回的解释/);
  assert.doesNotMatch(complete({...report, id:"other"}), /DeepSeek|本次模型返回的解释/);
  assert.doesNotMatch(complete({...report, aiFallbackUsed:true}), /DeepSeek|本次模型返回的解释/);
});

test("explicit details and a restored requirement deep link retain the selected version, source and permissions", () => {
  for (const search of ["details=1", "item=req&citation=R1-E1"]) {
    const html=complete(report,search);
    for (const text of ["CSV 入库管道", "v2", "pipeline.py", "第 10–12 行", "raise ValueError()", "AI 对这条要求的解释"]) assert.ok(html.includes(text), text);
    assert.match(html, /href="\/materials\/project\/version-2\?reportId=r&amp;fileId=file-2&amp;lineStart=10&amp;lineEnd=12"/);
    assert.doesNotMatch(complete(report,search,"admin"), /href="\/materials\/project/);
  }
});

test("only an entire known pack heading is treated as metadata instead of resume work", () => {
  const show = claimText => complete({ ...report, items: [{ ...item, claimText }] }, "details=1");
  for (const { caseId, resume } of displayIdentity.demoCaseNames) {
    const heading = `测试案例：${caseId} ${resume}；简历版本：v1`;
    assert.ok(show(heading).includes("这条简历记录未提供具体工作内容。"));
    const meaningful = heading + "。负责订单入库。";
    assert.ok(show(meaningful).includes(meaningful));
  }
  const other = "测试案例：CP01 修复上线故障；简历版本：v1";
  assert.ok(show(other).includes(other));
});

test("before a confirmed model call the page stays neutral, and a running fallback cannot claim report persistence", () => {
  const notUsed = { ...preview, provider:null, items:[{ ...item, aiStatus:"pending" }] };
  const waiting = render(notUsed, { currentStep:"等待可用的模型调用名额" });
  assert.doesNotMatch(waiting, /AI 正在对照|DeepSeek/);
  assert.match(render(notUsed, { currentStep:"正在调用模型分析证据与评级判据" }), /AI 正在对照材料/);
  assert.match(render({ ...preview, fallbackUsed:true }, {progress:85}), /本次按站内规则核对，正在整理报告/);
});
