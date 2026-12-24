import * as interviewRounds from "../src/lib/interview-rounds.ts";
import { RESULT_LABELS } from "../src/lib/application-display.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
globalThis.location = new URL("http://localhost/applications");

function loadComponent(file, modules) {
  const source = readFileSync(new URL(file, import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const componentModule = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected dependency: ${id}`);
    return modules[id];
  }, componentModule, componentModule.exports);
  return componentModule.exports;
}

const identity = {
  displayFixtureText: value => value,
  displayJobTitle: (title, id) => title || id,
  jobScenario: () => "",
  displayJobCompany: (name, id) => name || id,
  displayMaterialTitle: value => value,
};

const applicationItem = {
  id: "app-1", jobId: "job-1", jobTitle: "数据分析专员", companyName: "示例企业", reportId: "report-1",
  status: "submitted", createdAt: "2026-12-01T08:00:00Z", overallScore: null,
  consentVersion: "v3", replyKind: null, replyText: null, replyReferences: [], comparisonBasis: "same",
  events: [{ type: "submitted", at: "2026-12-01T08:00:00Z", detail: "" }],
  dimensions: [],
};

test("workbenchPriorities puts invitations and pending actions ahead of feedback and drops withdrawn rows", async () => {
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "next/navigation": { useSearchParams: () => new URLSearchParams() },
    "@/lib/use-open-jobs": { useOpenJobs: rows => ({rows}) },
    "@/lib/api/client": {
      api: { listReports: async () => ({ items: [], total: 0, page: 1, pageSize: 3 }), myApplications: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }) },
      errorMessage: reason => reason?.message ?? String(reason),
      request: async () => ({ reportCount: 0, jobCount: 0, gapCount: 0, preview: [] }),
    },
    "@/lib/api/domain": {},
    "@/lib/applicant-workbench": { findWorkbenchReports: () => [], workbenchEvidenceDistribution: () => null },
    "@/lib/applicant-guidance": {},
    "@/lib/demo-display-identity.js": identity,
    "@/lib/notification-session": { isApplicationTracking: () => false },
    "@/lib/report-navigation": {
      reportVersionHref: (id, origin) => `/reports/${id}?from=${encodeURIComponent(origin)}`,
      WORKBENCH_GAPS: "workbench-gaps", WORKBENCH_RECOMMENDATIONS: "workbench-recommendations", WORKBENCH_REPORTS: "workbench-reports",
    },
    "./AccessGate": { __esModule: true, default: ({ children }) => children },
    "./ApplicationList": { __esModule: true, default: () => React.createElement("div") },
    "./ReportMaterialVersions": { reportMaterialCount: () => "1 份材料" },
    "./WorkbenchTabs": { useWorkbenchSummary: () => ({ summary: {}, retryMaterials() {}, retryRecommendations() {} }) },
    "./MatchedJobs": {
      __esModule: true,
      default: () => React.createElement("div"),
      MatchedJobs: () => React.createElement("div"),
    },
    "@/lib/application-display": { RESULT_LABELS },
    "@/lib/scheduling": {},
    "@/lib/interview-rounds": interviewRounds,
    "./CandidateMeeting": loadComponent("../src/components/CandidateMeeting.tsx", {
      react: React, "react/jsx-runtime": require("react/jsx-runtime"),
      "@/lib/interview-rounds": interviewRounds, "@/lib/scheduling": {},
      "./ApplicationAppointments": {}, "./CandidateMeetingReply": {},
    }),
    "./ApplicantWorkbench.module.css": {
      __esModule: true,
      default: new Proxy({}, { get: (_target, key) => String(key) }),
    },
  };
  const { workbenchPriorities } = loadComponent(new URL("../src/components/ApplicantWorkbench.tsx", import.meta.url), modules);

  const rows = workbenchPriorities([
    { ...applicationItem, id: "app-feedback", status: "replied", replyText: "请准备二面", replyKind: "continue", finalResult: null,
      events: [{ type: "submitted", at: "2026-12-01T08:00:00Z", detail: "" }, { type: "replied", at: "2026-12-05T08:00:00Z", detail: "" }] },
    { ...applicationItem, id: "app-invite", status: "viewed", appointments: [
      { roundNumber: 2, startsAt: "2026-12-30T10:00:00Z", location: "", status: "pending" },
      { roundNumber: 1, startsAt: "2026-12-20T10:00:00Z", location: "", status: "cancelled" },
    ] },
    { ...applicationItem, id: "app-confirm", status: "viewed", appointments: [
      { roundNumber: 1, startsAt: "2026-12-28T09:00:00Z", location: "", status: "pending" },
    ] },
    { ...applicationItem, id: "app-withdrawn", status: "withdrawn", replyText: "旧回复",
      events: [{ type: "submitted", at: "2026-12-01T08:00:00Z", detail: "" }, { type: "withdrawn", at: "2026-12-02T08:00:00Z", detail: "" }] },
  ], Date.parse("2026-12-26T00:00:00Z"));
  assert.deepEqual(rows.map(row => `${row.group}:${row.id}`), [
    "invitation:app-confirm", "invitation:app-invite", "feedback:app-feedback",
  ]);
  assert.equal(rows[0].note, "一面邀请");
  assert.equal(rows[1].note, "二面邀请");
  assert.equal(rows[2].note, "企业回复");
  for (const [status, startsAt] of [["submitted", "2027-01-01"], ["pending", "2025-12-01"], ["cancelled", "2027-01-01"]]) {
    assert.equal(workbenchPriorities([{...applicationItem, appointments: [{ roundNumber: 1, status, startsAt }] }], Date.parse("2026-12-26")).length, 0);
  }
  assert.equal(workbenchPriorities(undefined).length, 0);
  assert.equal(workbenchPriorities([]).length, 0);
  // 一个没有约面时间、也没有回复的普通投递不产生优先行。
  assert.equal(workbenchPriorities([{ ...applicationItem }]).length, 0);

  const now = Date.parse("2026-12-26T02:00:00Z");
  const past = { id: "r1", applicationId: "app-1", jobId: "job-1", jobTitle: "数据分析专员",
    version: 2, status: "confirmed", roundNumber: 1, startsAt: "2026-12-26T01:00:00Z", createdAt: "2026-12-25T02:00:00Z" };
  const live = { ...past, id: "r2", applicationId: "app-2", startsAt: "2026-12-29T01:00:00Z", status: "invited" };
  const soon = { ...past, id: "r3", applicationId: "app-3", startsAt: "2026-12-27T01:00:00Z" };
  const schedule = workbenchPriorities([], now, [past, soon, live]);
  assert.deepEqual(schedule.map(row => [row.id, row.note, row.canReply]), [
    ["app-2", "一面 · 待回复", true], ["app-3", "一面 · 已确认参加", false], ["app-1", "一面 · 已确认参加", false],
  ]);
  const expired = workbenchPriorities([], Date.parse(live.startsAt), [live])[0];
  assert.equal(expired.canReply, false);
  assert.equal(expired.note, "一面 · 回执已截止");
  const changed = { ...live, status: "reschedule", startsAt: null };
  assert.equal(workbenchPriorities([], now, [changed])[0].note, "一面 · 待重新安排");
  const summary = { ...applicationItem, id: "app-2", appointments: [{ ...live, status: "pending" }] };
  for (const status of ["cancelled", "completed", "revoked"]) {
    assert.deepEqual(workbenchPriorities([summary], now, [{ ...live, status }]), []);
  }
  for (const override of [{ status: "withdrawn" }, { workflowVersion: 3 }, { jobId: "other" }]) {
    assert.deepEqual(workbenchPriorities([{ ...summary, ...override }], now, [live]), []);
  }
  const finalResult = { at: "2026-12-26T00:00:00Z", kind: "rejected" };
  assert.equal(workbenchPriorities([{ ...summary, finalResult }], now, [live])[0].group, "feedback");
  assert.equal(workbenchPriorities([summary], now, [live]).length, 1);
});

test("applicationTimeline tracks real invitations and feedback in order and keeps withdrawal last", async () => {
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "next/navigation": { useSearchParams: () => new URLSearchParams() },
    "./ListPagination": { __esModule: true, default: () => React.createElement("div") },
    "@/lib/list-pagination.js": { pageBounds: () => ({}) },
    "@/lib/use-open-jobs": { useOpenJobs: rows => ({rows}) },
    "@/lib/api/client": {
      api: {}, errorMessage: reason => String(reason),
      ApiError: class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } },
    },
    "@/lib/notification-session": { applicationAnchorId: () => null },
    "@/lib/application-list-session": { createApplicationListSession: () => ({}) },
    "@/lib/refresh-gate": { createRefreshGate: () => ({ trigger() {}, reset() {} }) },
    "@/lib/application-display": { RESULT_LABELS, applicationNextAction: () => "", applicationStatusText: () => "" },
    "./AccessGate": { __esModule: true, default: ({ children }) => children },
    "./ApplicationReply": { __esModule: true, default: () => React.createElement("div") },
    "./CandidateMeeting": { __esModule: true, default: () => React.createElement("div") },
    "./AuthProvider": { useAuth: () => ({ user: { id: "u1" } }) },
    "./EditorialPageHeader": { __esModule: true, default: () => React.createElement("div") },
    "./ApplicationList.module.css": { __esModule: true, default: {} },
    "./ApplicationUnread": { useApplicationUnread: () => ({hasUnread: () => false, openUnread() {}}), ApplicationUnreadDot: () => null },
    "@/lib/report-navigation": {
      reportVersionHref: id => `/reports/${id}`,
      applicationWorkspaceHref: () => "/applications",
    },
    "@/lib/verdict-display.js": { isMaterialGap: () => false },
    "@/lib/demo-display-identity.js": identity,
  };
  const { applicationTimeline } = loadComponent(new URL("../src/components/ApplicationList.tsx", import.meta.url), modules);

  const invited = applicationTimeline({
    status: "viewed",
    finalResult: null,
    appointments: [{ roundNumber: 1, startsAt: "2026-12-30T10:00:00Z", location: "", status: "pending" }],
    events: [
      { type: "submitted", at: "2026-12-01T08:00:00Z", detail: "" },
      { type: "viewed", at: "2026-12-02T08:00:00Z", detail: "" },
      { type: "scheduled:first", at: "2026-12-10T09:00:00Z", detail: "12月30日 10:00 线上面" },
    ],
  });
  assert.deepEqual(invited.map(stage => stage.key), ["submitted", "viewed", "invitation", "replied"]);
  assert.equal(invited[2].label, "第 1 轮面试邀请");
  assert.equal(invited[2].detail, "12月30日 10:00 线上面");
  assert.deepEqual(invited.map(stage => stage.state), ["recorded", "recorded", "recorded", "pending"]);

  const decided = applicationTimeline({
    status: "replied", finalResult: { kind: "declined", at: "2026-12-08T08:00:00Z" }, appointments: [],
    events: [
      { type: "submitted", at: "2026-12-01T08:00:00Z", detail: "" },
      { type: "replied", at: "2026-12-05T08:00:00Z", detail: "" },
    ],
  });
  assert.deepEqual(decided.map(stage => stage.key), ["submitted", "viewed", "replied", "result"]);
  assert.equal(decided[3].label, "招聘结果");

  const plain = applicationTimeline({ status: "submitted", finalResult: null, appointments: [], events: [{ type: "submitted", at: "2026-12-01T08:00:00Z", detail: "" }] });
  assert.deepEqual(plain.map(stage => [stage.key, stage.state]), [["submitted", "recorded"], ["viewed", "pending"], ["replied", "pending"]]);

  const withdrawn = applicationTimeline({
    status: "withdrawn", finalResult: null, appointments: [],
    events: [
      { type: "submitted", at: "2026-12-01T08:00:00Z", detail: "" },
      { type: "replied", at: "2026-12-03T08:00:00Z", detail: "" },
      { type: "withdrawn", at: "2026-12-04T08:00:00Z", detail: "" },
    ],
  });
  assert.deepEqual(withdrawn.map(stage => [stage.key, stage.state]), [
    ["submitted", "recorded"], ["replied", "recorded"], ["withdrawn", "stopped"],
  ]);
});

test("compact matched jobs keep one short reason and a single 查看岗位 primary instead of a details block", async () => {
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/lib/applicant-guidance": {},
    "@/lib/matching-funnel": { matchingOutcome: () => {} },
    "@/lib/use-open-jobs": { useOpenJobs: rows => ({rows}) },
    "@/lib/api/client": { api: {}, errorMessage: reason => String(reason), request: async () => { throw new Error("unused"); } },
    "@/lib/api/domain": {},
    "@/lib/applicant-workbench": {
      skippedProjectNotice: () => "",
      workbenchMaterials: () => ({}),
      workbenchRecommendationError: () => "",
    },
    "@/lib/demo-display-identity.js": await import("../src/lib/demo-display-identity.js"),
    "@/lib/recommendation-selection": { jobAnalysisHref: id => `/jobs/${id}`, resolveInitialMaterialSelection: () => ({}), unavailableRequestedMaterials: () => [] },
    "@/lib/report-navigation": { WORKBENCH_RECOMMENDATIONS: "workbench-recommendations" },
    "./AccessGate": { __esModule: true, ErrorNotice: () => React.createElement("div") },
    "./MatchMaterialSelect": { __esModule: true, default: () => React.createElement("div") },
    "./MatchedJobs.module.css": { __esModule: true, default: new Proxy({}, { get: (_target, key) => String(key) }) },
  };
  const matched = loadComponent(new URL("../src/components/MatchedJobs.tsx", import.meta.url), modules);

  assert.equal(matched.shortJobReason({
    requirementCount: 5, assessedCount: 5, supportedCount: 4, partialCount: 0, claimedCount: 0,
    matchedSkills: ["SQL"], gaps: [], jobId: "job-1",
  }), "4/5 项要求有作品依据");
  assert.equal(matched.shortJobReason({
    requirementCount: 5, assessedCount: 5, supportedCount: 1, partialCount: 2, claimedCount: 1,
    matchedSkills: ["SQL", "Python"], gaps: [], jobId: "job-1",
  }), "技能匹配　SQL");
  assert.equal(matched.shortJobReason({
    requirementCount: 3, assessedCount: 3, supportedCount: 0, partialCount: 0, claimedCount: 0,
    matchedSkills: [], gaps: [], jobId: "job-1",
  }), "已核对要求，暂未找到作品依据");

  const result = {
    materials: [{ kind: "resume", id: "resume-v1", title: "个人简历", versionNumber: 1 }],
    recommendations: [{
      jobId: "job-9", jobTitle: "Python 后端开发实习生（场地预约）", companyName: "示例企业", city: "广州", priority: "high",
      requirementCount: 5, assessedCount: 5, supportedCount: 4, partialCount: 0, claimedCount: 0,
      matchedSkills: ["SQL"], gaps: [],
    }],
  };
  const html = renderToStaticMarkup(React.createElement(matched.MatchedJobs, { result, compact: true }));
  assert.match(html, /4\/5 项要求有作品依据/);
  assert.match(html, />查看岗位</);
  assert.doesNotMatch(html, /<details/);
  assert.doesNotMatch(html, /匹配详情/);
  assert.doesNotMatch(html, /查看岗位要求/);
  assert.match(html, /优先推荐/);
  for (const list of [html, renderToStaticMarkup(React.createElement(matched.MatchedJobs, { result, compact: false }))]) {
    assert.match(list, /<h3>Python 后端开发实习生/);
    assert.match(list, /<\/h3><p class="company">示例企业 · 广州/);
    assert.doesNotMatch(list, /job-scenario|项目场景|场地预约/);
    assert.match(list, /SQL/);
  }
});
