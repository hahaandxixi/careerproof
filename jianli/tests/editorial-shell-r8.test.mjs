import { reportTimestamp } from "../src/lib/report-timestamp.ts";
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
    kicker: "智能捷聘 / 求职者端",
    title: "求职工作台",
    subtitle: "先处理需要你确认的事。",
    aside: React.createElement("a", { href: "#start-interview", className: "btn" }, "开始练习"),
  }));
  assert.match(html, /^<header class="masthead"/);
  assert.doesNotMatch(html, /<span class="grid"/, "业务页标题不铺背景网格");
  assert.match(html, /<p class="kicker">智能捷聘 \/ 求职者端<\/p>/);
  assert.match(html, /<h1 class="title">求职工作台<\/h1>/);
  assert.match(html, /<p class="subtitle">先处理需要你确认的事。<\/p>/);
  assert.match(html, /<a href="#start-interview" class="btn">开始练习<\/a>/);
  assert.doesNotMatch(html, RETIRED_STUDENT_TERM);

  const bare = renderToStaticMarkup(React.createElement(EditorialPageHeader, { kicker: "智能捷聘 / 公开体验", title: "模拟面试" }));
  assert.doesNotMatch(bare, /class="subtitle"|class="aside"/, "没有副标题与动作时不渲染空容器");
});

test("the public home keeps the split hero and names its two concrete entries", () => {
  const source = readFileSync(path.join(SRC, "app/page.tsx"), "utf8");
  assert.ok(source.includes('<span>用做过的项目</span><span>找合适的工作</span>'));
  assert.ok(source.includes('href={authEntry("/login", "/portfolio?match=1")} className={`btn ${styles.primary}`}>上传材料，查看匹配岗位'));
  assert.ok(source.includes('href="/jobs" className={styles.secondary}>先看岗位'));
  assert.ok(source.includes('href="/jobs/manage">企业岗位管理'));
  assert.doesNotMatch(source, /浏览岗位/);
  assert.doesNotMatch(source, /整理我的材料/);
  assert.match(source, /theme="light"/, "首页证据片段必须使用亮色 IDE 主题");
  assert.doesNotMatch(source, /theme="dark"/, "首页不再使用深色 IDE 片段");
  for (const label of ["数据分析", "用户运营", "开发"]) {
    assert.ok(source.includes(`>${label}</label>`), `首页示例方向切换缺少 ${label}`);
  }
  assert.ok(source.includes('id="sample-dev"'), "开发示例位于三方向切换之后");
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
    "@/lib/report-timestamp": { reportTimestamp },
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
    "@/lib/report-timestamp": { reportTimestamp },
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
  assert.match(applications, /<EditorialPageHeader kicker="智能捷聘 \/ 求职者端" title="投递记录"/);
  assert.match(applications, /className=\{styles\.list\}[\s\S]+className=\{styles\.detail\}/);
  assert.doesNotMatch(applications, /workbench-rail|JobWorkspaceNextStep|面试安排与企业回复/);
  const tracking = readFileSync(path.join(SRC, "components/ApplicationList.module.css"), "utf8");
  assert.match(tracking, /\.layout\s*\{[^}]+grid-template-columns:\s*clamp\([^)]+\)\s*minmax\(0,\s*1fr\)/);
  assert.match(applications, /data-status=\{item\.status\}/, "列表状态使用胶囊色阶");

  const practice = readFileSync(path.join(SRC, "components/InterviewPractice.tsx"), "utf8");
  assert.match(practice, /<EditorialPageHeader kicker="智能捷聘 \/ 求职者端" title="面试练习"/);
  assert.doesNotMatch(practice, /<h1\b/, "练习页只保留一个报头标题");

  const globals = readFileSync(path.join(SRC, "app/globals.css"), "utf8");
  assert.match(globals, /@media \(min-width: 1180px\) \{\s*\.workbench-grid \{ grid-template-columns: minmax\(0, 2fr\) minmax\(0, 1fr\)/, "工作台在桌面端分成主列与回复栏");
  assert.match(globals, /@media \(min-width: 1024px\) \{\s*\.interview-hub-grid \{ grid-template-columns: minmax\(0, 3fr\) minmax\(340px, 2fr\)/, "面试中心在桌面端分成练习与开练两栏");
  assert.match(globals, /\.application-record-summary\[data-status="replied"\] \.application-summary-status \{ background: var\(--tone-amber-bg\)/, "待处理状态使用琥珀胶囊");
});

test("the interview hub renders one masthead and the saved-practice / quick-start columns", () => {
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
  };
  new Function("require", "module", "exports", code)(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
  const tree = mod.exports.Workspace({ ownerId: "student-a" });
  assert.equal(tree.props.className, "interview-hub");
  const [masthead, grid] = React.Children.toArray(tree.props.children);
  assert.equal(masthead.props.kicker, "智能捷聘 / 求职者端");
  assert.equal(masthead.props.title, "面试练习");
  assert.equal(grid.props.className, "interview-hub-grid");
  const [main, rail] = React.Children.toArray(grid.props.children);
  assert.equal(main.props.className, "interview-hub-main");
  assert.equal(rail.props.className, "interview-hub-rail");
  assert.equal(masthead.props.aside, undefined);
  assert.equal(rail.props.children.type.name, "StartPractice");
});
