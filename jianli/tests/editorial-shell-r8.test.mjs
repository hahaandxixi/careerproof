// Round 8 editorial pages: one shared masthead, one white content card per
// surface, and the workbench reply rail. These tests render the real components
// with seeded state; they do not exercise network effects or browser layout.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import { jobWorkspaceNextStep } from "../src/lib/job-workspace-next-step.ts";
import { applicationReplyInfo } from "../src/lib/application-display.ts";
import { reportVersionHref } from "../src/lib/report-navigation.ts";
import { practiceBridge } from "./practice-bridge-modules.mjs";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(HERE, "../src");
const styleSheet = { __esModule: true, default: new Proxy({}, { get: (_target, key) => String(key) }) };
// Built from parts so the retired term never appears as literal product copy in the repo.
const RETIRED_STUDENT_TERM = new RegExp("学" + "生端");

function loadComponent(file, modules) {
  const source = readFileSync(path.join(SRC, file), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}

const walk = node => !React.isValidElement(node) ? []
  : [node, ...React.Children.toArray(node.props?.children).flatMap(walk)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node)
  : React.Children.toArray(node?.props?.children).map(text).join("");

test("the shared masthead renders the breadcrumb kicker, serif page title and aside action", () => {
  const { default: EditorialPageHeader } = loadComponent("components/EditorialPageHeader.tsx", {
    react: React, "react/jsx-runtime": require("react/jsx-runtime"), "./EditorialPageHeader.module.css": styleSheet,
  });
  const html = renderToStaticMarkup(React.createElement(EditorialPageHeader, {
    kicker: "职证 / 求职者端",
    title: "求职工作台",
    subtitle: "先处理需要你确认的事。",
    aside: React.createElement("a", { href: "#start-interview", className: "btn" }, "开始练习"),
  }));
  assert.match(html, /^<header class="masthead"/);
  assert.match(html, /<span class="grid" aria-hidden="true"><\/span>/);
  assert.match(html, /<p class="kicker">职证 \/ 求职者端<\/p>/);
  assert.match(html, /<h1 class="title">求职工作台<\/h1>/);
  assert.match(html, /<p class="subtitle">先处理需要你确认的事。<\/p>/);
  assert.match(html, /<a href="#start-interview" class="btn">开始练习<\/a>/);
  assert.doesNotMatch(html, RETIRED_STUDENT_TERM);

  const bare = renderToStaticMarkup(React.createElement(EditorialPageHeader, { kicker: "职证 / 公开体验", title: "模拟面试" }));
  assert.doesNotMatch(bare, /class="subtitle"|class="aside"/, "没有副标题与动作时不渲染空容器");
});

test("the public home keeps the split hero and names its two concrete entries", () => {
  const source = readFileSync(path.join(SRC, "app/page.tsx"), "utf8");
  assert.ok(source.includes('<span>用作品说清</span><span>你会什么</span>'));
  assert.ok(source.includes('href="/jobs" className={`btn ${styles.primary}`}>选个岗位'));
  assert.ok(source.includes('href="/demo" className={styles.secondary}>打开示例材料库'));
  assert.ok(source.includes('href="/jobs/manage">企业岗位管理'));
  assert.doesNotMatch(source, /浏览岗位/);
  assert.doesNotMatch(source, /整理我的材料/);
  assert.match(source, /theme="dark"/, "首页证据片段必须保持深色 IDE 主题");
  assert.doesNotMatch(source, RETIRED_STUDENT_TERM);
});

test("the workbench rail leads with the latest employer reply inside one white card", () => {
  const reply = { id: "application-b", jobId: "same-title-job-b", jobTitle: "数据工程实习生", companyName: "松云科技",
    replyKind: "interview", events: [{ type: "replied", at: "2026-11-16T02:01:25Z" }] };
  const values = [{ reply, replyCount: 1, report: null, versions: [], tasksIncomplete: false }, { planId: "saved-plan", recommendations: [] }, false, 0];
  let cursor = 0;
  const { default: JobWorkspaceNextStep } = loadComponent("components/JobWorkspaceNextStep.tsx", {
    react: { ...React, useState: () => [values[cursor++], () => {}], useEffect() {}, useRef: value => ({ current: value }) },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/api/client": { api: {} },
    "@/lib/application-display": { applicationReplyInfo },
    "@/lib/api/domain": { CATEGORY_LABELS: {} },
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/job-workspace-next-step": { jobWorkspaceNextStep },
    "@/lib/report-navigation": { reportVersionHref },
    "./JobWorkspaceNextStep.module.css": styleSheet,
  });
  const tree = JobWorkspaceNextStep({ refreshVersion: 0, workspaceHref: "/applications", onOpenReply() {}, onViewReplies() {} });
  const html = renderToStaticMarkup(tree);
  assert.match(html, /^<section class="workbench-card replyCard"/);
  assert.match(html, /<h2 id="workspace-reply-title" class="section-title">最新企业回复<\/h2>/);
  const rail = walk(tree).find(node => node.type === "section" && String(node.props.className).startsWith("workbench-card"));
  assert.ok(rail, "回复栏必须是独立的白色卡片");
  assert.ok(walk(rail).some(node => node.type === "button" && text(node) === "查看企业回复"));
  assert.ok(walk(rail).some(node => node.props.id === "workspace-career-plan" && String(node.props.href).startsWith("/recommendations?")),
    "职业推荐入口保留在回复栏内");
  assert.match(html, /id="workspace-career-plan"/, "职业推荐入口保留在回复栏底部");
});

test("a workbench without an employer reply titles the rail by its next step", () => {
  const values = [{ reply: undefined, replyCount: 0, report: null, versions: [], tasksIncomplete: false }, null, false, 0];
  let cursor = 0;
  const { default: JobWorkspaceNextStep } = loadComponent("components/JobWorkspaceNextStep.tsx", {
    react: { ...React, useState: () => [values[cursor++], () => {}], useEffect() {}, useRef: value => ({ current: value }) },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/api/client": { api: {} },
    "@/lib/application-display": { applicationReplyInfo },
    "@/lib/api/domain": { CATEGORY_LABELS: {} },
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/job-workspace-next-step": { jobWorkspaceNextStep },
    "@/lib/report-navigation": { reportVersionHref },
    "./JobWorkspaceNextStep.module.css": styleSheet,
  });
  const html = renderToStaticMarkup(JobWorkspaceNextStep({ refreshVersion: 0, workspaceHref: "/applications", onOpenReply() {}, onViewReplies() {} }));
  assert.match(html, /<h2 id="workspace-reply-title" class="section-title">下一步<\/h2>/);
  assert.doesNotMatch(html, /最新企业回复/);
});

test("the workbench and interview hub place their content in two calm columns", () => {
  const applications = readFileSync(path.join(SRC, "components/ApplicationList.tsx"), "utf8");
  assert.match(applications, /<EditorialPageHeader kicker="求职者端 \/ 我的资产" title="投递记录" \/>/);
  assert.doesNotMatch(applications, /求职工作台|先处理需要你确认的事/);
  assert.match(applications, /<WorkbenchTabs active="tracking" \/>/);
  assert.match(applications, /<h2\b(?=[^>]*\bid="workspace-applications-title")(?=[^>]*\bclassName="section-title")[^>]*>投递列表<\/h2>/,
    "投递列表标题保留 section-title，并允许为链接聚焦附加 tabIndex={-1}，且不受属性顺序影响");
  assert.ok(applications.indexOf('className="workbench-grid"') < applications.indexOf('className="workbench-card job-workspace-applications"'));
  const masterDetailAt = applications.indexOf('className="application-master-detail"');
  const recordListAt = applications.indexOf('className="application-record-list"');
  const recordDetailAt = applications.indexOf('className="application-record-detail"');
  assert.ok(masterDetailAt >= 0 && recordListAt >= 0 && recordDetailAt >= 0 && masterDetailAt < recordListAt && recordListAt < recordDetailAt,
    "投递列表使用主从结构，列表在详情之前");
  assert.doesNotMatch(applications, /workbench-rail|JobWorkspaceNextStep/, "投递记录不再渲染重复的企业回复栏");
  assert.match(applications, /本页最新回复/, "列表标记本页最新回复");
  assert.match(applications, /data-status=\{item\.status\}/, "列表状态使用胶囊色阶");

  const practice = readFileSync(path.join(SRC, "components/InterviewPractice.tsx"), "utf8");
  assert.match(practice, /<EditorialPageHeader kicker="职证 \/ 求职者端" title="面试练习"/);
  assert.doesNotMatch(practice, /<h1\b/, "练习页只保留一个报头标题");

  const globals = readFileSync(path.join(SRC, "app/globals.css"), "utf8");
  assert.match(globals, /@media \(min-width: 1180px\) \{\s*\.workbench-grid \{ grid-template-columns: minmax\(0, 2fr\) minmax\(0, 1fr\)/, "工作台在桌面端分成主列与回复栏");
  const hubLayout = readFileSync(path.join(SRC, "components/InterviewHub.module.css"), "utf8");
  assert.match(hubLayout, /grid-template-columns:\s*minmax\(0,\s*[\d.]+fr\)\s*minmax\(0,\s*[\d.]+fr\)/, "桌面保留选题和环图两栏");
  assert.match(globals, /\.application-record-summary\[data-status="replied"\] \.application-summary-status \{ background: var\(--tone-amber-bg\)/, "待处理状态使用琥珀胶囊");
});

test("the interview hub has one masthead, a selection area and an accessible saved-practice dialog", () => {
  const source = readFileSync(path.join(SRC, "components/InterviewHub.tsx"), "utf8");
  const { code } = transform(`${source}\nexport { Workspace };`, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const mod = { exports: {} };
  const modules = {
    react: { ...React, useState: value => [value, () => {}], useRef: value => ({ current: value }), useCallback: value => value, useEffect() {} },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "next/navigation": { useSearchParams: () => new URLSearchParams() },
    "@/lib/api/client": { api: {}, ApiError: Error, errorMessage: String },
    "@/lib/api/domain": {},
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/report-workspace": { workspaceStatusLabel: String },
    "@/lib/list-pagination.js": { pageBounds: () => null },
    "@/lib/interview-practice": { practiceStatusLabel: String },
    "./AccessGate": { __esModule: true, default: ({ children }) => children, ErrorNotice: () => null },
    "./AuthProvider": { useAuth: () => ({ user: null }) },
    "./EditorialPageHeader": { __esModule: true, default: props => React.createElement("header", { "data-kicker": props.kicker }, props.title) },
    "./ListPagination": { __esModule: true, default: () => null },
    "./PracticeEntry": { __esModule: true, default: () => null },
    "./InterviewHub.module.css": { __esModule: true, default: {} },
    "./InterviewSetup": { __esModule: true, default: () => null },
    "@/lib/practice-bridge": practiceBridge,
  };
  new Function("require", "module", "exports", code)(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
  const tree = mod.exports.Workspace({ ownerId: "student-a" });
  assert.equal(tree.props.className, "interview-hub");
  const [masthead, chooser, history] = React.Children.toArray(tree.props.children);
  assert.equal(masthead.type, "header");
  const title = renderToStaticMarkup(masthead);
  assert.equal(title.match(/<h1\b/g)?.length, 1);
  assert.match(title, /<h1>模拟面试<\/h1>/);
  assert.match(title, /aria-haspopup="dialog"[^>]*>.*我的练习/);
  assert.equal(chooser.type.name, "StartPractice");
  assert.equal(chooser.props.ownerId, "student-a");
  assert.equal(history.type, "dialog");
  assert.equal(history.props["aria-labelledby"], "saved-interviews");
  const [dialogHeader, sessions] = React.Children.toArray(history.props.children);
  assert.match(renderToStaticMarkup(dialogHeader), /<h2 id="saved-interviews">我的练习<\/h2>/);
  assert.equal(sessions.props.ownerId, "student-a");
});
