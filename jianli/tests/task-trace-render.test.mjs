import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import * as jobReturn from "../src/lib/job-return.js";
import * as taskNavigation from "../src/lib/task-navigation.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");

function load(path, modules) {
  const loaded = { exports: {} };
  const code = transform(readFileSync(new URL(path, import.meta.url), "utf8"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, loaded, loaded.exports);
  return loaded.exports;
}

function render(payload, eventType = "tool.completed", overrides = {}, search = "") {
  const task = { id: "synthetic", status: "completed", progress: 100, createdAt: "2026-10-18T00:00:00Z",
    startedAt: null, completedAt: null, steps: [{step: 1, name: "模型证据分析", eventType,
      detail: "synthetic", payload}], reportId: null, currentStep: "处理结束", ...overrides };
  let state = 0;
  const trace = load("../src/lib/process-trace.ts", {});
  const link = { __esModule: true, default: ({children, href}) => React.createElement("a", {href}, children) };
  const contentNotice = load("../src/components/MaterialContentNotice.tsx", {
    "react/jsx-runtime": require("react/jsx-runtime"), "next/link": link,
    "../lib/demo-display-identity.js": demoPresentation,
  });
  const component = load("../src/components/TaskView.tsx", {
    "react": { useEffect() {}, useState: initial => [state++ === 0 ? task : initial, () => {}] },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({children, href}) => React.createElement("a", {href}, children) },
    "next/navigation": { useRouter: () => ({push() { throw Error("unexpected navigation"); }}), useSearchParams: () => new URLSearchParams(search) },
    "@/lib/api/client": { api: {}, errorMessage: String },
    "@/lib/analysis-status": { taskUsedExternalAI: (provider, fallback) => !!provider && provider !== "rules" && !fallback },
    "@/lib/process-trace": trace,
    "@/lib/task-pipeline": load("../src/lib/task-pipeline.ts", {}),
    "@/lib/task-navigation": taskNavigation,
    "@/lib/job-return": jobReturn, "@/lib/job-return.js": jobReturn,
    "@/lib/demo-display-identity.js": { displayFixtureText: text => text },
    "./MatchTaskReading": { __esModule: true, default: () => null },
    "./AccessGate": { ErrorNotice: () => null },
    "./MaterialContentNotice": contentNotice,
  }).default;
  return renderToStaticMarkup(React.createElement(component, {id: "synthetic"}));
}

test("skipped and degraded model stages do not expose the internal event log or a success tick", () => {
  for (const [payload, text] of [
    [{provider: "rules", skippedReason: "not-consented"}, "未调用模型"],
    [{provider: "deepseek", fallbackUsed: true}, "AI 结果未采用"],
  ]) {
    const html = render(payload);
    assert.doesNotMatch(html,/实际处理记录|原始阶段记录/);
    assert.ok(!html.includes(text) || payload.fallbackUsed);
    assert.ok(!html.includes("✓"));
    assert.ok(!html.includes("text-emerald") && !html.includes("text-amber"));
    assert.ok(!html.includes("实际处理时长"));
  }
});

test("completed AI gets an accurate summary without showing the internal event tick", () => {
  assert.match(render({provider: "deepseek", fallbackUsed: false}), /AI 解释已参与/);
  assert.doesNotMatch(render({provider: "deepseek", fallbackUsed: false}), /✓|实际处理记录/);
  assert.ok(!render({}, "verification.unavailable").includes("✓"));
});

test("actual task page at 25 percent does not label an unobserved AI result as rules", () => {
  const html = render({}, "tool.completed", {
    status: "running", progress: 25, steps: [], currentStep: "正在读取材料并检索候选证据",
  });
  assert.match(html, /25%/);
  assert.match(html, /正在读取材料并检索候选证据/);
  assert.match(html, /处理中，外部 AI 调用结果待确认/);
  assert.match(html, /进度连接/);
  assert.doesNotMatch(html, /规则模式|AI 解释已参与/);
  assert.match(render({provider: "deepseek", fallbackUsed: false}), /AI 解释已参与/);
  assert.doesNotMatch(render({provider: "rules", skippedReason: "consent_not_granted"}), /规则模式|AI 结果未采用/);
  assert.match(render({provider: "deepseek", fallbackUsed: true}), /AI 结果未采用/);
});

test("completed matching opens its report beside the heading and keeps comparison context", () => {
  const html = render({}, "tool.completed", {taskType: "job_match", reportId: "saved-report"}, "compareTo=original&sourceRequirement=python");
  assert.match(html, /href="\/reports\/saved-report\?compareBase=original#requirement-python">查看匹配报告/);
  assert.doesNotMatch(html, /task-status-section|task-progress-done/);
  assert.equal([...html.matchAll(/查看匹配报告/g)].length, 1);
  assert.doesNotMatch(html, /进度连接|返回材料，查看解析结果/);
});

test("completed tasks link to the result they saved, never to a guessed destination", () => {
  for (const taskType of ["resume_parse", "project_scan", "material_parse", "project_parse"]) {
    const html = render({}, "tool.completed", {taskType});
    assert.match(html, /href="\/portfolio">返回材料，查看解析结果[^]*<progress/);
    assert.equal([...html.matchAll(/返回材料，查看解析结果/g)].length, 1);
    assert.doesNotMatch(html, /进度连接/);
  }
  // A saved career plan opens the plan, falling back to the task id when needed.
  const plan = render({}, "tool.completed", {taskType: "career_plan"});
  assert.match(plan, /处理完成<\/h2>[^]*href="\/recommendations\?returnPlan=synthetic">查看职业规划/);
  const savedPlan = render({}, "tool.completed", {taskType: "career_plan", resultId: "plan-saved"});
  assert.match(savedPlan, /href="\/recommendations\?returnPlan=plan-saved">查看职业规划/);
  // A generic completed task is not a material parse; it goes back to the workbench.
  const generic = render({}, "tool.completed", {taskType: "job_draft"});
  assert.match(generic, /处理完成<\/h2>[^]*href="\/applications">返回求职工作台/);
  assert.doesNotMatch(generic, /返回材料，查看解析结果/);
  const failed = render({}, "tool.completed", {status: "failed", errorMessage: "解析失败原因"});
  assert.match(failed, /解析失败原因[^]*进度连接[^]*重试此任务/);
  const cancelled = render({}, "tool.completed", {status: "cancelled"});
  assert.match(cancelled, /已取消[^]*进度连接/);
  assert.doesNotMatch(cancelled, /查看匹配报告|返回材料，查看解析结果|重试此任务/);
});

test("local semantic fallback is scoped to retrieval while the real final model result stays visible", () => {
 const original="本地语义模型不可用，已保留词法检索与规则报告";
 const stages=[{step:1,name:"本地语义文档检索",detail:original,eventType:"tool.completed",payload:{}},
  {step:2,name:"模型证据分析",detail:"deepseek-flash完成5项解释",eventType:"tool.completed",payload:{provider:"deepseek",fallbackUsed:false}}];
 const before=JSON.stringify(stages);
 const html=render({},"tool.completed",{steps:stages});
 assert.match(html,/AI 解释已参与/); assert.doesNotMatch(html,/本地语义检索不可用，本阶段保留词法检索/);
 assert.doesNotMatch(html,/原始阶段记录|本地语义模型不可用，已保留词法检索与规则报告/);
 assert.equal(JSON.stringify(stages),before);
 const withoutModel=render({},"tool.completed",{steps:[stages[0]]});
 assert.match(withoutModel,/未记录模型处理结果/);assert.doesNotMatch(withoutModel,/AI 解释已参与/);
});
