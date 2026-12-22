// Round 10 P0-2: a finished task only offers the destination it actually saved,
// and a lost browser response is re-confirmed against the backend before any retry.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as taskNavigation from "../src/lib/task-navigation.ts";
import * as jobReturn from "../src/lib/job-return.js";
import * as processTrace from "../src/lib/process-trace.ts";
import * as taskPipeline from "../src/lib/task-pipeline.ts";
import * as analysisStatus from "../src/lib/analysis-status.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { transform } = require("sucrase");
const { resolveTaskOutcome } = taskNavigation;

const base = { id: "task-1", taskType: "resume_parse", reportId: null };

test("a saved report wins and keeps the comparison context", () => {
  const plain = resolveTaskOutcome({ ...base, taskType: "job_match", reportId: "report-a" });
  assert.deepEqual(plain, { kind: "report", primary: { label: "查看匹配报告", href: "/reports/report-a" } });
  const compared = resolveTaskOutcome({ ...base, taskType: "job_match", reportId: "report-a" }, { compareTo: "report-b", requirementId: "req-sql" });
  assert.equal(compared.primary.href, "/reports/report-a?compareBase=report-b#requirement-req-sql");
  // A saved report is stronger evidence than the declared task type.
  assert.equal(resolveTaskOutcome({ ...base, taskType: "career_plan", reportId: "report-a", resultId: "plan-x" }).kind, "report");
});

test("career plan tasks open the saved plan, falling back to the task id", () => {
  const saved = resolveTaskOutcome({ ...base, taskType: "career_plan", resultId: "plan-2026" });
  assert.deepEqual(saved, { kind: "career_plan", primary: { label: "查看职业规划", href: "/recommendations?returnPlan=plan-2026" } });
  const fallback = resolveTaskOutcome({ ...base, taskType: "career_plan" });
  assert.equal(fallback.primary.href, "/recommendations?returnPlan=task-1");
  const envelope = resolveTaskOutcome({ ...base, taskType: "career_plan", resultId: base.id });
  assert.equal(envelope.primary.href, "/recommendations?returnTask=task-1");
  // A stored plan id is itself enough evidence, even if the type is not echoed.
  assert.equal(resolveTaskOutcome({ ...base, resultId: "plan-9" }).kind, "career_plan");
});

test("material parse tasks return to the original job only for a safe job id", () => {
  for (const taskType of ["resume_parse", "project_scan", "project_parse", "material_parse"]) {
    const back = resolveTaskOutcome({ ...base, taskType }, { returnJob: "job-python-backend" });
    assert.equal(back.kind, "material_parse");
    assert.deepEqual(back.primary, { label: "回到原岗位生成报告", href: "/jobs/job-python-backend" });
    assert.deepEqual(back.secondary, { label: "查看解析后的材料", href: "/portfolio" });
    const plain = resolveTaskOutcome({ ...base, taskType });
    assert.deepEqual(plain, { kind: "material_parse", primary: { label: "返回材料，查看解析结果", href: "/portfolio" } });
  }
  for (const unsafe of ["javascript:alert(1)", "../jobs/x", "job python", "", "a".repeat(200)]) {
    const outcome = resolveTaskOutcome({ ...base, taskType: "resume_parse" }, { returnJob: unsafe });
    assert.equal(outcome.primary.label, "返回材料，查看解析结果", "unsafe returnJob must be ignored: " + unsafe);
    assert.equal(outcome.secondary, undefined);
  }
});

test("a completed task without a saved result never claims the material library", () => {
  for (const taskType of ["job_draft", "interview_practice", "application_verification", undefined]) {
    const outcome = resolveTaskOutcome({ ...base, taskType });
    assert.deepEqual(outcome, { kind: "fallback", primary: { label: "返回求职工作台", href: "/applications" } });
  }
});

/* ---------------- TaskView: lost response vs confirmed failure ---------------- */

function loadTaskView() {
  const source = readFileSync(new URL("../src/components/TaskView.tsx", import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  return code;
}
const taskViewCode = loadTaskView();

function renderTask(seed, api, search = "") {
  let cursor = 0;
  const cells = [];
  const calls = [];
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = index in seed ? seed[index] : initial;
      return [cells[index], value => { cells[index] = typeof value === "function" ? value(cells[index]) : value; }];
    },
    useEffect() {},
  };
  const modules = {
    react: hooks,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "next/navigation": { useRouter: () => ({ push: value => calls.push(["push", value]) }), useSearchParams: () => new URLSearchParams(search) },
    "@/lib/api/client": {
      errorMessage: error => error?.message ?? String(error),
      api: new Proxy(api, { get(target, key) { return (...args) => { calls.push([String(key), ...args]); return target[key](...args); }; } }),
    },
    "@/lib/analysis-status": analysisStatus,
    "@/lib/process-trace": processTrace,
    "@/lib/task-pipeline": taskPipeline,
    "@/lib/task-navigation": taskNavigation,
    "@/lib/job-return.js": jobReturn,
    "@/lib/job-return": jobReturn,
    "@/lib/demo-display-identity.js": { displayFixtureText: text => text },
    "./MatchTaskReading": { __esModule: true, default: () => null },
    "./AccessGate": { ErrorNotice: ({ message }) => React.createElement("p", { role: "alert" }, message) },
    "./MaterialContentNotice": { __esModule: true, default: () => null },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", taskViewCode)(id => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, mod, mod.exports);
  const component = mod.exports.default;
  const render = () => { cursor = 0; return component({ id: "task-lost" }); };
  return { render, calls };
}

const nodes = node => !React.isValidElement(node) ? []
  : [node, ...React.Children.toArray(node.props?.children).flatMap(nodes)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node)
  : React.Children.toArray(node?.props?.children).map(text).join("");
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function failedTask(overrides = {}) {
  return {
    id: "task-lost", taskType: "job_match", status: "failed", progress: 100,
    currentStep: "处理结束", errorMessage: "浏览器未收到最终结果", totalCostRmb: "0",
    createdAt: "2026-12-06T00:00:00Z", startedAt: null, completedAt: null,
    reportId: null, steps: [], matchExternalAiConsent: false, ...overrides,
  };
}

test("a failed explanation returns to the saved source, never the query or a generic resubmit", () => {
  const source = "ac532731-68c1-405e-aeb8-4d39292a4053";
  const view = renderTask({ 0: failedTask({ explanationSourceReportId: source }) }, {}, "compareTo=other");
  const tree = view.render();
  assert.equal(nodes(tree).find(node => text(node) === "返回原报告" && node.props.href)?.props.href,
    `/reports/${source}`);
  assert.doesNotMatch(text(tree), /重试此任务/);
  assert.deepEqual(view.calls, []);
});

test("failed or stopped external analysis must go through the job again, with no resend on reload", () => {
  for (const status of ["failed", "cancelled"]) {
    for (const consent of [true, undefined, null]) {
      const view = renderTask({ 0: failedTask({ status, matchExternalAiConsent: consent, matchJobId: "job-2" }) }, {}, "returnJob=different-job");
      for (let i = 0; i < 2; i++) {
        const tree = view.render();
        assert.equal(nodes(tree).find(n => text(n) === "返回岗位重新确认" && n.props.href)?.props.href, "/jobs/job-2#job-match");
        assert.doesNotMatch(text(tree), /重试此任务/);
      }
      assert.deepEqual(view.calls, []);
    }
  }
});

test("a confirming read may reveal an external task, so it cannot auto-retry", async () => {
  const view = renderTask({ 0: failedTask() }, { getAnalysisTask: async () => failedTask({ matchExternalAiConsent: true, matchJobId: "../bad" }) });
  nodes(view.render()).find(n => n.type === "button" && text(n) === "重试此任务").props.onClick();
  await tick();
  assert.deepEqual(view.calls.map(call => call[0]), ["getAnalysisTask"]);
  assert.ok(nodes(view.render()).some(n => n.props.href === "/jobs"));
});

test("retry first re-reads the backend; a completed task opens its saved result without retryTask", async () => {
  const completed = failedTask({ status: "completed", progress: 100, errorMessage: null, reportId: "report-saved" });
  const api = {
    getAnalysisTask: async () => completed,
    retryTask: async () => { throw new Error("retryTask must not run for a completed task"); },
  };
  const view = renderTask({ 0: failedTask() }, api);
  let tree = view.render();
  const retryButton = nodes(tree).find(node => node.type === "button" && text(node) === "重试此任务");
  assert.ok(retryButton, "a failed task still offers retry");
  retryButton.props.onClick();
  await tick();
  tree = view.render();
  assert.deepEqual(view.calls.map(call => call[0]), ["getAnalysisTask"], "only the confirming read ran");
  const names = nodes(tree).map(node => text(node));
  assert.ok(names.some(value => value === "查看匹配报告"), "the saved report link appears after the re-read");
  const link = nodes(tree).find(node => node.props?.href === "/reports/report-saved");
  assert.ok(link, "the saved report link appears after the re-read");
  assert.equal(text(link), "查看匹配报告");
  assert.doesNotMatch(nodes(renderTask({ 0: completed }, api).render()).map(text).join("|"), /重试此任务/);
});

test("a confirmed failure retries the same task and touches no material version", async () => {
  const stillFailed = failedTask();
  const api = {
    getAnalysisTask: async () => stillFailed,
    retryTask: async () => ({ taskId: "task-lost", status: "running" }),
  };
  const view = renderTask({ 0: failedTask() }, api);
  const retryButton = nodes(view.render()).find(node => node.type === "button" && text(node) === "重试此任务");
  retryButton.props.onClick();
  await tick();
  assert.deepEqual(view.calls.map(call => call[0]), ["getAnalysisTask", "retryTask"], "retry reuses the saved task id");
  assert.equal(view.calls[1][1], "task-lost");
  const html = nodes(view.render()).map(text).join("|");
  assert.match(html, /重试会复用原材料版本/, "the retry copy still promises the original versions");
});

test("a still-running task is adopted instead of retried", async () => {
  const api = {
    getAnalysisTask: async () => failedTask({ status: "running", progress: 40, currentStep: "正在分析" }),
    retryTask: async () => { throw new Error("retryTask must not run while the task is running"); },
  };
  const view = renderTask({ 0: failedTask() }, api);
  nodes(view.render()).find(node => node.type === "button" && text(node) === "重试此任务").props.onClick();
  await tick();
  assert.deepEqual(view.calls.map(call => call[0]), ["getAnalysisTask"]);
  assert.ok(nodes(view.render()).some(node => node.props?.task?.status === "running"));
});

test("a lost connection states that the backend status is being re-confirmed", () => {
  const rechecking = renderTask({ 0: failedTask({ status: "running" }), 5: "rechecking" }, {}).render();
  assert.match(nodes(rechecking).map(text).join("|"), /连接中断或超时，正在重新确认后端任务状态…/);
  const settled = renderTask({ 0: failedTask({ status: "completed", reportId: "r" }), 5: "rechecking" }, {}).render();
  assert.doesNotMatch(nodes(settled).map(text).join("|"), /连接中断或超时/);
});

test("a completed parse inside the portfolio task page keeps the job return context", () => {
  const parse = failedTask({ taskType: "resume_parse", status: "completed", progress: 100, errorMessage: null });
  const api = { getAnalysisTask: async () => parse, retryTask: async () => assert.fail("no retry") };
  const withJob = nodes(renderTask({ 0: parse }, api, "returnJob=job-python-backend&jobTitle=Python+%E5%90%8E%E7%AB%AF%E5%AE%9E%E4%B9%A0").render());
  const primary = withJob.find(node => node.props?.href === "/jobs/job-python-backend");
  const secondary = withJob.find(node => node.props?.href === "/portfolio" && text(node) === "查看解析后的材料");
  assert.ok(primary, "the parse task offers the way back to the job");
  assert.equal(text(primary), "回到原岗位生成报告");
  assert.ok(secondary, "the parse task still links the parsed materials");
  assert.equal(text(secondary), "查看解析后的材料");
  const plain = nodes(renderTask({ 0: parse }, api).render());
  assert.ok(plain.find(node => node.props?.href === "/portfolio" && text(node) === "返回材料，查看解析结果"), "without a job hint the materials link stays");
  assert.equal(plain.some(node => node.props?.href === "/jobs/job-python-backend"), false);
});
