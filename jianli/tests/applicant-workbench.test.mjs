import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { extname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "postcss";
import { isApplicationTracking, TRACKING_HREF } from "../src/lib/notification-session.ts";
import { reportBackLink, reportVersionHref, WORKBENCH_GAPS, WORKBENCH_REPORTS } from "../src/lib/report-navigation.ts";
import { jobAnalysisHref } from "../src/lib/recommendation-selection.ts";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/link") return { url: "stub:next-link", shortCircuit: true };
    if (specifier.startsWith("@/")) {
      return nextResolve(new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href, context);
    }
    if (context.parentURL?.startsWith(new URL("../src/", import.meta.url).href) && specifier.startsWith(".") && !extname(specifier)) {
      return nextResolve(new URL(`${specifier}.ts`, context.parentURL).href, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "stub:next-link") {
      const react = JSON.stringify(pathToFileURL(require.resolve("react")).href);
      return { format: "module", shortCircuit: true, source: `import React from ${react}; export default function Link({ children, ...props }) { return React.createElement("a", props, children); }` };
    }
    if (url.endsWith(".module.css")) return { format: "module", source: "export default {}", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { code } = transform(readFileSync(fileURLToPath(url), "utf8"), {
      transforms: ["typescript", "jsx"], jsxRuntime: "automatic", production: true,
    });
    return { format: "module", source: code, shortCircuit: true };
  },
});

const {
  createWorkbenchSummary, recommendationCoverage, reportGapCount, workbenchCounts,
  workbenchEvidenceDistribution, workbenchMaterials, workbenchRecommendationError, workbenchReportGaps,
} = await import("../src/lib/applicant-workbench.ts");
const { ApiError } = await import("../src/lib/api/client.ts");
const { WorkbenchTabLinks } = await import("../src/components/WorkbenchTabLinks.tsx");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

test("workbench tabs keep the existing destinations and show only loaded totals", () => {
  const recommendationsHref = "/recommendations?resumeVersionId=r";
  const html = renderToStaticMarkup(React.createElement(WorkbenchTabLinks, { active: "overview", counts: { materials: 4, reports: 0, recommendations: 3 }, recommendationsHref }));
  assert.match(html, /href="\/applications"[^>]*>总览<\/a>/);
  assert.match(html, /href="\/portfolio"[^>]*>我的材料<span>4<\/span>/);
  assert.match(html, /href="\/reports"[^>]*>我的报告<span>0<\/span>/);
  assert.ok(html.includes(`href="${recommendationsHref}">推荐岗位<span>3</span></a>`));
  const trackingTab = html.match(/<a\b[^>]*\bdata-workbench-tab="tracking"[^>]*>([^<]*)<\/a>/);
  assert.ok(trackingTab, "tracking tab renders");
  assert.ok(trackingTab[0].includes(`href="${TRACKING_HREF}"`), "tracking tab keeps its destination");
  assert.equal(trackingTab[1], "投递记录", "tracking tab keeps its accessible label");
  assert.equal((html.match(/aria-current="page"/g) ?? []).length, 1);
});

test("the planning tab never requests matching or shows a cached count, and accepts only its own file return", () => {
  const source = readFileSync(new URL("../src/components/WorkbenchTabs.tsx", import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const location = new URL("http://localhost/recommendations");
  const navigation = new EventTarget();
  const effects = [];
  let controller = new AbortController(), reads = 0;
  const watchers = [];
  let returns = 0;
  const modules = {
    react: { useState: init => [init()], useEffect: cb => effects.push(cb), useSyncExternalStore: (_, get) => get() },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "@/lib/api/client": { api: {}, bindApiSession: () => ({ signal: controller.signal }) },
    "@/lib/job-visible-refresh": { watchJobReturns: (refresh, signal) => watchers.push({ refresh, signal }) },
    "@/lib/applicant-workbench": { workbenchCounts, createWorkbenchSummary: () => ({
      retryRecommendations() { returns++; },
      getSnapshot: () => ({ recommendation: { recommendations: [{ jobId: "old" }] } }), refreshMaterials() { reads++; }, refreshReports() {},
    }) },
    "@/lib/recommendation-selection": {},
    "./AuthProvider": { useAuth: () => ({ status: "authenticated", user: { id: "student", role: "student" } }) },
    "./WorkbenchTabLinks": { WorkbenchTabLinks },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", "location", "window", code)(id => modules[id], mod, mod.exports, location, { navigation });
  const hooks = mod.exports;
  const commit = () => effects.splice(0).forEach(run => run());
  const origin = "/recommendations?from=workbench&resumeVersionId=r";
  const back = origin + "&returnPlan=plan#plan-citation-c";
  const page = "/recommendations?returnPlan=plan&from=workbench#plan-citation-c";
  const preview = "/materials/project/p?from=recommendations&planId=plan&planCitation=c";
  const go = url => {
    location.href = new URL(url, location);
    navigation.dispatchEvent(new Event("currententrychange"));
  };
  function open(withOpener = true) {
    go(withOpener ? origin : back);
    const result = hooks.useRecommendationFileReturn();
    commit();
    result.remember({ opener: withOpener ? { url: location.search } : undefined, search: location.search,
      expandedAdvice: ["job"], projectPath: "/materials/project/p", planId: "plan", citationId: "c" });
    go(preview);
  }
  function check(url, expected) {
    go(url);
    const before = reads;
    const tabs = hooks.default({ active: "recommendations" });
    assert.equal(tabs.props.counts.recommendations, undefined);
    const result = hooks.useRecommendationFileReturn();
    commit();
    assert.equal(!!result.incoming, expected, url);
    assert.equal(reads, before);
  }
  check(origin, false);
  assert.equal(watchers.length, 0);
  const reports = hooks.default({ active: "reports" });
  commit();
  assert.equal(watchers.length, 1);
  assert.equal(watchers[0].signal, controller.signal);
  watchers[0].refresh();
  assert.equal(returns, 1);
  assert.equal(reads, 1);
  assert.equal(reports.props.counts.recommendations, 1);
  open();
  check(back, true);
  check(back, false);
  open();
  go(preview + "&fileId=other");
  check(page, true);
  for (const target of [back, page]) {
    open(false);
    check(target, true);
    check(target, false);
  }
  for (const wrong of [back.replace("=plan#", "=other#"), back.replace("=r&", "=other&"), page.replace("workbench", "other"),
    page.replace("=plan&", "=plan&returnPlan=plan&"), page.replace("=plan&", "=plan&returnTask=task&"), page + "2"]) {
    open();
    check(wrong, false);
  }
  open();
  go("/jobs");
  check(back, false);
  open();
  controller.abort();
  assert.equal(watchers[0].signal.aborted, true);
  controller = new AbortController();
  check(back, false);
  assert.equal(watchers.length, 1);
});

test("workbench counts are scoped to the authenticated session and refresh real totals", async () => {
  const resumes = [{ id: "resume", title: "简历", versions: [
    { id: "resume-v1", versionNumber: 1, status: "completed", createdAt: "2026-10-18T02:00:00Z" },
  ] }];
  const projects = [{ id: "project", name: "项目", versions: [
    { id: "project-v2", versionNumber: 2, status: "completed", createdAt: "2026-10-18T03:00:00Z" },
  ] }];
  const readers = {
    listReports: async () => ({ total: 33, page: 1, pageSize: 1, items: [] }),
    listResumes: async () => resumes,
    listProjects: async () => projects,
    recommendJobs: async () => ({ summary: "", materials: [], recommendations: [{ jobId: "job-1" }, { jobId: "job-2" }] }),
  };
  const firstSession = new AbortController();
  const first = createWorkbenchSummary(readers, firstSession.signal);
  await first.refreshReports();
  await first.setMaterials(resumes, projects);
  assert.deepEqual(workbenchCounts(first.getSnapshot()), { materials: 2, reports: 33, recommendations: 2 });

  firstSession.abort();
  assert.deepEqual(workbenchCounts(first.getSnapshot()), { materials: undefined, reports: undefined, recommendations: undefined });

  const secondSession = new AbortController();
  const second = createWorkbenchSummary({
    ...readers,
    listReports: async () => ({ total: 0, page: 1, pageSize: 1, items: [] }),
  }, secondSession.signal);
  await second.refreshReports();
  assert.deepEqual(workbenchCounts(second.getSnapshot()), { materials: undefined, reports: 0, recommendations: undefined });
  assert.deepEqual(workbenchCounts(first.getSnapshot()), { materials: undefined, reports: undefined, recommendations: undefined });
});

test("a failed material parse never surfaces the worker file-format message as the workbench cause", () => {
  const workerFailure = new ApiError("文件处理失败，请检查文件格式、编码或是否损坏", 502, 4025, "6580f7ca-9539-40ab-870d-61aeca092ab5");
  const message = workbenchRecommendationError(workerFailure);
  assert.equal(message, "暂时无法匹配推荐岗位。可以重试，或前往岗位发现。");
  assert.doesNotMatch(message, /文件格式|编码|损坏/);
  assert.match(workbenchRecommendationError(new ApiError("素材不可读", 409, 4095, "req-1")), /我的材料核对解析状态/);
  assert.doesNotMatch(workbenchRecommendationError(new ApiError("素材不可读", 409, 4095, "req-1")), /请求编号|req-1/);
  assert.equal(workerFailure.requestId, "6580f7ca-9539-40ab-870d-61aeca092ab5");
});

const workbenchStyles = parse(readFileSync(new URL("../src/components/ApplicantWorkbench.module.css", import.meta.url), "utf8"));
function declarations(scope, selector) {
  const rules = scope.nodes.filter(node => node.type === "rule" && node.selectors.includes(selector));
  assert.ok(rules.length, `Missing ${selector}`);
  return new Map(rules.flatMap(rule => rule.nodes.filter(node => node.type === "decl").map(({ prop, value }) => [prop, value])));
}

test("工作台换行时仅约束装饰下划线，保留标签焦点、滑动与辅助显示", () => {
  const bar = declarations(workbenchStyles, ".tabBar");
  assert.equal(bar.get("flex-wrap"), "wrap");
  assert.equal(bar.get("overflow-x") ?? bar.get("overflow") ?? "visible", "visible");
  const layer = declarations(workbenchStyles, ".tabIndicator");
  assert.equal(layer.get("inset"), "0");
  assert.equal(layer.get("overflow-x"), "clip");
  assert.equal(layer.get("pointer-events"), "none");
  assert.equal(layer.has("transform"), false);
  const line = declarations(workbenchStyles, ".tabIndicator::before");
  assert.equal(line.get("height"), "2px");
  assert.equal(line.get("width"), "var(--tab-active-width, 0px)");
  assert.match(line.get("transform"), /--tab-active-x.*--tab-active-y/);
  const animated = ".tabBar[data-indicator-animated] .tabIndicator::before";
  assert.match(declarations(workbenchStyles, animated).get("transition"), /transform 180ms.*width 180ms/);
  const media = query => workbenchStyles.nodes.find(node => node.type === "atrule" && node.params === query);
  assert.equal(declarations(media("(prefers-reduced-motion: reduce)"), animated).get("transition"), "none");
  assert.equal(declarations(media("(forced-colors: active)"), ".tabIndicator::before").get("background"), "Highlight");
});

test("工作台只移动箭头，完整推荐列表只过渡底色和标题颜色", () => {
  const jobs = parse(readFileSync(new URL("../src/components/MatchedJobs.module.css", import.meta.url), "utf8"));
  assert.equal(declarations(jobs, ".list li").get("overflow"), "visible");
  assert.equal(declarations(jobs, ".result .list li").get("transition"), "background-color 180ms ease-out");
  assert.equal(declarations(jobs, ".result .list h3").get("transition"), "color 180ms ease-out");
  const active = ".result .list li:is(:hover, :focus-within)";
  assert.deepEqual([...declarations(jobs, active)], [["background-color", "var(--matched-row-hover)"]]);
  assert.deepEqual([...declarations(jobs, active + " h3")], [["color", "var(--matched-title-hover)"]]);
  const compact = ".list[data-compact] li";
  const highlight = compact + ":is(:hover, :focus-within)";
  const arrow = highlight + " .open span";
  assert.equal(declarations(jobs, compact).get("transition"), "background-color 180ms ease-out");
  assert.equal(declarations(jobs, compact).get("border-radius"), "10px");
  assert.equal(declarations(jobs, highlight).get("background-color"), "var(--matched-row-hover)");
  assert.equal(declarations(jobs, highlight + " h3").get("color"), "var(--matched-title-hover)");
  assert.equal(declarations(jobs, arrow).get("transform"), "translateX(3px)");
  jobs.walkDecls(/^(transform|translate|scale|box-shadow)$/, decl => {
    assert.equal(decl.parent.selector, arrow);
    assert.equal(decl.prop, "transform");
  });
  const reduced = jobs.nodes.find(node => node.type === "atrule" && node.params === "(prefers-reduced-motion: reduce)");
  assert.equal(declarations(reduced, arrow).get("transform"), "none");
  for (const selector of [".result .list li", ".result .list h3", compact,
    ".list[data-compact] h3", ".list[data-compact] .open span"]) {
    assert.equal(declarations(reduced, selector).get("transition"), "none");
  }
});

test("workbench keeps a stable surface and highlights actionable rows without motion", () => {
  const css = workbenchStyles;
  for (const selector of [".panel", ".gapRow"]) {
    assert.notEqual(declarations(css, selector).get("overflow"), "hidden");
  }
  const hover = declarations(css, ".gapRow:is(:hover, :focus-within)");
  assert.ok(hover.get("background-color"));
  assert.equal(hover.has("transform"), false);
  assert.equal(hover.has("box-shadow"), false);
  assert.match(declarations(css, ".gapRow").get("transition"), /^background-color 180ms ease-out/);
  const reduced = css.nodes.find(node => node.type === "atrule" && node.params === "(prefers-reduced-motion: reduce)");
  assert.equal(declarations(reduced, ".gapRow").get("transition"), "none");
});

test("legacy application criteria and exact anchors still open tracking from notifications and reports", () => {
  const id = randomUUID();
  for (const target of [TRACKING_HREF, "/applications?view=action", "/applications?page=2", "/applications?q=Python",
    `/applications#application-${id}`, "/applications#workspace-career-plan", "/applications#workspace-recent-report"]) {
    const url = new URL(target, "http://localhost");
    assert.equal(isApplicationTracking(url.searchParams, url.hash), true, target);
  }
  for (const hash of ["", "#application-unknown", `#${WORKBENCH_REPORTS}`, `#${WORKBENCH_GAPS}`]) {
    assert.equal(isApplicationTracking(new URLSearchParams({ messages: "1" }), hash), false, hash);
  }
  for (const section of [WORKBENCH_REPORTS, WORKBENCH_GAPS, `${WORKBENCH_GAPS}/report-a/req-b`]) {
    const origin = `/applications#${section}`;
    const url = new URL(reportVersionHref("saved", origin, "#report-comparison"), "http://localhost");
    assert.deepEqual(reportBackLink(url.searchParams.get("from")), { href: origin, label: "求职工作台" });
  }
});

test("gap return restores only an exact pair of report and requirement ids", () => {
  const origin = "/applications#workbench-gaps/a/b";
  const url = new URL(reportVersionHref("a", origin, "#supplement-b"), "https://example.invalid");
  assert.equal(url.hash, "#supplement-b");
  assert.equal(isApplicationTracking(new URLSearchParams(), "#workbench-gaps/a/b"), false);
  assert.equal(reportBackLink(url.searchParams.get("from")).href, origin);
  for (const suffix of ["a", "a/", "a/b/c", "/b", "a/%20", "a/.."]) {
    assert.equal(reportBackLink("/applications#workbench-gaps/" + suffix).href, "/applications");
  }
});

test("material counts include in-progress resources and ready versions are grouped by owned material", () => {
  const version = (id, versionNumber, status, createdAt = "2026-10-18T02:00:00Z") => ({ id, versionNumber, status, createdAt });
  const rows = workbenchMaterials(
    [{ id: "resume", title: "简历", versions: [version("resume-v1", 1, "completed")] }, { id: "draft", versions: [version("draft-v1", 1, "running")] }],
    [
      { id: "project", name: "项目", versions: [version("project-v1", 1, "completed"), version("project-v3", 3, "running"), version("project-v2", 2, "completed")] },
      { id: "archived", isArchived: true, versions: [version("older-v1", 1, "completed")] },
    ],
  );
  assert.equal(rows.total, 3);
  assert.equal(rows.readyCount, 2);
  assert.equal(rows.resumeVersionId, "resume-v1");
  assert.deepEqual(rows.projectVersionIds, ["project-v2"]);
  assert.deepEqual(rows.preview.map(row => [row.kind, row.versionNumber]), [["resume", 1], ["project", 2]]);
});

test("default selection caps at five owned projects without selecting reference or archived files", () => {
  const versions = Array.from({ length: 8 }, (_, i) => ({
    id: String(i), versionNumber: 1, createdAt: "2026-12-0" + (i + 1), status: "completed",
  }));
  const rows = workbenchMaterials(
    [{ id: "r", versions: [versions[1], { ...versions[3], versionNumber: 2 }] }],
    versions.map((v, i) => ({ id: v.id, isArchived: i === 6,
      versions: [{ ...v, materialRole: i === 7 ? "reference" : "portfolio" }] })),
  );
  assert.equal(rows.resumeVersionId, "3");
  assert.deepEqual(rows.projectVersionIds, ["5", "4", "3", "2", "1"]);
});

test("evidence segments use actual requirement counts and never redistribute unclassified space", () => {
  for (const [counts, expected] of [
    [{ supported: 1, partial: 0, claimedOnly: 0, gap: 0, unsupported: 0, total: 1 }, [1, 0, 0]],
    [{ supported: 0, partial: 1, claimedOnly: 2, gap: 0, unsupported: 1, total: 4 }, [0, 3, 1]],
    [{ supported: 2, partial: 1, claimedOnly: 1, gap: 1, unsupported: 1, total: 6 }, [2, 3, 1]],
    [{ supported: 3, partial: 1, claimedOnly: 1, gap: 2, unsupported: 0, total: 7 }, [3, 4, 0]],
    [{ supported: 5, partial: 1, claimedOnly: 1, gap: 2, unsupported: 3, total: 12 }, [5, 4, 3]],
    [{ supported: 2, partial: 1, claimedOnly: 1, gap: 1, unsupported: 1, total: 12 }, [2, 3, 1]],
  ]) {
    const { rows, segments, total } = workbenchEvidenceDistribution(counts);
    const labels = ["材料里有依据", "还需补充", "暂未自动识别"];
    const tones = ["supported", "partial", "uncovered"];
    assert.equal(total, counts.total);
    assert.equal(reportGapCount(counts), expected[1]);
    assert.deepEqual(rows.map(row => [row.label, row.count]),
      expected.flatMap((count, i) => count || i === 0 ? [[labels[i], count]] : []));
    assert.deepEqual(segments.map(part => [part.tone, part.count]),
      expected.flatMap((count, i) => count ? [[tones[i], count]] : []));
    for (const part of segments) assert.ok(Math.abs(part.width - 100 * part.count / total) < 1e-9);
    const filled = segments.reduce((sum, part) => sum + part.width, 0);
    assert.ok(Math.abs(filled - 100 * expected.reduce((sum, n) => sum + n, 0) / total) < 1e-9);
  }
  assert.equal(workbenchEvidenceDistribution({ supported: 0, partial: 0, claimedOnly: 0, gap: 0, unsupported: 0, total: 0 }), null);
});

test("supplement preview uses exact saved requirements and excludes uncovered and reviewed items", () => {
  const report = {
    id: "saved", jobId: randomUUID(), jobTitle: "Python（合成演示）", actionPlan: [],
    items: [
      { requirementId: "unsupported", requirementTitle: "规则未覆盖", verdict: "unsupported", weight: 5 },
      { requirementId: "gap", requirementTitle: "接口并发（合成验收）", evidenceLevelGap: "补运行记录（离线合成）", verdict: "gap", weight: 3 },
      { requirementId: "rejected", requirementTitle: "已驳回", verdict: "claimed_only", confirmationStatus: "rejected", weight: 4 },
    ],
  };
  assert.deepEqual(workbenchReportGaps(report), [{ reportId: "saved", requirementId: "gap", title: "接口并发", job: "Python", hint: "补运行记录" }]);
});

test("recommendations describe saved requirement coverage and carry the matched material versions into comparison", () => {
  const job = {
    supportedCount: 3, requirementCount: 4, gaps: [],
    requirements: [
      { isRequired: true, skill: "Python", ruleVerdict: "supported" },
      { isRequired: true, skill: "SQL（合成）", ruleVerdict: "partial" },
      { isRequired: false, skill: "日志", ruleVerdict: "supported" },
      { isRequired: false, skill: "缓存", ruleVerdict: "supported" },
    ],
  };
  assert.equal(recommendationCoverage(job), "已覆盖 3/4 项核心要求 · 1 项部分支持");
  assert.equal(recommendationCoverage({ ...job, requirements: undefined }), "3/4 项材料里有依据（未区分完整与部分支持）");
  const from = "/applications#workbench-recommendations";
  const href = new URL(jobAnalysisHref("job", "resume", ["project-1", "project-2"], { workbenchOrigin: from }), "http://localhost");
  assert.equal(href.pathname, "/jobs/job");
  assert.deepEqual(href.searchParams.getAll("projectVersionId"), ["project-1", "project-2"]);
  assert.equal(href.searchParams.get("resumeVersionId"), "resume");
  assert.equal(href.searchParams.get("from"), from);
});

test("the frontend uses token references for raw hex and RGB colors", () => {
  const root = new URL("../src/", import.meta.url);
  for (const file of readdirSync(root, { recursive: true })) {
    const relative = file.replaceAll("\\", "/");
    if (!/\.(?:[cm]?[jt]sx?|css)$/.test(relative) || relative === "app/styles/tokens.css") continue;
    assert.doesNotMatch(readFileSync(new URL(relative, root), "utf8"), /(?<![\w/])#[\da-f]{3,8}\b|\brgba?\s*\(/i, relative);
  }
});
