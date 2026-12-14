import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { extname } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import * as display from "../src/lib/demo-display-identity.js";
import * as navigation from "../src/lib/report-navigation.ts";
import * as selection from "../src/lib/recommendation-selection.ts";
import { isApplicationTracking } from "../src/lib/notification-session.ts";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const resolver = registerHooks({
  resolve(id, context, next) {
    return next(id.startsWith(".") && !extname(id) ? id + ".ts" : id, context);
  },
});
const workbench = await import("../src/lib/applicant-workbench.ts").finally(() => resolver.deregister());
const moduleOf = value => ({ __esModule: true, default: value });
const modules = {
  react: React, "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": moduleOf(({ children, href, id, "aria-label": label }) =>
    React.createElement("a", { href, id, "aria-label": label }, children)),
  "@/lib/applicant-workbench": workbench, "@/lib/demo-display-identity.js": display,
  "@/lib/notification-session": { isApplicationTracking }, "@/lib/report-navigation": navigation,
  "@/lib/recommendation-selection": selection,
  "./IdentityName": moduleOf(() => null), "./AccessGate": moduleOf(({ children }) => children),
  "./ApplicationList": moduleOf(() => null), "./WorkbenchTabLinks": { WorkbenchTabLinks: () => null },
  "./ApplicantWorkbench.module.css": moduleOf({}), "./ApplicantOverview.module.css": moduleOf({}),
  "./ReportList.module.css": moduleOf({}),
};
function component(name, dependencies = modules) {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", "location", "history", code)(id => {
    assert.ok(id in dependencies, `Unexpected import ${id}`);
    return dependencies[id];
  }, mod, mod.exports, { hash: "" }, { state: null });
  return mod.exports;
}
modules["./ReportMaterialVersions"] = component("ReportMaterialVersions");
modules["./ReportHistoryCard"] = component("ReportHistoryCard");
const { ReportHistoryCard } = modules["./ReportHistoryCard"];
const counts = { supported: 1, partial: 0, gap: 0, claimedOnly: 0, unsupported: 4, total: 5 };
const report = {
  id: "report-a", jobId: "job-a", candidateId: "owner", jobTitle: "软件测试工程师",
  createdAt: "2026-10-19T00:25:43", verdictCounts: counts, isLatestForJob: true, jobReportCount: 2,
  materials: [
    { kind: "resume", id: "r1", title: "简历", versionNumber: 1 },
    { kind: "project", id: "ref", title: "参考库", versionNumber: 7, materialRole: "reference" },
    { kind: "project", id: "p2", title: "任务接口测试", versionNumber: 2 },
  ],
};
const card = changes => renderToStaticMarkup(React.createElement(ReportHistoryCard, { report: { ...report, ...changes }, own: true }));

test("saved unsupported is unassessed, while missing evidence and unknown categories stay separate", () => {
  const html = card();
  assert.match(html, /证据分布：有证据支持 1，未评估 4，共 5 项/);
  assert.match(html, /未评估 <strong>4<\/strong>/);
  assert.match(html, /data-tone="unsupported" style="width:80%"/);
  assert.doesNotMatch(html, /未覆盖|证据不足|待补充/);
  const legacy = card({ verdictCounts: { ...counts, gap: 1, unsupported: 1, total: 6 } });
  assert.match(legacy, /证据不足 1，未评估 1，未分类 3，共 6 项/);
  assert.equal((legacy.match(/class="report-verdict-segment"/g) ?? []).length, 3);
  const unknown = card({ verdictCounts: { ...counts, supported: 0, unsupported: 0 } });
  assert.match(unknown, /共 5 项 · 暂无分类明细/);
  assert.doesNotMatch(unknown, /未评估|证据不足|待补充/);
  assert.match(card({ verdictCounts: null }), /暂无逐项统计/);
  assert.doesNotMatch(card({ verdictCounts: null }), /证据分布|未评估|证据不足/);
});

test("same-title reports identify the saved version and exact time without borrowing a different snapshot", () => {
  const current = card();
  assert.match(current, /查看报告 · 软件测试工程师 · 2026\/10\/19 00:25:43 · 任务接口测试 v2/);
  assert.match(current, /版本对比 · 软件测试工程师 · 2026\/10\/19 00:25:43 · 任务接口测试 v2/);
  assert.match(current, /本次材料 3 份/);
  assert.doesNotMatch(current, /参考库/);
  const earlier = card({ id: "prior", createdAt: "2026-10-19T00:15:12", isLatestForJob: false, materials: [report.materials[1]] });
  assert.match(earlier, /报告 · 软件测试工程师 · 2026\/10\/19 00:15:12 · 参考库 v7 · 第三方参考/);
  assert.match(earlier, /历史报告/);
  assert.match(earlier, /href="\/reports\/prior\?from=focus%3Dreport-card-compare-prior#report-comparison"/);
  assert.doesNotMatch(earlier, /任务接口测试|最新报告/);
  assert.match(card({ materials: [] }), /材料版本未记录/);
});

// Mount, settle the reads, then render their real React children. No network or browser.
async function renderAfterReads(name, dependencies, loading, exercise) {
  const cells = [], effects = [], cleanup = [];
  let index = 0;
  const hooks = {
    useSyncExternalStore: (_subscribe, get) => get(),
    useRef(value) { const i = index++; return cells[i] ??= { current: value }; },
    useMemo(factory) { const i = index++; return cells[i] ??= factory(); },
    useState(value) {
      const i = index++;
      if (!(i in cells)) cells[i] = value;
      return [cells[i], next => { cells[i] = typeof next === "function" ? next(cells[i]) : next; }];
    },
    useEffect(effect, keys) {
      const i = index++;
      if (keys && cells[i]?.length === keys.length && keys.every((key, j) => Object.is(key, cells[i][j]))) return;
      cells[i] = keys;
      effects.push(() => { cleanup[i]?.(); cleanup[i] = effect(); });
    },
  };
  const imports = { ...modules, ...dependencies, react: hooks };
  imports["./WorkbenchTabs"] ??= component("WorkbenchTabs", imports);
  const { default: Page } = component(name, imports);
  const render = async () => {
    index = 0;
    const html = renderToStaticMarkup(React.createElement(Page));
    effects.splice(0).forEach(run => run());
    await new Promise(resolve => setImmediate(resolve));
    return html;
  };
  assert.match(await render(), loading);
  const html = await render();
  if (exercise) await exercise(render);
  cleanup.forEach(dispose => dispose?.());
  return html;
}

test("report list distinguishes jobs from all saved versions and preserves history on the detail link", async () => {
  for (const [query, view, total] of [["", "jobs", 2], ["history=1", "reports", 25]]) {
    const html = await renderAfterReads("ReportList", {
      "next/navigation": { useSearchParams: () => new URLSearchParams(query), useRouter: () => ({}) },
      "./AuthProvider": { useAuth: () => ({ user: { id: "owner", role: "student" } }) },
      "./WorkbenchTabs": moduleOf(() => null),
      "./ListPagination": moduleOf(({ label }) => React.createElement("nav", { "aria-label": label })),
      "@/lib/api/client": { api: { async listReports(page, pageSize, filters) {
        assert.deepEqual([page, pageSize, filters.scope, filters.view], [1, 20, "product", view]);
        return { items: [report], total, page, pageSize };
      } } },
    }, /正在加载报告/);
    if (query) {
      assert.match(html, /含历史版本，共 25 份报告/);
      assert.match(html, /aria-label="报告分页"/);
      assert.match(html, /from=history%3D1%26focus%3Dreport-card-title-report-a/);
    } else {
      assert.match(html, /每个岗位显示最新报告，共 2 个岗位/);
      assert.doesNotMatch(html, /含历史版本|aria-label="岗位分页"/);
    }
  }
});

function overview(snapshot, summary = {}) {
  return renderAfterReads("ApplicantWorkbench", {
    "next/navigation": { useSearchParams: () => new URLSearchParams() },
    "./WorkbenchTabs": { useWorkbenchSummary: () => ({ summary }) },
    "@/lib/api/client": {
      api: { async listReports(page, size, scope) {
        assert.deepEqual([page, size, scope], [1, 3, { scope: "product", view: "jobs" }]);
        return { items: [report] };
      } },
      request: async path => {
        assert.equal(path, "/workbench/summary");
        if (snapshot instanceof Error) throw snapshot;
        return snapshot;
      },
      errorMessage: reason => reason.message,
    },
  }, /正在读取待补证要求/);
}

test("workbench counts all versions from the overview, reads one extra row only after failure and recovers on retry", async () => {
  for (const total of [1, 33, 120, null]) {
    const requests = [];
    const { signal } = new AbortController();
    const runtime = modules["react/jsx-runtime"];
    let retry;
    let reportCount = total;
    const html = await renderAfterReads("ApplicantWorkbench", {
      "next/navigation": { useSearchParams: () => new URLSearchParams() },
      "./AuthProvider": { useAuth: () => ({ status: "authenticated", user: { id: "owner", role: "student" } }) },
      "react/jsx-runtime": { ...runtime, jsx(type, props, key) {
        if (type === "button" && props.children === "重试") retry = props.onClick;
        return runtime.jsx(type, props, key);
      } },
      "@/lib/api/client": {
        bindApiSession: () => ({ signal }), errorMessage: error => error.message,
        api: {
          async listResumes() { return []; }, async listProjects() { return []; },
          async listReports(page, size, { scope, view }) {
            requests.push([page, size, scope, view]);
            return { items: [report], total: view === "reports" ? 33 : 1 };
          },
        },
        async request(path) {
          requests.push(path);
          if (reportCount === null) throw new Error("读取超时");
          return { reportCount, jobCount: 1, gapCount: 0, preview: [] };
        },
      },
    }, /正在读取待补证要求/, async render => {
      if (total !== null) return;
      assert.match(await render(), /已生成报告<\/span><span><strong>33<\/strong> 份/);
      reportCount = 120;
      retry();
      assert.match(await render(), /正在读取待补证要求/);
      assert.match(await render(), /已生成报告<\/span><span><strong>120<\/strong> 份/);
    });
    const expected = [[1, 3, "product", "jobs"], "/workbench/summary"];
    if (total === null) expected.push([1, 1, "product", "reports"], "/workbench/summary");
    else assert.ok(html.includes(`已生成报告</span><span><strong>${total}</strong> 份`));
    assert.deepEqual(requests, expected);
  }
});

test("other summary users still refresh the report total even when material refresh is skipped", async () => {
  const { signal } = new AbortController();
  let total = 1;
  const { useWorkbenchSummary: readSummary } = component("WorkbenchTabs", {
    ...modules, react: { useEffect: effect => effect(), useSyncExternalStore: (_, read) => read() },
    "./AuthProvider": { useAuth: () => ({ status: "authenticated", user: { id: "owner", role: "student" } }) },
    "@/lib/api/client": { bindApiSession: () => ({ signal }), api: {
      async listReports(page, size, filters) {
        assert.deepEqual([page, size, filters], [1, 1, { scope: "product", view: "reports" }]);
        return { total };
      },
    } },
  });
  assert.equal(readSummary({}, true).summary.reportTotal, undefined);
  await new Promise(resolve => setImmediate(resolve));
  total = 33;
  assert.equal(readSummary({}, true).summary.reportTotal, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(readSummary({ readReportTotal: false }, true).summary.reportTotal, 33);
});

test("overview keeps distinct report, job and gap totals, and exact requirement and version links", async () => {
  const html = await overview({ reportCount: 33, jobCount: 14, gapCount: 7, preview: [
    { reportId: "report-b", requirementId: "req-4", jobId: "job-b", jobTitle: "后端岗", title: "Redis 缓存", hint: "补充运行记录" },
  ] });
  for (const anchor of ["reports", "recommendations", "materials", "gaps"]) {
    assert.ok(html.includes(`href="#workbench-${anchor}"`));
    assert.ok(html.includes(`id="workbench-${anchor}"`));
  }
  assert.match(html, /已生成报告<\/span><span><strong>33<\/strong> 份/);
  assert.match(html, /已对照 14 个岗位/);
  assert.match(html, /待补证要求<\/span><span><strong>7<\/strong> 项/);
  assert.match(html, /任务接口测试 v2/);
  assert.match(html, /有证据支持 <strong>1\/5<\/strong>/);
  assert.match(html, /aria-label="证据分布：有证据支持 1，未评估 4，共 5 项"/);
  assert.doesNotMatch(html, /本次材料 3 份|待补充 <strong>/);
  assert.ok(html.indexOf('id="workbench-gaps"') < html.indexOf('id="workbench-materials"'));
  assert.match(html, /\/reports\/report-b\?from=%2Fapplications%23workbench-gaps#supplement-req-4/);
  assert.match(html, /\/reports\/report-a\?from=%2Fapplications%23workbench-reports#report-comparison/);
});

test("a filtered-out preview, zero saved gaps and a failed read have different outcomes", async () => {
  const empty = { reportCount: 3, jobCount: 1, gapCount: 0, preview: [] };
  assert.match(await overview(empty), /当前暂无待补证要求/);
  const filtered = await overview({ ...empty, gapCount: 2 });
  assert.match(filtered, /暂无可直接补证的条目/);
  assert.match(filtered, /href="\/reports">核对报告/);
  assert.doesNotMatch(filtered, /当前暂无待补证要求/);
  const failed = await overview(new Error("读取超时"));
  assert.match(failed, /role="alert"><p>读取超时<\/p><button[^>]*>重试/);
  assert.doesNotMatch(failed, /当前暂无待补证要求|待补证要求<\/span><span><strong>0/);
});

test("same-title rule recommendations preserve the matched versions and each company's job ID", async () => {
  const same = { jobTitle: "后端岗", matchedSkills: [], supportedCount: 1, requirementCount: 2, gaps: [] };
  const html = await overview({ reportCount: 3, jobCount: 1, gapCount: 0, preview: [] }, {
    materials: { total: 4, readyCount: 3, preview: [], resumeVersionId: "stale" },
    recommendation: {
      materials: [{ kind: "resume", id: "r1" }, { kind: "project", id: "p2" }],
      recommendations: [{ ...same, jobId: "alpha", companyName: "甲公司" }, { ...same, jobId: "beta", companyName: "乙公司" }],
    },
  });
  for (const [id, name] of [["alpha", "甲公司"], ["beta", "乙公司"]]) {
    assert.ok(html.includes(`href="/jobs/${id}?resumeVersionId=r1&amp;projectVersionId=p2&amp;from=%2Fapplications%23workbench-recommendations" aria-label="一键对照 · ${name} · 后端岗"`));
  }
  assert.match(html, /按规则匹配 · 2 份材料/);
  assert.ok(html.includes('href="/recommendations?resumeVersionId=r1&amp;projectVersionId=p2&amp;from=%2Fapplications%23workbench-recommendations">推荐岗位'));
  assert.match(html, /href="\/jobs">去岗位发现/);
  assert.doesNotMatch(html, /stale/);
});
