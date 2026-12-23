import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { extname } from "node:path";
import * as plans from "../src/lib/career-plan-display.ts";
import * as labels from "../src/lib/demo-display-identity.js";
import * as verdicts from "../src/lib/verdict-display.js";
import * as navigation from "../src/lib/recommendation-selection.ts";
import * as reports from "../src/lib/recommendation-reports.ts";
import * as reportNavigation from "../src/lib/report-navigation.ts";
import * as sources from "../src/lib/source-label.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
registerHooks({ resolve(id, context, next) {
  return next(id.startsWith(".") && !extname(id) ? id + ".ts" : id, context);
} });
const workbench = await import("../src/lib/applicant-workbench.ts");

const selection = { resumeVersionId: "resume", projectVersionIds: ["p2", "p1", "skipped"] };
const materials = [{ kind: "resume", id: "resume" }, ...["p2", "p1"].map(id => ({
  kind: "project", id, title: "接口项目", versionNumber: 1,
}))];
const requirement = (skill, text, ruleVerdict = "supported") =>
  ({ skill, text, ruleVerdict, weight: 1, isRequired: true });
const evidence = {
  skill: "SQL", filePath: "p2/src/query.sql", citationId: "J27-E2",
  lineStart: 12, lineEnd: 15, snippet: "select user_id\nfrom users",
  projectVersionId: "p2", projectFileId: "file-37",
};
const jobs = ["c", "a", "b", "f", "e"].map((id, index) => ({
  jobId: id, jobTitle: index === 0 || index === 2 ? "测试工程师" : "岗位 " + id,
  companyName: "公司" + id, city: "广州", priority: index === 0 ? "explore" : "high",
  requirements: [requirement("SQL", "查询" + id), requirement("SQL", "统计" + id, "partial"),
    requirement(index === 0 ? "Python" : "Git", "提交记录", "unsupported")],
  requirementCount: 3, supportedCount: 2, assessedCount: 2, evidence: [evidence],
}));
const response = { recommendations: jobs, materials, skippedProjectCount: 1 };
const summary = { recommendation: response, materials: selection };
const session = new AbortController().signal;

const modules = {
  react: React, "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": ({ href, children }) => React.createElement("a", { href }, children),
  "@/lib/api/client": { api: {} },
  "@/lib/job-visible-refresh": { watchJobReturns() {} },
  "@/lib/applicant-workbench": workbench,
  "@/lib/demo-display-identity.js": labels,
  "@/lib/career-plan-display": plans,
  "@/lib/source-label": sources,
  "@/lib/verdict-display.js": verdicts,
  "@/lib/recommendation-selection": navigation,
  "@/lib/recommendation-reports": reports,
  "@/lib/report-navigation": reportNavigation,
  "./RecommendationResults.module.css": {},
  "./AccessGate": { ErrorNotice: ({ message, retryLabel }) => message + retryLabel },
  "./EvidenceSnippet": ({ evidence }) => evidence.snippet,
  "./ProjectFileReader": () => assert.fail("full file should only open on request"),
};

function load(name, overrides = {}, environment = {}) {
  const src = readFileSync(new URL("../src/components/" + name + ".tsx", import.meta.url), "utf8");
  const { code } = transform(src, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", ...Object.keys(environment), code)(
    id => overrides[id] ?? modules[id], mod, mod.exports, ...Object.values(environment));
  return mod.exports;
}
const comparison = modules["./CareerRequirementsComparison"] = load("CareerRequirementsComparison");
const quotes = modules["./RecommendationCitations"] = load("RecommendationCitations");
const results = (snapshot = summary) => load("RecommendationResults", {
  "./WorkbenchTabs": { useWorkbenchSummary: () => ({ summary: snapshot, session }) },
});
const render = (component, props) => renderToStaticMarkup(React.createElement(component, props));
const page = snapshot => render(results(snapshot).default, {
  selection, workbenchOrigin: "/applications#workbench-recommendations",
  toggleMaterials: "更换材料", children: "AI 职业规划",
});

test("the tab and overview use one response even when matching skipped a project", () => {
  const { selectionSource } = results();
  assert.equal(selectionSource(selection, summary), "workbench");
  assert.equal(selectionSource({ ...selection, projectVersionIds: ["p2", "p1"] }, summary), "workbench");
  for (const projectVersionIds of [[], ["p1"], ["p1", "p2"], ["p2", "p3"]]) {
    assert.equal(selectionSource({ ...selection, projectVersionIds }, summary), "selected");
  }
  assert.equal(selectionSource({ ...selection, resumeVersionId: "other" }, summary), "selected");
  assert.equal(selectionSource(selection, {}), "pending");
  assert.equal(selectionSource(selection, { materials: selection, recommendationError: "读取失败" }), "workbench");
});

test("all jobs retain response order and distinct destinations, including same-name jobs", () => {
  const html = page();
  assert.match(html, /推荐岗位<span>5<\/span>/);
  assert.deepEqual(Array.from(html.matchAll(/data-job-id="([^"]+)"/g), match => match[1]), ["c", "a", "b", "f", "e"]);
  assert.ok(html.indexOf("recommendation-job-e") < html.indexOf("AI 职业规划"));
  assert.match(html, /公司c · 测试工程师，材料引用 1 条/);
  assert.match(html, /公司b · 测试工程师，材料引用 1 条/);
  assert.match(html, /基于 1 份简历和 2 个项目版本自动匹配 · 已跳过 1 份不可用的项目材料/);
  assert.match(html, /对比 测试工程师/);
  assert.match(html, /项目里有依据 1\/3 项/);
  assert.doesNotMatch(html, /项目里有依据 2\/3 项/);
  const links = Array.from(html.matchAll(/href="([^"]+)"/g), match =>
    new URL(match[1].replaceAll("&amp;", "&"), "https://localhost"));
  assert.deepEqual(links.map(url => url.pathname + url.hash), jobs.map(job => "/jobs/" + job.jobId));
  assert.equal(html.match(/aria-hidden="true">查看详情 →/g).length, jobs.length);
  assert.doesNotMatch(html, /查看要求|生成匹配报告|#job-match/);
  for (const { searchParams } of links) {
    assert.deepEqual(searchParams.getAll("projectVersionId"), ["p2", "p1"]);
    assert.equal(searchParams.get("resumeVersionId"), "resume");
    assert.equal(searchParams.get("returnRecommendations"), "1");
    assert.equal(searchParams.get("from"), "/applications#workbench-recommendations");
    assert.equal(searchParams.get("returnPlan"), null);
  }
});

test("a saved plan uses only its own versions and plan links, never the draft or a new recommendation", () => {
  const plan = { ...response, materials: [{ kind: "resume", id: "prior" }, { kind: "project", id: "used" }] };
  const component = load("RecommendationResults", {
    "./WorkbenchTabs": { useWorkbenchSummary: () => assert.fail("saved plan requested live recommendations") },
  }).default;
  const html = render(component, { plan, planOrigin: { planId: "saved" }, planCitations: item =>
    React.createElement("span", { id: "plan-citation-" + item.jobId }, "原始文件") });
  assert.match(html, /对比 测试工程师/);
  for (const job of jobs) {
    assert.ok(html.includes('id="plan-job-' + job.jobId + '"'));
    assert.ok(html.includes('id="plan-citation-' + job.jobId + '"'));
    const target = "/jobs/" + job.jobId + "?resumeVersionId=prior&amp;projectVersionId=used&amp;returnPlan=saved";
    assert.ok(html.includes('href="' + target + '"'));
    assert.equal(html.split('href="' + target + '"').length, 2);
  }
  assert.doesNotMatch(html, /查看要求|生成匹配报告|#job-match|returnRecommendations|projectVersionId=p2|projectVersionId=skipped/);
  const unavailable = render(component, { plan: { ...plan, materials: [] }, planOrigin: { planId: "saved" } });
  assert.match(unavailable, /请先核对材料版本/);
  assert.doesNotMatch(unavailable, /#job-match|resumeVersionId=resume/);
});

test("a verified report has its own link without replacing the job link or the saved-plan return", () => {
  const component = load("RecommendationResults", {
    react: { ...React, useState: initial => [initial === undefined
      ? { result: response, reports: new Map([["b", "report-b"]]) } : initial, () => {}] },
  }).default;
  const html = render(component, { plan: response, planOrigin: { planId: "saved" } });
  const url = new URL(html.match(/href="(\/reports\/report-b[^"]+)"/)[1], "https://localhost");
  assert.equal(url.searchParams.get("from"), "/recommendations?resumeVersionId=resume&projectVersionId=p2&projectVersionId=p1&returnPlan=saved#plan-job-b");
  assert.equal(html.match(/查看报告/g).length, 1);
  assert.equal(html.match(/查看详情 →/g).length, jobs.length);
  assert.equal(html.match(/href="\/jobs\//g).length, jobs.length);
  assert.match(html, /href="\/jobs\/b\?[^"#]+"/);
  assert.doesNotMatch(html, /生成匹配报告|#job-match/);
  const newer = render(component, { plan: { ...response }, planOrigin: { planId: "later" } });
  assert.doesNotMatch(newer, /report-b|查看报告/);
});

test("whole-row job links keep temporary task identity and leave citation and disclosure controls independent", () => {
  const links = [], returns = [];
  const history = { state: { keep: true }, replaceState(state, _, href) { returns.push([state, href]); } };
  const taskId = "12345678-1234-1234-1234-123456789abc";
  const component = load("RecommendationResults", {
    "./RecommendationResults.module.css": { jobLink: "jobLink", detailHint: "detailHint", row: "row" },
    "next/link": ({ onNavigate, ...props }) => {
      links.push({ ...props, onNavigate });
      return React.createElement("a", props);
    },
  }, { history }).default;
  const html = render(component, { plan: response, planOrigin: { taskId, jobsContext: "q=SQL" },
    planCitations: job => React.createElement("details", null, React.createElement("summary", null, "待补充"),
      React.createElement("a", { href: "/materials/project/" + job.jobId }, "原始文件")) });
  assert.equal(links.length, jobs.length);
  for (const [i, link] of links.entries()) {
    const job = jobs[i];
    assert.equal(link.className, "jobLink");
    assert.equal(link["aria-label"], job.companyName + " · " + job.jobTitle + "，查看详情");
    assert.equal(link.href, navigation.jobAnalysisHref(job.jobId, "resume", ["p2", "p1"], { taskId, jobsContext: "q=SQL" }));
    assert.equal(link.children, job.jobTitle);
    link.onNavigate();
    assert.deepEqual(returns[i], [{ keep: true }, navigation.recommendationJobReturnHref(job.jobId, "resume",
      ["p2", "p1"], { taskId, jobsContext: "q=SQL" })]);
  }
  assert.equal(html.match(/<details><summary>待补充<\/summary><a href="\/materials\//g).length, jobs.length);
  assert.equal(html.match(/<span class="detailHint" aria-hidden="true">查看详情 →<\/span>/g).length, jobs.length);
  const css = readFileSync(new URL("../src/components/RecommendationResults.module.css", import.meta.url), "utf8");
  assert.match(css, /\.jobLink::after\s*\{[^}]*position: absolute;[^}]*inset: 0;[^}]*z-index: 1;/);
  assert.match(css, /a:not\(\.jobLink\), button, summary, \[id\^="plan-citation-"\][^{]*\{[^}]*z-index: 2;/);
  assert.match(css, /\.detailHint\s*\{[^}]*pointer-events: none;[^}]*opacity: 0;/);
  assert.match(css, /\.jobLink:hover, \.jobLink:focus-visible[^{}]*\.detailHint\s*\{ opacity: 1; transform: translateX\(3px\)/);
  assert.match(css, /\.row:has\(\.jobLink:hover, \.jobLink:focus-visible\)[^{}]*\{ background-color: var\(--matched-row-hover\)/);
  assert.doesNotMatch(css, /\.row:hover\s*\{[^}]*\b(?:transform|box-shadow):/);
  assert.match(css, /prefers-reduced-motion: reduce[^}]*\.detailHint\s*\{ transition: none;/);
});

test("opening saved history locks detail actions and keeps one custom response behind the material editor", async () => {
  const custom = { resumeVersionId: "resume", projectVersionIds: ["p1"] };
  const state = [], effects = [], dependencies = [], reads = [];
  let index = 0;
  const component = load("RecommendationResults", {
    react: {
      ...React,
      useState(initial) {
        const i = index++;
        if (!(i in state)) state[i] = initial;
        return [state[i], value => { state[i] = value; }];
      },
      useEffect(run, deps) {
        const i = index++;
        if (dependencies[i] && deps.every((dep, j) => Object.is(dep, dependencies[i][j]))) return;
        dependencies[i] = deps;
        effects.push(run);
      },
    },
    "./WorkbenchTabs": { useWorkbenchSummary: () => ({ summary, session }) },
    "@/lib/api/client": { api: { async recommendJobs(body) { reads.push(body); return response; } } },
  }, { location: { hash: "" }, window: { addEventListener() {} } }).default;
  const draw = props => {
    index = 0;
    const html = render(component, { selection: custom, materialForm: "材料选择", ...props });
    for (const effect of effects.splice(0)) effect();
    return html;
  };
  draw();
  await Promise.resolve();
  const original = draw();
  assert.match(original, /data-job-id="c".*data-job-id="a".*data-job-id="b"/);
  const pending = draw({ historyLoading: true });
  const controls = pending.match(/<button[^>]+>/g);
  assert.equal(controls.length, jobs.length + 1);
  assert.doesNotMatch(pending, /href="\/jobs\//);
  assert.ok(controls.every(button => button.includes("disabled")));
  assert.equal(draw({ readingPlan: true }), "材料选择");
  assert.equal(draw(), original);
  assert.deepEqual(reads, [custom]);
});

test("a verified file return reuses the exact response for both selection sources without rematching", () => {
  const reversed = { ...response, recommendations: [...jobs].reverse() };
  for (const [snapshot, selected] of [
    [summary, selection], [summary, { ...selection, projectVersionIds: ["p1"] }], [{}, selection],
    [{ ...summary, recommendationError: "读取失败" }, selection],
  ]) {
    const effects = [], responseRef = {};
    const component = load("RecommendationResults", {
      react: { ...React, useEffect: effect => effects.push(effect) },
      "./WorkbenchTabs": { useWorkbenchSummary: (_, returning) => {
        assert.equal(returning, true);
        return { summary: snapshot, session };
      } },
      "@/lib/api/client": { api: { recommendJobs: () => assert.fail("unnecessary recommendation request") } },
    }, { location: { hash: "#plan-citation-J1-E1" }, window: { addEventListener() {} } }).default;
    const html = render(component, { selection: selected, responseRef, restored: reversed });
    effects.forEach(run => run());
    if (snapshot.recommendationError) {
      assert.match(html, /读取失败/);
      assert.equal(responseRef.current, undefined);
      assert.doesNotMatch(html, /data-job-id/);
    } else {
      assert.equal(responseRef.current, reversed);
      assert.deepEqual(Array.from(html.matchAll(/data-job-id="([^"]+)"/g), match => match[1]), ["e", "f", "b", "a", "c"]);
    }
  }
});

function liveResults(snapshot, selected, restored) {
  const state = [], requests = [], effects = [], responseRef = {};
  let cursor = 0, refresh, controller = new AbortController();
  const retryRecommendations = () => { requests.push("workbench"); };
  const component = load("RecommendationResults", {
    react: {
      useState(initial) {
        const i = cursor++;
        if (!(i in state)) state[i] = initial;
        return [state[i], value => { state[i] = typeof value === "function" ? value(state[i]) : value; }];
      },
      useEffect(run, deps) {
        const i = cursor++;
        if (state[i] && deps.every((dep, j) => Object.is(dep, state[i].deps[j]))) return;
        effects.push(() => {
          state[i]?.stop?.();
          state[i] = { deps, stop: run() };
        });
      },
    },
    "./WorkbenchTabs": { useWorkbenchSummary: (_, returning, automatic) => {
      assert.equal(returning, !!restored);
      assert.equal(automatic, false);
      return { summary: snapshot, retryRecommendations, session: controller.signal };
    } },
    "@/lib/job-visible-refresh": { watchJobReturns(fn, signal) {
      assert.equal(signal, controller.signal);
      refresh = fn;
      return () => { refresh = undefined; };
    } },
    "@/lib/api/client": { api: { recommendJobs(body) {
      return new Promise(resolve => requests.push({ body, resolve }));
    } } },
  }).default;
  return {
    requests, responseRef,
    get refresh() { return refresh; },
    replace(value) { snapshot = value; },
    switchAccounts() { controller.abort(); controller = new AbortController(); },
    draw(props = {}) {
      cursor = 0;
      const view = component({ selection: selected, restored, responseRef, ...props });
      const rows = view.type(view.props);
      for (const commit of effects.splice(0)) commit();
      return rows.props.result;
    },
  };
}

test("a visible workbench refresh supersedes the restored copy, leaving saved planning untouched", () => {
  const restored = { ...response, recommendations: [...jobs].reverse() };
  const empty = { ...response, recommendations: [] };
  const live = liveResults(summary, selection, restored);
  assert.equal(live.draw(), restored);
  assert.deepEqual(live.requests, []);
  live.draw({ historyLoading: true });
  assert.equal(live.refresh, undefined);
  live.draw({ readingPlan: true });
  assert.equal(live.refresh, undefined);
  assert.equal(live.draw(), restored);
  live.refresh();
  assert.deepEqual(live.requests, ["workbench"]);
  live.replace({ ...summary, recommendation: empty });
  assert.equal(live.draw(), empty);
  assert.equal(live.responseRef.current, empty);
  assert.equal(restored.recommendations.length, jobs.length);
  const saved = results().default({ plan: restored });
  assert.equal(saved.props.result, restored);
  assert.equal(saved.props.saved, true);
  const priorAccount = liveResults(summary, selection, restored);
  priorAccount.draw();
  priorAccount.switchAccounts();
  assert.equal(priorAccount.draw(), undefined);
  assert.equal(priorAccount.refresh, undefined);
});

test("custom and restored results rematch only their exact versions, even without a workbench snapshot", async () => {
  const selected = { ...selection, projectVersionIds: ["p1"] };
  const latest = { ...response, recommendations: [jobs[2]] };
  for (const [snapshot, restored] of [[summary, undefined], [summary, response], [{}, response]]) {
    const live = liveResults(snapshot, selected, restored);
    assert.equal(live.draw(), restored);
    assert.equal(live.requests.length, restored ? 0 : 1);
    live.refresh();
    live.draw();
    assert.deepEqual(live.requests.at(-1).body, selected);
    assert.equal(live.requests.length, restored ? 1 : 2);
    live.requests.at(-1).resolve(latest);
    await Promise.resolve();
    if (!restored) live.requests[0].resolve(response);
    await Promise.resolve();
    assert.equal(live.draw(), latest);
    assert.equal(live.responseRef.current, latest);
    live.refresh();
    live.draw();
    const beforeSwitch = live.requests.length;
    live.switchAccounts();
    live.requests.at(-1).resolve(response);
    await Promise.resolve();
    assert.equal(live.draw(), undefined);
    assert.equal(live.responseRef.current, undefined);
    assert.equal(live.refresh, undefined);
    assert.equal(live.requests.length, beforeSwitch);
  }
});

test("empty lists, delays and errors are separate states", () => {
  assert.match(page({ materials: selection }), /正在匹配推荐岗位/);
  assert.match(page({ materials: selection, recommendationError: "读取失败" }), /读取失败重新匹配岗位/);
  const html = page({ ...summary, recommendation: { ...response, recommendations: [] } });
  assert.match(html, /当前暂无可推荐的岗位/);
  assert.doesNotMatch(html, /正在匹配推荐岗位|读取失败/);
});

test("a failed same-material refresh suppresses stale list, comparison and evidence until a new result arrives", () => {
  let snapshot = { ...summary, recommendationError: "刷新失败" };
  const failure = page(snapshot);
  assert.match(failure, /刷新失败重新匹配岗位/);
  assert.doesNotMatch(failure, /测试工程师|当前推荐|查看要求|材料引用/);

  const state = [], effects = [];
  let index = 0, retry;
  const component = load("RecommendationResults", {
    react: {
      ...React,
      useState(value) {
        const pos = index++;
        if (!(pos in state)) state[pos] = value;
        return [state[pos], next => { state[pos] = next; }];
      },
      useEffect(cb) { effects.push(cb); },
    },
    "./WorkbenchTabs": { useWorkbenchSummary: () => ({
      summary: snapshot, session, retryRecommendations: () => { snapshot = summary; },
    }) },
    "./AccessGate": { ErrorNotice: props => { retry = props.retry; return props.message; } },
  }, {
    location: { hash: "#recommendation-compare-c" },
    window: { addEventListener() {} },
  }).default;
  function draw() {
    index = 0;
    const html = render(component, { selection });
    for (const cb of effects.splice(0)) cb();
    return html;
  }
  draw();
  const comparison = draw();
  assert.match(comparison, /刷新失败/);
  assert.doesNotMatch(comparison, /同名岗位要求对比|材料引用/);
  retry();
  const pending = draw();
  assert.match(pending, /正在匹配推荐岗位/);
  assert.doesNotMatch(pending, /测试工程师|当前推荐|材料引用/);
  snapshot = { ...summary, recommendation: { ...response } };
  assert.match(draw(), /同名岗位要求对比/);
});

test("comparison uses company columns and keeps both judgments for one skill", () => {
  const html = render(comparison.RecommendationComparison, {
    jobs: [jobs[0], jobs[2]], citations: job => job.jobId,
  });
  assert.match(html, /公司c.*公司b/);
  assert.match(html, /共有技能 1/);
  assert.match(html, /还需说明 1/);
  assert.match(html, /查询c.*统计c.*查询b.*统计b/);
  assert.match(html, /明细未列/);
  assert.doesNotMatch(html, /公司a/);
  assert.match(render(comparison.default, { jobs: [jobs[0], jobs[2]] }), /公司c · 测试工程师.*公司b · 测试工程师/);
  assert.equal(comparison.supportSummary({ ...jobs[0], requirements: [] }), "已核对 2/3 项要求");
});

test("job-level evidence shows skill, fixed path, range and citation identity without guessing a requirement", () => {
  const html = render(quotes.default, { job: jobs[0], materials, returnLabel: "返回岗位对比" });
  assert.match(html, /公司c.*测试工程师/);
  assert.match(html, /尚未关联到具体要求/);
  assert.match(html, /SQL.*src\/query.sql · 第 12–15 行/);
  assert.match(html, /J27-E2/);
  assert.match(html, /本次推荐只返回了部分原文/);
  assert.match(html, /打开原始文件并定位行号/);
  assert.match(html, /返回岗位对比/);
  assert.doesNotMatch(html, /查询c|统计c|材料里有依据|项目里有依据/);
  const stale = render(quotes.default, { job: jobs[0], materials: [] });
  assert.doesNotMatch(stale, /打开原始文件并定位行号|query.sql|select user_id|复制原文/);
  assert.match(stale, /不在本次推荐材料中/);
});

test("the incomplete filter omits unrelated judgments for the same skill across and within jobs", () => {
  const filtered = load("CareerRequirementsComparison", { react: { ...React, useState: () => ["还需说明", () => {}] } });
  const other = { ...jobs[2], requirements: [requirement("SQL", "排除这个判断", "unsupported")] };
  const html = render(filtered.RecommendationComparison, { jobs: [jobs[0], other], citations: () => null });
  assert.match(html, /统计c/);
  assert.match(html, /<span>—<\/span>/);
  assert.doesNotMatch(html, /排除这个判断|暂未自动识别|查询c/);
});

test("comparison restores its opener and the historical requirement deep link remains readable", () => {
  for (const id of ["compare-c", "requirements-b"]) {
    const state = [], refs = [], effects = [], actions = [];
    let s = 0, r = 0;
    const location = { hash: "" };
    const listeners = {};
    const history = {
      state: {},
      pushState(value, _, href) { this.state = value; location.hash = href; },
      replaceState(value, _, href) { this.state = value; location.hash = href; },
      back() { location.hash = ""; listeners.popstate(); },
    };
    const hooks = {
      useState(initial) {
        const i = s++;
        if (!(i in state)) state[i] = initial;
        return [state[i], value => { state[i] = value; }];
      },
      useRef(initial) { return refs[r++] ??= { current: initial }; },
      useMemo(fn) { return fn(); },
      useEffect(effect) { effects.push(effect); },
    };
    const component = load("RecommendationResults", {
      react: hooks, "./WorkbenchTabs": { useWorkbenchSummary: () => ({ summary, session }) },
    }, {
      location, history,
      document: { getElementById: key => ({ focus: options => actions.push(["restore", key, options]) }) },
      window: { addEventListener(name, cb) { listeners[name] = cb; }, scrollY: 174,
        scrollTo: pos => actions.push(["list", pos]) },
    }).RecommendationRows;
    const flatten = node => !node?.props ? [] : [node, ...[node.props.children].flat(Infinity).flatMap(flatten)];
    function draw() {
      s = r = 0;
      const nodes = flatten(component({ result: response, origin: { currentRecommendations: true } }));
      for (const { type, props } of nodes) {
        const heading = type === "h1" ? props.ref : props.heading;
        if (heading) heading.current = { focus: opts => actions.push(["focus", opts]) };
        if (type === "button" && props.ref) props.ref.current = { scrollIntoView: opts => actions.push(["anchor", opts]) };
      }
      for (const effect of effects.splice(0)) effect();
      return nodes;
    }
    if (id === "requirements-b") {
      location.hash = "#recommendation-requirements-b";
      draw();
      const nodes = draw();
      assert.ok(nodes.some(node => node.props.job?.jobId === "b"));
      assert.ok(nodes.some(node => node.props.children === "← 返回推荐岗位"));
      continue;
    }
    draw().find(node => node.props.id === id).props.onClick();
    draw().find(node => node.props.children === "← 返回推荐岗位").props.onClick();
    draw();
    assert.deepEqual(actions, [
      ["focus", { preventScroll: true }], ["anchor", { block: "start" }],
      ["restore", id, { preventScroll: true }], ["list", { top: 174 }],
    ]);
  }
});
