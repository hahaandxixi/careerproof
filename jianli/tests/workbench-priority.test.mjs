import { RESULT_LABELS } from "../src/lib/application-display.ts";
import test from "node:test";
import * as guidance from "../src/lib/applicant-guidance.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parse } from "postcss";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
globalThis.location = new URL("http://localhost/applications");

let summaryState = {};
let currentParams = new URLSearchParams();
const uploadProps = [];
const matchedJobsProps = [];

const modules = {
  react: React,
  "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
  "next/navigation": { useSearchParams: () => currentParams },
  "@/lib/api/client": {
    api: { listReports: async () => ({ items: [], total: 0, page: 1, pageSize: 3 }) },
    errorMessage: reason => reason?.message ?? String(reason),
    request: async () => ({ reportCount: 0, jobCount: 0, gapCount: 0, preview: [] }),
  },
  "@/lib/api/domain": {},
  "@/lib/applicant-workbench": { workbenchEvidenceDistribution: () => null },
  "@/lib/applicant-guidance": guidance,
  "@/lib/demo-display-identity.js": {
    displayFixtureText: value => value,
    displayJobTitle: value => value,
    displayMaterialTitle: value => value,
  },
  "@/lib/notification-session": { isApplicationTracking: params => params.get("view") === "jobs" },
  "@/lib/recommendation-selection": {},
  "@/lib/report-navigation": {
    reportVersionHref: (id, _origin, hash = "") => `/reports/${id}${hash}`,
    WORKBENCH_GAPS: "workbench-gaps",
    WORKBENCH_RECOMMENDATIONS: "workbench-recommendations",
    WORKBENCH_REPORTS: "workbench-reports",
  },
  "./AccessGate": { __esModule: true, default: ({ children }) => React.createElement(React.Fragment, null, children) },
  "./ApplicationList": { __esModule: true, default: () => React.createElement("div", { "data-application-list": "1" }) },
  "./ReportMaterialVersions": { reportMaterialCount: () => "1 份材料" },
  "./WorkbenchTabs": {
    useWorkbenchSummary: () => ({
      summary: summaryState,
      retryMaterials() {},
      retryRecommendations() {},
    }),
  },
  "./MatchedJobs": {
    __esModule: true,
    default: props => { uploadProps.push(props); return React.createElement("div", { "data-matched-upload": "1" }); },
    MatchedJobs: props => { matchedJobsProps.push(props); return React.createElement("div", { "data-matched-jobs": "1" }); },
  },
  "@/lib/application-display": { RESULT_LABELS },
  "@/lib/scheduling": {},
  "@/lib/interview-rounds": {},
  "./CandidateMeeting": {},
  "./ApplicantWorkbench.module.css": {
    __esModule: true,
    default: new Proxy({}, { get: (_target, key) => String(key) }),
  },
};

const source = readFileSync(new URL("../src/components/ApplicantWorkbench.tsx", import.meta.url), "utf8");
const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
const componentModule = { exports: {} };
new Function("require", "module", "exports", code)(id => {
  assert.ok(id in modules, `unexpected dependency: ${id}`);
  return modules[id];
}, componentModule, componentModule.exports);
const ApplicantWorkbench = componentModule.exports.default;
const { SupplementReminder } = componentModule.exports;

test("one reminder keeps a distinct, read-only entry per saved job report", () => {
  const gap = {
    jobId: "job-a", jobTitle: "岗位一", reportId: "a", requirementId: "first",
    title: "实现报名接口", skill: "FastAPI", hint: "补充请求", related: [
      { jobId: "job-b", jobTitle: "岗位二", reportId: "b", requirementId: "second" },
    ],
  };
  const render = gap => renderToStaticMarkup(React.createElement(SupplementReminder, { gap }));
  const html = render(gap);
  assert.match(html, /<details><summary>FastAPI 接口证明 · 涉及 2 个岗位/);
  assert.match(html, /href="\/reports\/a#supplement-first">岗位一/);
  assert.match(html, /href="\/reports\/b#supplement-second">岗位二/);
  assert.doesNotMatch(html, /<button|<input|<form/);
  assert.match(html, /补充请求/);
  assert.match(html, /选一个岗位补充。新材料不会自动分享给企业。/);
  const hash = "#workbench-gaps/b/second";
  const restored = renderToStaticMarkup(React.createElement(SupplementReminder, { gap, hash }));
  assert.match(restored, /<details open=""/);
  assert.match(restored, /href="\/reports\/b#supplement-second" aria-current="location"/);
  assert.equal((restored.match(/aria-current="location"/g) ?? []).length, 1);
  const stale = renderToStaticMarkup(React.createElement(SupplementReminder, { gap, hash: "#workbench-gaps/b/first" }));
  assert.doesNotMatch(stale, /<details open|aria-current/);
  const links = SupplementReminder({ gap }).props.children.props.children.at(-1);
  let replaced;
  const before = globalThis.window;
  const state = { __NA: true };
  try {
    globalThis.window = { history: { state, replaceState(...args) { replaced = args; } } };
    links[1].props.onNavigate();
    assert.deepEqual(replaced, [state, "", hash]);
  } finally { globalThis.window = before; }
  assert.doesNotMatch(render({ ...gap, hint: "核对候选与要求的对应关系，补充直接相关的材料或经校验的 AI 引用解释。" }), /项目代码或测试记录|AI 引用解释/);
  assert.doesNotMatch(render({ ...gap, hint: gap.title + "。" }), /实现报名接口 · 实现报名接口/);
  const single = render({ ...gap, related: [] });
  assert.doesNotMatch(single, /<details|岗位二/);
  assert.match(single, /href="\/reports\/a#supplement-first"/);
});

function renderOverview(summary, params = new URLSearchParams()) {
  summaryState = summary;
  currentParams = params;
  uploadProps.length = 0;
  matchedJobsProps.length = 0;
  return renderToStaticMarkup(React.createElement(ApplicantWorkbench));
}

const resumePreview = {
  kind: "resume", id: "resume-v1", resourceId: "resume", title: "个人简历", versionNumber: 1,
  createdAt: "2026-12-01T08:00:00Z",
};
const readyResume = {
  total: 1, readyCount: 1, preview: [resumePreview],
  resumeVersionId: "resume-v1", projectVersionIds: [],
};

test("legacy ?view opens tracking while the normal workbench keeps its section anchors", () => {
  const tracking = renderOverview({ materials: readyResume, recommendation: null }, new URLSearchParams({ view: "jobs" }));
  assert.match(tracking, /data-application-list="1"/);
  const overview = renderOverview({ materials: readyResume, recommendation: null });
  assert.match(overview, /id="workbench-recommendations"/);
  assert.match(overview, /id="workbench-reports"/);
  assert.doesNotMatch(overview, /data-workbench-tab=/);
});

test("no ready material uses one strong upload-and-match primary and keeps the privacy note", () => {
  const html = renderOverview({ materials: { total: 0, readyCount: 0, preview: [], resumeVersionId: "", projectVersionIds: [] } });
  assert.match(html, /class="primary" data-match-start="true" href="\/portfolio\?match=1">上传材料，查看匹配岗位/);
  assert.match(html, /上传后不会发给企业。投递前会列出这份报告的全部授权内容。/);
  assert.doesNotMatch(html, /选择企业能看哪些内容/);
  assert.doesNotMatch(html, /上传新材料/);
  assert.doesNotMatch(html, /https?:\/\//);
});

test("ready material keeps MatchedJobs as the only dark action and offers an outlined upload-secondary", () => {
  const recommendation = {
    materials: [{ kind: "resume", id: "resume-v1", title: "个人简历", versionNumber: 1, contentHash: "hash" }],
    recommendations: [],
  };
  const html = renderOverview({ materials: readyResume, recommendation });
  assert.match(html, /class="secondary" data-match-start="true" href="\/portfolio\?match=1">上传新材料<\/a>/);
  assert.doesNotMatch(html, /class="primary"[^>]*href="\/portfolio\?match=1"/);
  assert.doesNotMatch(html, />上传材料，查看匹配岗位/);
  assert.equal(matchedJobsProps.length, 1);
  assert.equal(matchedJobsProps[0].result, recommendation);
  assert.match(html, /data-matched-jobs="1"/);
  assert.match(html, /href="\/recommendations\?[^"]*resumeVersionId=resume-v1/);
  assert.doesNotMatch(html, /projectVersionId=/);
});

test("matching preparation reserves a fixed-height skeleton and keeps report links absent until it settles", () => {
  const html = renderOverview({ materials: readyResume, recommendation: undefined });
  assert.match(html, /data-workbench-matching-skeleton/);
  assert.match(html, /正在匹配岗位…/);
  assert.match(html, /id="workbench-reports"/);
  assert.match(html, /data-workbench-report-skeleton/);
  assert.match(html, /href="\/reports">全部报告/);
  assert.doesNotMatch(html, /type="search"|按岗位查找/);
  assert.match(source, /api\.listReports\(1, 2,/);
  assert.match(html, /正在读取报告…/);
  assert.doesNotMatch(html, /\/reports\/report-/);
  assert.equal(matchedJobsProps.length, 0);
});

test("workbench preview and full recommendations share all preselected versions, preserving explicit results", () => {
  const readyProjects = {
    total: 2, readyCount: 2,
    preview: [
      { kind: "project", id: "project-old", resourceId: "a", title: "旧项目", versionNumber: 1, createdAt: "2026-12-01T08:00:00Z" },
      { kind: "project", id: "project-new", resourceId: "b", title: "新项目", versionNumber: 1, createdAt: "2026-12-03T08:00:00Z" },
    ],
    resumeVersionId: "", projectVersionIds: ["project-old", "project-new"],
  };
  const html = renderOverview({ materials: readyProjects, recommendation: null });
  assert.equal(uploadProps.length, 1);
  assert.equal(uploadProps[0].resume, "");
  assert.deepEqual(uploadProps[0].projects, readyProjects.projectVersionIds);
  assert.match(html, /href="\/recommendations\?[^"]*projectVersionId=project-old&amp;projectVersionId=project-new/);
  const materials = { ...readyProjects, resumeVersionId: "latest-resume" };
  assert.match(renderOverview({ materials }), /resumeVersionId=latest-resume&amp;projectVersionId=project-old&amp;projectVersionId=project-new/);
  const recommendation = { materials: [readyProjects.preview[0]], recommendations: [] };
  const explicit = renderOverview({ materials, recommendation });
  assert.equal(uploadProps.length, 0);
  assert.equal(matchedJobsProps[0].result, recommendation);
  assert.match(explicit, /projectVersionId=project-old/);
  assert.doesNotMatch(explicit, /resumeVersionId=latest-resume|projectVersionId=project-new/);
});

test("failure and processing-only states keep their existing guidance and retry", () => {
  const failed = renderOverview({ materials: readyResume, recommendationError: "暂时无法匹配推荐岗位。" });
  assert.match(failed, /role="alert"/);
  assert.match(failed, /暂时无法匹配推荐岗位。/);
  assert.match(failed, />重试<\/button>/);
  const unready = renderOverview({ materials: readyResume, recommendation: null });
  assert.match(unready, /材料还不能用于匹配/);
  assert.match(unready, /href="\/portfolio">查看处理进度/);
});

const stylesheet = parse(readFileSync(new URL("../src/components/ApplicantWorkbench.module.css", import.meta.url), "utf8"));
function declarations(scope, selector) {
  const rules = scope.nodes.filter(node => node.type === "rule" && node.selectors.includes(selector));
  assert.ok(rules.length, `Missing ${selector}`);
  return new Map(rules.flatMap(rule => rule.nodes.filter(node => node.type === "decl").map(node => [node.prop, node.value])));
}

test("skeleton styles stay scoped, fixed, animated and removed by reduced motion without a long-term panel height", () => {
  const matching = declarations(stylesheet, ".matchSkeleton");
  assert.match(matching.get("block-size"), /^\d+px$/);
  assert.ok(Number.parseInt(matching.get("block-size"), 10) <= 320);
  assert.equal(matching.get("overflow"), "hidden");
  assert.equal(declarations(stylesheet, ".matchSlot").get("min-block-size"), matching.get("block-size"));
  const panel = declarations(stylesheet, ".panel");
  assert.equal(panel.has("block-size"), false);
  assert.equal(panel.has("min-block-size"), false);
  const reportRow = declarations(stylesheet, ".reportSkeletonRow");
  assert.equal(reportRow.get("min-block-size"), "63px");
  const skeletonLine = declarations(stylesheet, ".skeletonLine");
  assert.match(skeletonLine.get("animation"), /workbenchSkeletonPulse/);
  const keyframes = stylesheet.nodes.find(node => node.type === "atrule" && node.name === "keyframes" && node.params === "workbenchSkeletonPulse");
  assert.ok(keyframes);
  const reduced = stylesheet.nodes.find(node => node.type === "atrule" && node.params === "(prefers-reduced-motion: reduce)");
  assert.ok(reduced);
  assert.equal(declarations(reduced, ".skeletonLine").get("animation"), "none");
});
