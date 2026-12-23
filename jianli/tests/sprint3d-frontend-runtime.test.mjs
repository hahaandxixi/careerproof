// Sprint 3 Track D：请求层加速、报告台账“先见结果”与证据截断/版本提示回归。
// 使用真实 client.ts 与 sucrase 转译的真实组件；网络与时间均为受控替身。
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { extname } from "node:path";
import { api, request, clearReadCache } from "../src/lib/api/client.ts";
import * as demoDisplay from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsx = require("react/jsx-runtime");

const envelope = (data, status = 200) => new Response(
  JSON.stringify({ code: status >= 400 ? status : 0, message: status >= 400 ? "synthetic failure" : "success", data, requestId: "sprint3d" }),
  { status, headers: { "Content-Type": "application/json" } },
);
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

function loadTsx(relativePath, modules) {
  const code = transform(readFileSync(new URL(relativePath, import.meta.url), "utf8"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}

beforeEach(() => clearReadCache());

test("concurrent idempotent GETs share one in-flight request", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  let release;
  globalThis.fetch = async () => {
    calls += 1;
    return new Promise(resolve => { release = () => resolve(envelope({ id: "report-1" })); });
  };
  try {
    const first = api.getReport("report-1");
    const second = api.getReport("report-1");
    await tick();
    assert.equal(calls, 1, "same-tick reads must share one fetch");
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, { id: "report-1" });
    assert.deepEqual(b, a);
  } finally {
    globalThis.fetch = original;
  }
});

test("read lists hit a 30s cache and expire on the next read after it", async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let counted = 0;
  let now = originalNow();
  Date.now = () => now;
  globalThis.fetch = async () => { counted += 1; return envelope([{ id: "project-1" }]); };
  try {
    assert.deepEqual(await api.listProjects(), [{ id: "project-1" }]);
    assert.deepEqual(await api.listProjects(), [{ id: "project-1" }]);
    assert.equal(counted, 1, "second read inside the TTL is served from memory");
    now += 29_000;
    await api.listProjects();
    assert.equal(counted, 1, "still inside 30s");
    now += 1_001;
    await api.listProjects();
    assert.equal(counted, 2, "expired entries are fetched again");
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
  }
});

test("a write clears the read cache before it is sent", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    calls.push(`${method} ${url.split("/backend/api/v1")[1]}`);
    return method === "GET" ? envelope([{ id: "project-1" }]) : envelope({ id: "created" });
  };
  try {
    await api.listProjects();
    await api.listProjects();
    assert.deepEqual(calls, ["GET /projects"]);
    await api.createProject({ name: "新项目", description: "" });
    await api.listProjects();
    assert.deepEqual(calls, ["GET /projects", "POST /projects", "GET /projects"]);
  } finally {
    globalThis.fetch = original;
  }
});

test("a write during an in-flight read prevents the stale response from being cached", async () => {
  const original = globalThis.fetch;
  let listCalls = 0;
  let releaseFirst;
  let firstStarted = false;
  globalThis.fetch = async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    if (method === "GET" && url.endsWith("/projects")) {
      listCalls += 1;
      if (listCalls === 1) {
        firstStarted = true;
        return new Promise(resolve => { releaseFirst = () => resolve(envelope([{ id: "stale" }])); });
      }
      return envelope([{ id: "fresh" }]);
    }
    return envelope({ id: "created" });
  };
  try {
    const stale = api.listProjects();
    await tick();
    assert.ok(firstStarted);
    await api.createProject({ name: "新项目", description: "" });
    releaseFirst();
    assert.deepEqual(await stale, [{ id: "stale" }]);
    assert.deepEqual(await api.listProjects(), [{ id: "fresh" }]);
    assert.equal(listCalls, 2);
  } finally {
    globalThis.fetch = original;
  }
});

test("invalidating report lists drops stale in-flight pages and preserves other shared reads", async t => {
  const stalePage = Promise.withResolvers();
  const detail = Promise.withResolvers();
  const paths = [];
  let reportLists = 0;
  t.mock.method(globalThis, "fetch", async url => {
    const path = url.split("/backend/api/v1")[1].split("?")[0];
    paths.push(path);
    if (path === "/match-reports") return ++reportLists === 1 ? stalePage.promise : envelope({ total: 14 });
    if (path === "/match-reports/detail") return detail.promise;
    assert.equal(path, "/projects");
    return envelope([{ id: "project" }]);
  });

  await api.listProjects();
  const stale = api.listReports(2, 12, { scope: "product" });
  const originalDetail = api.getReport("detail");
  clearReadCache("/match-reports");
  const fresh = api.listReports(2, 12, { scope: "product" });
  const sharedFresh = api.listReports(2, 12, { scope: "product" });
  const sharedDetail = api.getReport("detail");
  await api.listProjects();
  assert.deepEqual(paths, ["/projects", "/match-reports", "/match-reports/detail", "/match-reports"]);

  assert.deepEqual(await Promise.all([fresh, sharedFresh]), [{ total: 14 }, { total: 14 }]);
  stalePage.resolve(envelope({ total: 11 }));
  assert.deepEqual(await stale, { total: 11 });
  assert.deepEqual(await api.listReports(2, 12, { scope: "product" }), { total: 14 });
  assert.equal(reportLists, 2);
  detail.resolve(envelope({ id: "detail" }));
  assert.deepEqual(await Promise.all([originalDetail, sharedDetail]), [{ id: "detail" }, { id: "detail" }]);
});

test("analysis tasks and session identity are never cached", async () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return envelope({ id: calls === 1 ? "task-1" : "current-user" });
  };
  try {
    await api.getAnalysisTask("task-1");
    await api.getAnalysisTask("task-1");
    assert.equal(calls, 2, "live task state must always be re-read");
    await api.getMe();
    await api.getMe();
    assert.equal(calls, 4, "session identity must always be re-read");
  } finally {
    globalThis.fetch = original;
  }
});

test("createCareerPlanAsync sends the idempotency key in body and header", async () => {
  const original = globalThis.fetch;
  let seen;
  globalThis.fetch = async (url, init) => {
    seen = { url, init, body: JSON.parse(init.body) };
    return envelope({ taskId: "task-9", status: "pending" }, 202);
  };
  try {
    const accepted = await api.createCareerPlanAsync(
      { resumeVersionId: "resume-1", projectVersionIds: ["project-1"], limit: 10, externalAiConsent: true },
      { idempotencyKey: "career-key-9" },
    );
    assert.deepEqual(accepted, { taskId: "task-9", status: "pending" });
    assert.ok(seen.url.endsWith("/career-plans/async"));
    assert.equal(seen.init.method, "POST");
    assert.equal(new Headers(seen.init.headers).get("X-Idempotency-Key"), "career-key-9");
    assert.deepEqual(seen.body, {
      resumeVersionId: "resume-1", projectVersionIds: ["project-1"], limit: 10,
      externalAiConsent: true, idempotencyKey: "career-key-9",
    });
  } finally {
    globalThis.fetch = original;
  }
});

test("requests receive a default timeout signal while caller cancellation passes through", async () => {
  const original = globalThis.fetch;
  const signals = [];
  globalThis.fetch = async (url, init) => {
    signals.push(init.signal);
    return envelope([]);
  };
  try {
    await api.listProjects();
    assert.ok(signals[0] instanceof AbortSignal, "a default timeout signal protects the read");
    const controller = new AbortController();
    await request("/applications/app-1/verification", { method: "POST", body: "{}", signal: controller.signal });
    assert.equal(signals[1], controller.signal, "external signal is passed through untouched");
    await request("/career-plans", { method: "POST", body: "{}" });
    assert.ok(signals[2] instanceof AbortSignal, "long sync AI routes still receive a timeout signal");
  } finally {
    globalThis.fetch = original;
  }
});

async function reportListModules() {
  const resolver = registerHooks({
    resolve(id, context, next) {
      return next(id.startsWith(".") && !extname(id) ? id + ".ts" : id, context);
    },
  });
  const workbench = await import("../src/lib/applicant-workbench.ts").finally(() => resolver.deregister());
  const Link = ({ children, href, ...props }) => React.createElement("a", { href, ...props }, children);
  const modules = {
    "@/lib/applicant-workbench": workbench,
    react: React,
    "react/jsx-runtime": jsx,
    "next/link": { __esModule: true, default: Link },
    "next/navigation": { useRouter: () => ({ push() {}, replace() {} }), useSearchParams: () => new URLSearchParams() },
    "@/lib/api/client": { api: { listReports: async () => ({ items: [], total: 0, page: 1, pageSize: 20 }) }, errorMessage: String },
    "@/lib/api/domain": {},
    "@/lib/report-navigation": {
      readReportListState: () => ({ q: "", jobId: "", candidateId: "", page: 1, includeHistory: false }),
      ...await import("../src/lib/report-navigation.ts"),
      reportListHref: () => "/reports",
      reportListQuery: () => ({ toString: () => "" }),
      reportVersionHref: (id, origin) => `/reports/${id}${origin ? `?${origin}` : ""}`,
    },
    "./AuthProvider": { useAuth: () => ({ user: { id: "student-1", role: "student" } }) },
    "./AccessGate": { ErrorNotice: () => null },
    "./ListPagination": { __esModule: true, default: () => null },
    "./ReportMaterialVersions": { reportMaterialCount: materials => materials?.length ? `本次材料 ${materials.length} 份` : "材料版本未记录" },
    "./WorkbenchTabs": { __esModule: true, default: () => null },
    "./ReportVersionHistory": { __esModule: true, default: () => null },
    "./ReportList.module.css": { __esModule: true, default: {} },
    "./IdentityName": { __esModule: true, default: () => null },
    "@/lib/demo-display-identity.js": demoDisplay,
  };
  modules["./ReportHistoryCard"] = loadTsx("../src/components/ReportHistoryCard.tsx", modules);
  return modules;
}

const { ReportListSkeleton, ReportHistoryCard } = loadTsx("../src/components/ReportList.tsx", await reportListModules());

test("report list loading renders three ledger-height skeleton rows", () => {
  const html = renderToStaticMarkup(React.createElement(ReportListSkeleton));
  assert.match(html, /role="status"/);
  assert.match(html, /正在加载报告/);
  assert.equal((html.match(/data-skeleton-row="true"/g) ?? []).length, 3);
  assert.match(html, /aria-busy="true"/);
  const css = readFileSync(new URL("../src/app/globals.css", import.meta.url), "utf8");
  assert.match(css, /\.report-skeleton-row\s*\{[\s\S]*?min-height:\s*84px/);
  assert.match(css, /prefers-reduced-motion:\s*reduce[\s\S]*?\.report-skeleton-line[\s\S]*?animation:\s*none/);
});

test("report cards render a compact verdict distribution only when counts exist", () => {
  const report = {
    id: "report-1", jobId: "job-1", jobTitle: "后端开发", candidateName: "甲",
    createdAt: "2026-11-20T10:00:00Z", summary: "",
  };
  const html = renderToStaticMarkup(React.createElement(ReportHistoryCard, {
    report: { ...report, verdictCounts: { supported: 3, partial: 2, claimedOnly: 1, gap: 0, unsupported: 0, total: 6 } },
  }));
  assert.match(html, /role="group" aria-label="证据分布：材料里有依据 3 项，待补充 2 项，简历提过，项目佐证不足 1 项，共 6 项"/);
  assert.doesNotMatch(html, /report-verdict-bar|report-verdict-segment|role="img"|width:/);
  assert.match(html, />有依据 <strong>3<\/strong> 项/);
  assert.match(html, /待补充 <strong>2<\/strong> 项/);
  assert.match(html, /data-tone="supported"/);
  assert.match(html, /data-tone="partial"/);
  assert.match(html, /data-tone="claimed"/);
  assert.doesNotMatch(html, /缺口|未覆盖/);
  const sparse = renderToStaticMarkup(React.createElement(ReportHistoryCard, {
    report: { ...report, verdictCounts: { supported: 1, partial: 0, claimedOnly: 0, gap: 2, unsupported: 3, total: 6 } },
  }));
  assert.match(sparse, /缺口 <strong>2<\/strong> 项/);
  assert.match(sparse, /未覆盖 <strong>3<\/strong> 项/);
  assert.doesNotMatch(sparse, /待补充|简历写过/);

  const legacy = renderToStaticMarkup(React.createElement(ReportHistoryCard, { report }));
  assert.doesNotMatch(legacy, /report-verdict-strip|证据分布：/);
  assert.match(legacy, /后端开发/);

  const empty = renderToStaticMarkup(React.createElement(ReportHistoryCard, {
    report: { ...report, verdictCounts: { supported: 0, partial: 0, claimedOnly: 0, gap: 0, unsupported: 0, total: 0 } },
  }));
  assert.doesNotMatch(empty, /report-verdict-strip|证据分布：/);
});

const { default: EvidenceSnippet, evidenceCompleteness, materialVersionNotice } = loadTsx("../src/components/EvidenceSnippet.tsx", {
  react: React,
  "react/jsx-runtime": jsx,
  "@/lib/source-label": { sourceLabel: evidence => evidence.filePath },
});

const baseEvidence = {
  filePath: "src/app.py", lineStart: 10, lineEnd: 18, snippet: "return items",
  contextComplete: false, contextNote: "缺少完整函数",
};

test("legacy contextComplete remains the fallback completeness signal", () => {
  assert.deepEqual(evidenceCompleteness({ ...baseEvidence }), { truncatedLines: 0, complete: false });
  assert.deepEqual(
    evidenceCompleteness({ ...baseEvidence, contextComplete: false, unitComplete: true, truncatedLines: 4 }),
    { truncatedLines: 4, complete: true },
  );
  const legacy = renderToStaticMarkup(React.createElement(EvidenceSnippet, { evidence: baseEvidence }));
  assert.match(legacy, /单个引用片段：缺少完整函数/);
  assert.match(legacy, /text-amber-800/);
});

test("truncated snippets explain the single-pass cap without asking for a re-upload", () => {
  const html = renderToStaticMarkup(React.createElement(EvidenceSnippet, {
    evidence: { ...baseEvidence, unitComplete: true, contextComplete: true, contextNote: "", truncatedLines: 12 },
  }));
  assert.match(html, /已展示单次上限内容，省略 12 行，无需重复上传原文件。/);
  assert.doesNotMatch(html, /内容已截断/);
});

test("a newer material version and a changed content hash both flag a historical line range", () => {
  const frozen = [{ kind: "project", id: "version-1", title: "订单统计", versionNumber: 1, contentHash: "material-hash-1" }];
  const latest = [{ kind: "project", id: "version-2", title: "订单统计", versionNumber: 2, contentHash: "material-hash-2" }];
  const evidence = { ...baseEvidence, projectVersionId: "version-1", contentHash: "material-hash-1" };
  const historical = renderToStaticMarkup(React.createElement(EvidenceSnippet, { evidence, materials: frozen, latestMaterials: latest }));
  assert.match(historical, /该行号属历史材料版本/);

  assert.match(
    materialVersionNotice({ ...baseEvidence, projectVersionId: "version-1", contentHash: "old-hash" }, frozen, [frozen[0]]),
    /历史材料版本/,
  );
  assert.equal(
    materialVersionNotice({ ...baseEvidence, projectVersionId: "version-1", contentHash: "material-hash-1" }, frozen, [frozen[0]]),
    "",
  );
  const current = renderToStaticMarkup(React.createElement(EvidenceSnippet, {
    evidence: { ...baseEvidence, projectVersionId: "version-2", contentHash: "material-hash-2" }, materials: latest, latestMaterials: latest,
  }));
  assert.doesNotMatch(current, /该行号属历史材料版本/);
});
