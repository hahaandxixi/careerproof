import { jobWorkspaceNextStep } from "../src/lib/job-workspace-next-step.ts";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import { applicationReplyInfo } from "../src/lib/application-display.ts";
import { reportVersionHref } from "../src/lib/report-navigation.ts";
import * as reportTimestampModule from "../src/lib/report-timestamp.ts";
import { readWorkspace, saveWorkspace } from "../src/lib/workspace.ts";
// Real component SSR with controlled saved state. Effects/network are deliberately
// not executed; this does not verify late responses, identity races or browser behavior.
import test from "node:test";
import { displayIdentity } from "../src/lib/demo-display-identity.js";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const component = process.env.CAREERPROOF_HOME_REVIEW_SOURCE || new URL("../src/components/HomeWorkspace.tsx", import.meta.url);
const source = readFileSync(component, "utf8");
const styleSheet = { __esModule: true, default: new Proxy({}, { get: (_target, key) => String(key) }) };

function loadComponent(source, modules) {
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
  return mod.exports.default;
}

function render(role, { status = "authenticated" } = {}) {
  const modules = {
    react: { ...React, useEffect: () => {} },
    "@/lib/demo-display-identity.js": demoPresentation,
    "next/navigation": { useRouter: () => ({ replace() {} }) },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/api/client": {
      api: { listEnterprises: async () => [] },
      errorMessage: String,
      request: async () => { throw new Error("SSR must not request data"); },
    },
    "@/lib/departments": {
      joinTeam: async () => { throw new Error("SSR must not join"); },
    },
    "@/lib/scheduling": { listRequests: async () => [], workspaceJobs: async () => [] },
    "@/lib/workspace": { readWorkspace, saveWorkspace },
    "./EnterpriseWorkspace.module.css": styleSheet,
    "./IdentityKeyReceipt": { __esModule: true, default: () => null },
    "./ReviewQueue": { __esModule: true, default: () => null },
    "./IdentityName": { __esModule: true, default: ({name,identityId}) => {const value=displayIdentity(name,identityId);return value.isExample ? `${value.name} · 示例` : name;} },
    "./AuthProvider": { useAuth: () => ({ user: role ? { id: "synthetic", displayName: "当前用户", role } : null, status, reload() {} }) },
  };
  modules["./EnterpriseWorkspace"] = {
    __esModule: true,
    default: loadComponent(readFileSync(new URL("../src/components/EnterpriseWorkspace.tsx", import.meta.url), "utf8"), modules),
  };
  return renderToStaticMarkup(React.createElement(loadComponent(source, modules), null, "公共介绍"));
}

test("the workspace names the company and job of the exact saved reply without repeating the reply time", () => {
  const replyAt = "2026-11-16T02:01:25Z";
  const reply = { id: "application-b", jobId: "same-title-job-b", jobTitle: "数据工程实习生", companyName: "松云科技",
    replyKind: "continue", events: [{ type: "replied", at: replyAt }] };
  const task = { status: "running", taskId: "existing-task", originalFilename: "演示学生（合成演示）.pdf", createdAt: replyAt };
  const values = [{ reply, replyCount: 1, report: null, versions: [task], tasksIncomplete: false }, { planId: "saved-plan", recommendations: [] }, false, 0];
  let cursor = 0;
  const component = loadComponent(readFileSync(new URL("../src/components/JobWorkspaceNextStep.tsx", import.meta.url), "utf8"), {
    react: { ...React, useState: () => [values[cursor++], () => {}], useEffect() {}, useRef: value => ({ current: value }) },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/api/client": { api: {} },
    "@/lib/application-display": { applicationReplyInfo },
    "@/lib/api/domain": { CATEGORY_LABELS: {} },
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/job-workspace-next-step": { jobWorkspaceNextStep },
    "@/lib/report-navigation": { reportVersionHref },
    "@/lib/report-timestamp": reportTimestampModule,
    "./JobWorkspaceNextStep.module.css": { __esModule: true, default: { priority: "priority", history: "history", cta: "cta", replyCard: "replyCard", direction: "direction", footer: "footer" } },
  });
  const opened = [];
  const tree = component({ refreshVersion: 0, workspaceHref: "/applications?q=SQL&view=action&page=2", onOpenReply: id => opened.push(id), onViewReplies: assert.fail });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /松云科技 · 数据工程实习生/);
  assert.doesNotMatch(html, /<time/);
  for (const [raw, expected] of [
    ["2026-12-15T17:31:14.123456", "2026-12-15T17:31:14.123456Z"],
    ["2026-12-15T17:31:14Z", "2026-12-15T17:31:14Z"],
    ["2026-12-16T01:31:14+08:00", "2026-12-16T01:31:14+08:00"],
  ]) {
    cursor = 0;
    values[0] = { ...values[0], report: {id: "report-a", jobId: reply.jobId, jobTitle: reply.jobTitle, createdAt: raw} };
    const dated = renderToStaticMarkup(component({refreshVersion: 0, workspaceHref: "/applications"}));
    assert.ok(dated.includes(expected));
    assert.ok(dated.includes(new Date(expected).toLocaleDateString("zh-CN")));
  }
  for (const raw of ["", "not-a-date"]) {
    cursor = 0;
    values[0] = { ...values[0], report: {id: "report-a", jobId: reply.jobId, jobTitle: reply.jobTitle, createdAt: raw} };
    const invalid = renderToStaticMarkup(component({refreshVersion: 0, workspaceHref: "/applications"}));
    assert.doesNotMatch(invalid, /<time|Invalid Date/);
  }
  assert.match(html, /href="\/tasks\/existing-task"/);
  assert.match(html, /正在处理 · 林知远\.pdf/);
  assert.doesNotMatch(html, /演示学生|合成演示/);
  const walk = node => !React.isValidElement(node) ? [] : [node, ...React.Children.toArray(node.props.children).flatMap(walk)];
  const priority = walk(tree).filter(node => node.props.className === "job-workspace-action priority");
  assert.equal(priority.length, 1);
  assert.ok(walk(priority[0]).some(node => node.props.children === "查看企业回复"));
  assert.ok(!walk(priority[0]).some(node => node.props.href === "/tasks/existing-task"));
  const planLink = walk(tree).find(node => node.props.id === "workspace-career-plan");
  const plan = new URL(planLink.props.href, "http://localhost");
  assert.equal(plan.searchParams.get("returnPlan"), "saved-plan");
  assert.equal(plan.searchParams.get("from"), "/applications?q=SQL&view=action&page=2#workspace-career-plan");
  walk(tree).find(node => node.type === "button" && node.props.children === "查看企业回复").props.onClick();
  assert.deepEqual(opened, [reply.id]);
  const current = { ...reply, replyText: "请补充材料" };
  values[0] = { ...values[0], reply: current, replyCount: 2, versions: [] };
  for (const [openedApplication, expected] of [
    [current, false],
    [{ ...current, id: "another-application" }, true],
    [{ ...current, replyText: "此前的回复" }, true],
    [{ ...current, events: [{ type: "replied", at: "2026-11-16T01:01:25Z" }] }, true],
  ]) {
    cursor = 0;
    const html = renderToStaticMarkup(component({ openedApplication, workspaceHref: "/applications" }));
    assert.equal(html.includes("查看企业回复"), expected);
    assert.match(html, /全部回复与结果/);
    assert.match(html, /职业推荐/);
  }
});

test("a failed read does not present an unknown workspace as empty", () => {
  const unknown = jobWorkspaceNextStep({ versions: [], incomplete: true });
  assert.equal(unknown.action, "重试读取");
  assert.equal(unknown.href, undefined);
  assert.deepEqual(jobWorkspaceNextStep({ versions: [], incomplete: false }), {description:"暂无待处理事项。", href:"/portfolio", action:"准备材料"});
  assert.deepEqual(jobWorkspaceNextStep({ versions: [{status:"completed", createdAt:"2026-11-12"}], incomplete:false }), {description:"暂无待处理事项。", href:"/jobs", action:"发现岗位"});
});

test("a saved material task is surfaced even without an application", () => {
  const failed = {status:"failed", taskId:"task-a", originalFilename:"项目.zip", createdAt:"2026-11-12"};
  const next = jobWorkspaceNextStep({ versions: [failed], incomplete: true });
  assert.deepEqual(next, { description:"处理失败 · 项目.zip", href:"/tasks/task-a", action:"处理上传问题" });
  const html = render("student");
  assert.match(html,/正在打开求职工作台/);
  assert.doesNotMatch(html,/最近报告|未读消息|快捷入口|企业工作台|公共介绍/);
});

test("every active material status uses the display filename", () => {
  const version = { taskId: "material-task", createdAt: "2026-11-12", originalFilename: "演示学生（合成演示）.pdf" };
  for (const [status, label] of [["pending", "等待处理"], ["running", "正在处理"], ["failed", "处理失败"]]) {
    const next = jobWorkspaceNextStep({ versions: [{ ...version, status }], incomplete: false });
    assert.equal(next.description, `${label} · 林知远.pdf`);
    assert.equal(next.href, "/tasks/material-task");
  }
  const next = jobWorkspaceNextStep({ versions: [{ ...version, status: "failed", originalFilename: null }], incomplete: false });
  assert.equal(next.description, "处理失败 · 已上传材料");
});

test("signed-in enterprise lands on the home shell and the real workspace chooses from verified memberships", () => {
  const html = render("enterprise");
  assert.match(html, /正在读取企业身份/);
  assert.ok(!html.includes("公共介绍"));
  for (const href of ["/portfolio", "/reports", "/jobs/mine", "/jobs/new", "/jobs/owned-job/applications"]) {
    assert.ok(!html.includes(`href="${href}"`));
  }
});

test("admin uses its own allowed entries and cannot be rendered as an enterprise workspace", () => {
  const html = render("admin");
  assert.ok(html.includes("管理员工作区"));
  assert.ok(html.includes('href="/jobs"'));
  assert.ok(html.includes('href="/reports"'));
  assert.ok(!html.includes("企业工作台"));
  assert.ok(!html.includes('href="/jobs/mine"'));
  assert.ok(!html.includes('href="/jobs/new"'));
});

test("authentication loading and error never render the saved identity as confirmed", () => {
  const loading = render("student", { status: "loading" });
  assert.ok(loading.includes("正在读取你的工作区"));
  assert.ok(!loading.includes("当前用户"));
  const error = render("student", { status: "error" });
  assert.ok(error.includes("暂时无法确认登录状态"));
  assert.ok(error.includes("公共介绍"));
  assert.ok(!error.includes("当前用户"));
});

test("legacy growth cannot supply the current task and the report lookup only requests product history",()=>{
  const next = readFileSync(new URL("../src/components/JobWorkspaceNextStep.tsx", import.meta.url),"utf8");
  assert.doesNotMatch(next,/listGrowthTasks|\/growth|api.notifications/);
  assert.match(next,/myApplications\(1, 3, undefined, \{ view: "action" \}\)/);
  assert.match(next,/listReports\(1, 1, \{ scope: "product", view: "jobs" \}\)/);
});

const workspaceSource = readFileSync(new URL("../src/components/JobWorkspaceNextStep.tsx", import.meta.url), "utf8");
const workspaceModules = react => ({
  react,
  "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
  "@/lib/api/client": { api: {} },
  "@/lib/application-display": {
    applicationReplyInfo,
    latestApplicationAction: () => undefined,
    RESULT_LABELS: { passed: "面试通过", declined: "面试未通过", closed_without_interview: "未面试结束" },
  },
  "@/lib/api/domain": { CATEGORY_LABELS: {} },
  "@/lib/demo-display-identity.js": demoPresentation,
  "@/lib/job-workspace-next-step": { jobWorkspaceNextStep },
  "@/lib/report-navigation": { reportVersionHref },
  "@/lib/report-timestamp": reportTimestampModule,
  "./JobWorkspaceNextStep.module.css": { __esModule: true, default: { priority: "priority", history: "history", cta: "cta", replyCard: "replyCard", direction: "direction", footer: "footer" } },
});

function workspaceHtml(workspace, openedApplication) {
  let cursor = 0;
  const values = [workspace, null, false, 0];
  const component = loadComponent(workspaceSource, workspaceModules({
    ...React, useState: () => [values[cursor++], () => {}], useEffect() {}, useRef: value => ({ current: value }),
  }));
  return renderToStaticMarkup(component({ refreshVersion: 0, workspaceHref: "/applications", onOpenReply() {}, onViewReplies() {}, openedApplication }));
}

const walkNodes = node => !React.isValidElement(node) ? [] : [node, ...React.Children.toArray(node.props.children).flatMap(walkNodes)];

test("only the same application's identical reply with an exact valid time is deduplicated", () => {
  const at = "2026-11-16T02:01:25Z";
  const reply = { id: "application-a", jobId: "job-a", jobTitle: "数据分析实习生", companyName: "松云科技",
    replyText: "请补充材料", replyKind: "continue", events: [{ type: "replied", at }] };
  const workspace = { reply, replyCount: 1, report: null, versions: [], tasksIncomplete: false };
  assert.doesNotMatch(workspaceHtml(workspace, reply), /查看企业回复/);
  const deduped = workspaceHtml(workspace, reply);
  assert.match(deduped, /暂无报告/);
  assert.match(deduped, /href="\/portfolio"/);
  for (const openedApplication of [
    { ...reply, id: "another-application" },
    { ...reply, replyText: "此前的回复" },
    { ...reply, replyKind: "interview" },
    { ...reply, events: [{ type: "replied", at: "2026-11-16T02:01:26Z" }] },
    { ...reply, events: [{ type: "replied", at: "2026-11-16T02:01:25.123456Z" }] },
    { ...reply, events: [] },
    { ...reply, events: [{ type: "replied", at: "not-a-date" }] },
    { ...reply, events: [{ type: "replied", at: "2026-11-16T02:01:25.123456Z" }], finalResult: { kind: "passed", at } },
    { ...reply, replyText: "" },
  ]) {
    assert.match(workspaceHtml(workspace, openedApplication), /查看企业回复/);
  }
  const missingTime = { ...workspace, reply: { ...reply, events: [] } };
  assert.match(workspaceHtml(missingTime, { ...reply, events: [] }), /查看企业回复/);
  const invalidTime = { ...workspace, reply: { ...reply, events: [{ type: "replied", at: "not-a-date" }] } };
  assert.match(workspaceHtml(invalidTime, { ...reply, events: [{ type: "replied", at: "not-a-date" }] }), /查看企业回复/);
});

test("a final result is deduplicated only for the same application, kind and exact valid time", () => {
  const at = "2026-11-16T02:01:25Z";
  const result = { id: "application-result", jobId: "job-r", jobTitle: "后端实习生", companyName: "云杉科技",
    finalResult: { kind: "passed", at }, events: [{ type: "replied", at }] };
  const workspace = { reply: result, replyCount: 2, report: null, versions: [], tasksIncomplete: false };
  const deduped = workspaceHtml(workspace, { ...result, finalResult: { kind: "passed", at: "2026-11-16T10:01:25+08:00" } });
  assert.doesNotMatch(deduped, /查看招聘结果/);
  assert.match(deduped, /全部回复与结果/);
  assert.match(deduped, /暂无报告/);
  assert.match(deduped, /href="\/portfolio"/);
  for (const openedApplication of [
    { ...result, id: "another-application" },
    { ...result, finalResult: { kind: "declined", at } },
    { ...result, finalResult: { kind: "passed", at: "2026-11-16T02:01:26Z" } },
    { ...result, finalResult: { kind: "passed", at: "not-a-date" } },
    { ...result, finalResult: undefined },
    { ...result, finalResult: null },
  ]) {
    assert.match(workspaceHtml(workspace, openedApplication), /查看招聘结果/);
  }
});

test("a focused reply button survives deduplication until blur without losing the next-step entry", () => {
  const at = "2026-11-16T02:01:25Z";
  const reply = { id: "application-focus", jobId: "job-focus", jobTitle: "前端实习生", companyName: "青禾科技",
    replyKind: "interview", replyText: "请参加面试", events: [{ type: "replied", at }] };
  const values = [{ reply, replyCount: 1, report: null, versions: [], tasksIncomplete: false }, null, false, 0];
  const refs = [];
  let cursor = 0;
  let refCursor = 0;
  const component = loadComponent(workspaceSource, workspaceModules({
    ...React,
    useState(initial) {
      const index = cursor++;
      if (index >= values.length) values[index] = initial;
      return [values[index], update => { values[index] = typeof update === "function" ? update(values[index]) : update; }];
    },
    useEffect() {},
    useRef(initial) {
      const index = refCursor++;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index];
    },
  }));
  const render = props => {
    cursor = 0;
    refCursor = 0;
    return component({ refreshVersion: 0, workspaceHref: "/applications", onOpenReply() {}, onViewReplies() {}, ...props });
  };
  const replyButton = tree => walkNodes(tree).find(node => node.type === "button" && ["查看企业回复", "查看招聘结果"].includes(node.props.children));
  let tree = render({});
  const button = replyButton(tree);
  assert.ok(button);
  button.props.onFocus();
  tree = render({ openedApplication: reply });
  assert.ok(replyButton(tree), "the focused button must remain mounted when deduplication becomes eligible");
  replyButton(tree).props.onBlur();
  tree = render({ openedApplication: reply });
  assert.equal(replyButton(tree), undefined);
  const html = renderToStaticMarkup(tree);
  assert.match(html, /暂无报告/);
  assert.match(html, /href="\/portfolio"/);
});
