import test from "node:test";
import * as guidance from "../src/lib/applicant-guidance.ts";
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";
import { transform } from "sucrase";
import * as demoPresentation from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");
const root = fileURLToPath(new URL("../", import.meta.url));

function resolveCandidate(basePath) {
  for (const candidate of [basePath, `${basePath}.ts`, `${basePath}.tsx`, `${basePath}.js`, `${basePath}.json`]) {
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return pathToFileURL(candidate).href;
  }
  return null;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      const url = resolveCandidate(path.join(root, "src", specifier.slice(2)));
      if (url) return { url, shortCircuit: true };
    }
    if (specifier.startsWith(".") && context.parentURL?.startsWith("file:")) {
      const url = resolveCandidate(fileURLToPath(new URL(specifier, context.parentURL)));
      if (url) return { url, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (/\.(?:module\.)?css(?:\?.*)?$/.test(url)) {
      return { format: "module", source: "export default {};", shortCircuit: true };
    }
    if (url.endsWith(".ts") || url.endsWith(".tsx")) {
      const { code } = transform(readFileSync(fileURLToPath(url), "utf8"), {
        transforms: ["typescript", "jsx"], jsxRuntime: "automatic", production: true,
      });
      return { format: "module", source: code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const [selection, reportNavigation, workbench, materialUpload, materialPicker, client, matchingFunnel] = await Promise.all([
  import("../src/lib/recommendation-selection.ts"),
  import("../src/lib/report-navigation.ts"),
  import("../src/lib/applicant-workbench.ts"),
  import("../src/lib/material-upload.ts"),
  import("../src/lib/material-picker.ts"),
  import("../src/lib/api/client.ts"),
  import("../src/lib/matching-funnel.ts"),
]);

function LinkMock({ children, ...props }) {
  return React.createElement("a", props, children);
}

const linkModule = { __esModule: true, default: LinkMock };
const styles = new Proxy({}, { get: (_, key) => String(key) });
const stylesModule = { __esModule: true, default: styles };

function ErrorNoticeMock({ message, retry, retryLabel }) {
  return React.createElement("div", { "data-error-notice": message, "data-retry-label": retryLabel, onClick: retry }, message);
}

function loadComponent(relativeFile, mocks) {
  const file = path.join(root, relativeFile);
  const code = transform(readFileSync(file, "utf8"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  const mod = { exports: {} };
  const req = id => {
    if (id in mocks) return mocks[id];
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    throw new Error(`Unmocked import: ${id}`);
  };
  new Function("require", "module", "exports", "window", "document", code)(
    req, mod, mod.exports, mocks.window ?? {location: {hash: ""}}, mocks.document);
  return mod.exports;
}

function walk(tree) {
  if (tree == null || typeof tree === "boolean") return [];
  if (Array.isArray(tree)) return tree.flatMap(walk);
  if (typeof tree !== "object") return [];
  const children = tree.props?.children;
  return [tree, ...(children !== undefined ? walk(children) : [])];
}

function textOf(tree) {
  if (tree == null || typeof tree === "boolean") return "";
  if (typeof tree === "string" || typeof tree === "number") return String(tree);
  if (Array.isArray(tree)) return tree.map(textOf).join("");
  return textOf(tree.props?.children);
}

function childrenArray(element) {
  return React.Children.toArray(element.props.children);
}

test("recommendations page shows compact entry by default, keeps explicit versions and old plan/restore routes, and drops WorkbenchTabs", async () => {
  const pageSource = readFileSync(path.join(root, "src/app/recommendations/page.tsx"), "utf8");
  assert.doesNotMatch(pageSource, /WorkbenchTabs/);
  const entrySource = readFileSync(path.join(root, "src/components/MatchedJobs.tsx"), "utf8");
  assert.doesNotMatch(entrySource, /career-plans|externalAiConsent|createCareerPlan/);

  const discoveryReturnHref = context => `/jobs${context ? `?${context}` : ""}`;
  function CareerRecommendationsMock() { return null; }
  function MatchedJobsMock() { return null; }
  function ProjectExplorationMock() { return null; }
  function AccessGateMock() { return null; }

  const page = loadComponent("src/app/recommendations/page.tsx", {
    "next/link": linkModule,
    "./material-selection.css": {},
    "@/lib/report-navigation": reportNavigation,
    "@/lib/job-discovery": {
      normalizeJobsContext: value => typeof value === "string" ? value : Array.isArray(value) ? value[0] ?? "" : "",
      recommendationDiscoveryReturnHref: discoveryReturnHref,
    },
    "@/components/AccessGate": { __esModule: true, default: AccessGateMock },
    "@/components/CareerRecommendations": { __esModule: true, default: CareerRecommendationsMock },
    "@/components/MatchedJobs": { __esModule: true, default: MatchedJobsMock },
    "@/components/ProjectExploration": { __esModule: true, default: ProjectExplorationMock },
  }).default;

  const renderPage = async searchParams => {
    const result = await page({ searchParams: Promise.resolve(searchParams) });
    assert.equal(result.type, AccessGateMock);
    return childrenArray(result);
  };

  const defaultChildren = await renderPage({});
  assert.ok(!defaultChildren.some(child => child.type === CareerRecommendationsMock));
  const defaultEntry = defaultChildren.find(child => child.type === MatchedJobsMock);
  assert.ok(defaultEntry);
  assert.equal(defaultEntry.props.auto, true);
  assert.equal(defaultEntry.props.explicitSelection, false);
  assert.equal(defaultEntry.props.resume, "");
  assert.deepEqual(defaultEntry.props.projects, []);
  assert.equal(defaultChildren.find(child => child.type === LinkMock).props.href, "/jobs");

  const explicitChildren = await renderPage({ match: "1", resumeVersionId: "rv2", projectVersionId: ["p1", "p2"], from: "workbench" });
  const explicitEntry = explicitChildren.find(child => child.type === MatchedJobsMock);
  assert.ok(explicitEntry);
  assert.equal(explicitEntry.props.auto, true);
  assert.equal(explicitEntry.props.explicitSelection, true);
  assert.equal(explicitEntry.props.resume, "rv2");
  assert.deepEqual(explicitEntry.props.projects, ["p1", "p2"]);
  assert.equal(explicitEntry.props.workbenchOrigin, "workbench");

  const projectOnlyChildren = await renderPage({ match: "1", projectVersionId: "p1" });
  const projectOnlyEntry = projectOnlyChildren.find(child => child.type === MatchedJobsMock);
  assert.ok(projectOnlyEntry);
  assert.equal(projectOnlyEntry.props.explicitSelection, true);
  assert.equal(projectOnlyEntry.props.resume, "");
  assert.deepEqual(projectOnlyEntry.props.projects, ["p1"]);

  for (const incoming of [
    { returnPlan: "saved", from: "workbench", jobsContext: "q=Python", resumeVersionId: "rv2", projectVersionId: "p1" },
    { returnTask: "70000000-0000-4000-9000-000000000123", from: "/applications?view=action#workspace-career-plan", jobsContext: "q=SQL" },
    { plan: "1", resumeVersionId: "rv2", projectVersionId: ["p1"] },
  ]) {
    const children = await renderPage(incoming);
    const career = children.find(child => child.type === CareerRecommendationsMock);
    assert.ok(career, JSON.stringify(incoming));
    assert.ok(!children.some(child => child.type === MatchedJobsMock));
    assert.equal(career.props.initialResumeVersionId, incoming.resumeVersionId ?? "");
    assert.deepEqual(career.props.initialProjectVersionIds, Array.isArray(incoming.projectVersionId) ? incoming.projectVersionId : incoming.projectVersionId ? [incoming.projectVersionId] : []);
    assert.equal(career.props.jobsContext, incoming.jobsContext ?? "");
    assert.equal(career.props.workbenchOrigin, reportNavigation.recommendationWorkbenchOrigin(incoming.from));
    assert.ok(!children.some(child => child.type === LinkMock), "职业规划的唯一返回链接随当前选材更新");
  }

  const exploreChildren = await renderPage({ explore: "projects" });
  assert.ok(exploreChildren.some(child => child.type === ProjectExplorationMock));
  assert.ok(!exploreChildren.some(child => child.type === CareerRecommendationsMock || child.type === MatchedJobsMock));
  assert.equal(exploreChildren.find(child => child.type === LinkMock).props.href, "/recommendations");
});

test("compact material selector lists only ready owned versions and changes one selection at a time", () => {
  const resumeRows = [
    { id: "r1", title: "我的简历", versions: [
      { id: "r1v1", versionNumber: 1, status: "completed", createdAt: "2026-10-01T08:00:00Z" },
      { id: "r1v2", versionNumber: 2, status: "running", createdAt: "2026-10-04T08:00:00Z" },
      { id: "r1v3", versionNumber: 3, status: "completed", createdAt: "2026-10-03T08:00:00Z" },
    ] },
    { id: "archived-resume", title: "归档简历", isArchived: true, versions: [
      { id: "ar1", versionNumber: 1, status: "completed", createdAt: "2026-10-09T08:00:00Z" },
    ] },
  ];
  const projectRows = [
    { id: "p1", name: "项目甲", versions: [
      { id: "p1v1", versionNumber: 1, status: "completed", createdAt: "2026-10-02T08:00:00Z" },
      { id: "p1v2", versionNumber: 2, status: "completed", createdAt: "2026-10-05T08:00:00Z" },
      { id: "p1v3", versionNumber: 3, status: "running", createdAt: "2026-10-08T08:00:00Z" },
      { id: "p1v4", versionNumber: 4, status: "completed", createdAt: "2026-10-06T08:00:00Z" },
    ] },
    { id: "568fe744-0286-4fa1-b7c0-3a6414737b8f", name: "旧样例项目", versions: [
      { id: "old-v1", versionNumber: 1, status: "completed", createdAt: "2026-10-10T08:00:00Z" },
    ] },
  ];
  const selectorModule = loadComponent("src/components/MatchMaterialSelect.tsx", {
    "next/link": linkModule,
    "react/jsx-runtime": jsxRuntime,
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/material-upload": materialUpload,
    "@/lib/material-picker": materialPicker,
  });
  const Select = selectorModule.default;
  const changes = [];
  const props = {
    resumes: resumeRows,
    projects: projectRows,
    resumeVersionId: "r1v3",
    projectVersionIds: ["p1v2", "p1v1"],
    onChange: next => changes.push(next),
  };
  const tree = Select(props);
  const nodes = walk(tree);
  const labels = nodes.filter(node => node.type === "button").map(node => node.props["aria-label"]);
  assert.ok(labels.includes("我的简历 · 已选第 3 版"));
  assert.ok(labels.includes("我的简历 · 选用第 1 版"));
  assert.ok(!labels.includes("我的简历 · 选用第 2 版"));
  assert.ok(!labels.some(label => label.includes("归档简历")));
  assert.ok(labels.includes("取消第 2 版 · 项目甲"));
  assert.ok(labels.includes("取消第 1 版 · 项目甲"));
  assert.ok(labels.includes("选用第 4 版 · 项目甲"));
  assert.ok(!labels.includes("选用第 3 版 · 项目甲"));
  assert.ok(!labels.some(label => label.includes("旧样例项目")));
  nodes.find(node => node.props["aria-label"] === "取消选用简历").props.onClick();
  assert.deepEqual(changes.at(-1), { resumeVersionId: "", projectVersionIds: ["p1v2", "p1v1"] });
  const full = walk(Select({ ...props, projectVersionIds: ["p1v1", "a", "b", "c", "d"] }));
  assert.equal(full.find(node => node.props["aria-label"] === "选用第 4 版 · 项目甲").props.disabled, true);

  const html = renderToStaticMarkup(React.createElement(Select, props));
  assert.match(html, /我的简历 第 3 版/);
  assert.match(html, /2 个项目版本/);
  assert.match(html, /aria-pressed="true"[^>]*><span class="rec-name">我的简历<\/span><span class="rec-version">已选第 3 版</);
  assert.match(html, /选用第 1 版/);
  assert.match(html, /取消第 2 版/);

  const chooseResume = nodes.find(node => node.type === "button" && node.props["aria-label"] === "我的简历 · 选用第 1 版");
  chooseResume.props.onClick();
  assert.deepEqual(changes.at(-1), { resumeVersionId: "r1v1", projectVersionIds: ["p1v2", "p1v1"] });
  const removeProject = nodes.find(node => node.type === "button" && node.props["aria-label"]?.startsWith("取消第 2 版 · 项目甲"));
  removeProject.props.onClick();
  assert.deepEqual(changes.at(-1), { resumeVersionId: "r1v3", projectVersionIds: ["p1v1"] });
  const addProject = nodes.find(node => node.type === "button" && node.props["aria-label"]?.startsWith("选用第 4 版 · 项目甲"));
  assert.ok(addProject);
  addProject.props.onClick();
  assert.deepEqual(changes.at(-1), { resumeVersionId: "r1v3", projectVersionIds: ["p1v2", "p1v1", "p1v4"] });
  const removeOther = nodes.find(node => node.type === "button" && node.props["aria-label"]?.startsWith("取消第 1 版 · 项目甲"));
  removeOther.props.onClick();
  assert.deepEqual(changes.at(-1), { resumeVersionId: "r1v3", projectVersionIds: ["p1v2"] });
});

test("shared matched list keeps first-only primary action, truthful reason, corrected gaps, and context links", () => {
  const components = loadComponent("src/components/MatchedJobs.tsx", {
    "@/lib/applicant-guidance": guidance,
    react: React,
    "react/jsx-runtime": jsxRuntime,
    "next/link": linkModule,
    "@/lib/use-open-jobs": { useOpenJobs: rows => ({rows}) },
    "@/lib/api/client": { __esModule: true, api: {}, request: async () => ({}), errorMessage: client.errorMessage },
    "@/lib/api/domain": { __esModule: true },
    "@/lib/applicant-workbench": workbench,
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/recommendation-selection": selection,
    "@/lib/report-navigation": reportNavigation,
    "@/lib/matching-funnel": matchingFunnel,
    "./AccessGate": { ErrorNotice: ErrorNoticeMock },
    "./MatchMaterialSelect": { __esModule: true, default: function MatchMaterialSelectMock() { return null; } },
    "./MatchedJobs.module.css": stylesModule,
  });
  const { MatchedJobs, displayGap } = components;
  const job = (overrides = {}) => ({
    jobId: "j1", jobTitle: "后端实习生", companyName: "甲公司", category: "backend", city: "杭州", employmentType: "internship",
    priority: "high", assessedCount: 4, requirementCount: 6, supportedCount: 2, partialCount: 1, claimedCount: 1,
    matchedSkills: ["Python", "SQL"], gaps: ["成果展示：当前仅见简历声明，缺少可定位项目证据"], requirements: [], evidence: [],
    ...overrides,
  });
  const result = {
    summary: "按当前材料排序，不代表录用概率。",
    primaryDirection: "backend",
    materials: [
      { kind: "resume", id: "resume-1", title: "求职简历", versionNumber: 2, contentHash: "h1" },
      { kind: "project", id: "proj-1", title: "项目甲", versionNumber: 1, contentHash: "h2" },
    ],
    skippedProjectCount: 0,
    recommendations: [
      job(),
      job({ jobId: "j2", jobTitle: "数据实习生", companyName: "乙公司", supportedCount: 1, matchedSkills: ["Go"], gaps: ["接口设计。：当前仅见简历声明，缺少可定位项目证据"] }),
      job({ jobId: "j3", jobTitle: "测试实习生", companyName: "丙公司", supportedCount: 0, matchedSkills: [], gaps: ["沟通协作"] }),
    ],
  };
  const html = renderToStaticMarkup(React.createElement(MatchedJobs, { result, workbenchOrigin: "", jobsContext: "q=Python" }));
  const actionLabels = Array.from(html.matchAll(/<a\b[^>]*aria-label="([^"]+)"/g), match => match[1]);
  assert.equal(actionLabels[0], "查看岗位要求 · 后端实习生");
  assert.deepEqual(actionLabels.slice(1), ["查看岗位 · 数据实习生", "查看岗位 · 测试实习生"]);
  assert.equal((html.match(/aria-label="查看岗位要求/g) ?? []).length, 1);
  assert.ok(html.includes("推荐理由　Python、SQL"));
  assert.ok(html.includes("2/6 项要求在作品里有依据"));
  assert.ok(html.includes("1 项还需补充"));
  assert.ok(html.includes("1 项只在简历里提到"));
  assert.doesNotMatch(html, /最匹配|最佳|最适合|最优/);
  assert.ok(html.includes("成果展示（简历中提到，可补充相关经历）"));
  assert.ok(html.includes("接口设计（简历中提到，可补充相关经历）"));
  assert.ok(html.includes("还需说明　沟通协作"));
  assert.doesNotMatch(html, /当前仅见简历声明/);
  assert.equal(displayGap("岗位要求 5：当前仅见简历声明，缺少可定位项目证据"), "岗位要求 5（简历中提到，可补充相关经历）");
  assert.equal(displayGap("岗位要求 5。：当前仅见简历声明，缺少可定位项目证据。"), "岗位要求 5（简历中提到，可补充相关经历）");
  assert.ok(html.includes('id="recommendation-job-j1"'));
  const links = Array.from(html.matchAll(/href="([^"]+)"/g), match => new URL(match[1].replaceAll("&amp;", "&"), "http://localhost"));
  const jobLinks = links.filter(url => url.pathname.startsWith("/jobs/"));
  assert.equal(jobLinks.length, 3);
  assert.equal(jobLinks[0].pathname, "/jobs/j1");
  assert.equal(jobLinks[0].searchParams.get("resumeVersionId"), "resume-1");
  assert.deepEqual(jobLinks[0].searchParams.getAll("projectVersionId"), ["proj-1"]);
  assert.equal(jobLinks[0].searchParams.get("returnRecommendations"), "1");
  assert.equal(jobLinks[0].searchParams.get("jobsContext"), "q=Python");
  assert.equal(jobLinks[0].searchParams.get("from"), null);

  const workbenchHtml = renderToStaticMarkup(React.createElement(MatchedJobs, {
    result, workbenchOrigin: "/applications#workbench-recommendations",
  }));
  const workbenchLink = new URL(workbenchHtml.match(/href="([^"]+)"/)[1].replaceAll("&amp;", "&"), "http://localhost");
  assert.equal(workbenchLink.searchParams.get("from"), "/applications#workbench-recommendations");
  assert.equal(workbenchLink.searchParams.get("returnRecommendations"), null);

  const projectOnly = { ...result, materials: result.materials.filter(item => item.kind === "project") };
  const projectHtml = renderToStaticMarkup(React.createElement(MatchedJobs, { result: projectOnly, workbenchOrigin: "" }));
  const projectLabels = Array.from(projectHtml.matchAll(/<a\b[^>]*aria-label="([^"]+)"/g), match => match[1]);
  assert.equal(projectLabels[0], "查看岗位，选择简历 · 后端实习生");
  assert.deepEqual(projectLabels.slice(1), ["查看岗位 · 数据实习生", "查看岗位 · 测试实习生"]);
  assert.doesNotMatch(projectHtml, /查看岗位要求/);

  const compactList = (overrides = {}) => renderToStaticMarkup(React.createElement(MatchedJobs, {
    result: { ...result, recommendations: [
      job({ priority: "medium", requirementCount: 5, assessedCount: 2, supportedCount: 1,
        claimedCount: 0, gaps: ["测试无检索结果、模型超时和无效引用"], ...overrides }),
      job({ jobId: "j2", jobTitle: "数据实习生", priority: "explore" }),
      job({ jobId: "j3", jobTitle: "测试实习生", priority: "explore" }),
    ] }, compact: true,
  }));
  const compact = compactList();
  assert.deepEqual([...compact.matchAll(/aria-label="(查看岗位[^"]+)"/g)].map(m => m[1]),
    ["查看岗位 · 后端实习生", "查看岗位 · 数据实习生", "查看岗位 · 测试实习生"]);
  assert.doesNotMatch(compact, /data-primary|优先推荐|查看岗位要求|推荐理由/);
  assert.match(compact, /共 5 项要求，已核对 2 项，1 项有作品依据/);
  assert.match(compact, /<details[^>]*><summary[^>]*>.*?详情.*?<\/summary>.*?1 项还需补充.*?测试无检索结果.*?<\/details>/s);
  assert.doesNotMatch(compact.replace(/<details[^>]*>.*?<\/details>/gs, ""), /还需补充|模型超时/);
  assert.doesNotMatch(compact, /<details[^>]*open=/);
  assert.match(compact, /resumeVersionId=resume-1/);
  assert.match(compact, /projectVersionId=proj-1/);
  assert.match(compactList({ priority: "high", supportedCount: 2, partialCount: 0 }), /优先推荐/);
  const notChecked = compactList({ assessedCount: 0, supportedCount: 0, partialCount: 0, matchedSkills: [], gaps: [] });
  assert.match(notChecked, /暂未核对/);
  assert.doesNotMatch(notChecked, /0 项有作品依据|<details/);
  const old = compactList({ partialCount: null, supportedCount: 1, claimedCount: 1 });
  assert.match(old, /完整或部分依据/);
  assert.match(old, /1 项只在简历里提到/);

  const emptyHtml = renderToStaticMarkup(React.createElement(MatchedJobs, { result: { ...result, recommendations: [] }, workbenchOrigin: "" }));
  assert.ok(emptyHtml.includes("暂时没找到合适的岗位"));
  assert.ok(emptyHtml.includes("按当前材料排序，不代表录用概率。"));
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function createEntryHarness(ReactHooks, Component, props) {
  const states = [];
  const effectDeps = [];
  const cleanups = [];
  let stateIndex = 0;
  let effectIndex = 0;
  let pending = [];
  const hooks = {
    useState(initial) {
      const index = stateIndex++;
      if (!(index in states)) states[index] = typeof initial === "function" ? initial() : initial;
      return [states[index], value => {
        states[index] = typeof value === "function" ? value(states[index]) : value;
      }];
    },
    useEffect(fn, deps) {
      const index = effectIndex++;
      const previous = effectDeps[index];
      const changed = !previous || !deps || deps.length !== previous.length || deps.some((dep, i) => !Object.is(dep, previous[i]));
      if (changed) {
        effectDeps[index] = deps ? [...deps] : undefined;
        pending.push({ index, fn });
      }
    },
  };
  ReactHooks.useState = hooks.useState;
  ReactHooks.useRef = initial => hooks.useState({current: initial})[0];
  ReactHooks.useEffect = hooks.useEffect;
  function draw() {
    stateIndex = 0;
    effectIndex = 0;
    pending = [];
    const tree = Component(props);
    flush();
    return tree;
  }
  function flush() {
    const runs = pending;
    pending = [];
    for (const { index, fn } of runs) {
      if (cleanups[index]) {
        cleanups[index]();
        cleanups[index] = undefined;
      }
      const cleanup = fn();
      cleanups[index] = typeof cleanup === "function" ? cleanup : undefined;
    }
  }
  async function settle(rounds = 5) {
    for (let i = 0; i < rounds; i++) {
      await Promise.resolve();
      stateIndex = 0;
      effectIndex = 0;
      pending = [];
      Component(props);
      flush();
    }
    stateIndex = 0;
    effectIndex = 0;
    pending = [];
    const tree = Component(props);
    flush();
    return tree;
  }
  function cleanup() {
    for (const cleanupFn of cleanups) cleanupFn?.();
  }
  return { draw, settle, cleanup };
}

test("返回时仅复查在招 ID，停招岗位离开原结果，恢复后沿用原排序，不重发材料", async () => {
  const hooks = {useMemo: fn => fn()};
  const jobs = [{jobId: "a"}, {jobId: "b"}];
  let ids = ["b","a"], onReturn, refresh, closed = false;
  const {useOpenJobs} = loadComponent("src/lib/use-open-jobs.ts", {
    react: hooks,
    window: {setInterval: fn => {refresh = fn; return 1;}, clearInterval: () => {}},
    document: {hidden: false},
    "./api/client": {api: {openJobIds: async keys => {
      assert.deepEqual(keys, ["a","b"]);
      return ids;
    }}},
    "./job-visible-refresh": {watchJobReturns: fn => {onReturn = fn; return () => {closed = true;};}},
  });
  const app = createEntryHarness(hooks, () => useOpenJobs(jobs), {});
  app.draw();
  await onReturn();
  assert.deepEqual(app.draw().rows, jobs);
  ids = ["b"];
  await onReturn();
  assert.deepEqual(app.draw().rows, [jobs[1]]);
  ids = ["a","b"];
  await refresh();
  assert.deepEqual(app.draw().rows, jobs);
  app.cleanup();
  assert.ok(closed);
});

function loadEntryModule() {
  const ReactHooks = { __esModule: true };
  const MaterialSelectMock = function MatchMaterialSelectMock() { return null; };
  const fake = { requests: [], api: {} };
  const components = loadComponent("src/components/MatchedJobs.tsx", {
    "@/lib/applicant-guidance": guidance,
    react: ReactHooks,
    "react/jsx-runtime": jsxRuntime,
    "next/link": linkModule,
    "@/lib/use-open-jobs": { useOpenJobs: rows => ({rows}) },
    "@/lib/api/client": {
      __esModule: true,
      currentSessionSignal: () => fake.session ??= new AbortController().signal,
      api: fake.api,
      request: (endpoint, options) => {
        const requestDeferred = deferred();
        fake.requests.push({ endpoint, options, body: JSON.parse(options.body), deferred: requestDeferred });
        return requestDeferred.promise;
      },
      errorMessage: client.errorMessage,
    },
    "@/lib/api/domain": { __esModule: true },
    "@/lib/applicant-workbench": workbench,
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/recommendation-selection": selection,
    "@/lib/report-navigation": reportNavigation,
    "@/lib/matching-funnel": matchingFunnel,
    "./AccessGate": { ErrorNotice: ErrorNoticeMock },
    "./MatchMaterialSelect": { __esModule: true, default: MaterialSelectMock },
    "./MatchedJobs.module.css": stylesModule,
  });
  return { module: components, fake, ReactHooks, MaterialSelectMock };
}

test("default recommendations entry selects the latest ready owned versions by date and fetches once", async () => {
  const { module, fake, ReactHooks, MaterialSelectMock } = loadEntryModule();
  const resumes = [
    { id: "rA", title: "简历A", versions: [{ id: "rAv1", versionNumber: 1, status: "completed", createdAt: "2026-10-01T08:00:00Z" }] },
    { id: "rB", title: "简历B", versions: [
      { id: "rBv1", versionNumber: 1, status: "completed", createdAt: "2026-10-05T08:00:00Z" },
      { id: "rBv2", versionNumber: 2, status: "running", createdAt: "2026-10-12T08:00:00Z" },
    ] },
  ];
  const projects = [
    { id: "p1", name: "项目一", versions: [
      { id: "p1v1", versionNumber: 1, status: "completed", createdAt: "2026-10-02T08:00:00Z" },
      { id: "p1v2", versionNumber: 2, status: "running", createdAt: "2026-10-09T08:00:00Z" },
    ] },
    { id: "p2", name: "项目二", versions: [{ id: "p2v1", versionNumber: 1, status: "completed", createdAt: "2026-10-07T08:00:00Z" }] },
  ];
  const resumeRead = deferred();
  const projectRead = deferred();
  const calls = { resumes: 0, projects: 0 };
  Object.assign(fake.api, {
    listResumes() { calls.resumes++; return resumeRead.promise; },
    listProjects() { calls.projects++; return projectRead.promise; },
  });
  const props = { explicitSelection: false, initialResumeVersionId: "", initialProjectVersionIds: [], jobsContext: "q=Python", workbenchOrigin: "" };
  const harness = createEntryHarness(ReactHooks, module.RecommendationsEntry, props);
  let tree = harness.draw();
  assert.equal(calls.resumes, 1);
  assert.equal(calls.projects, 1);
  assert.ok(textOf(tree).includes("正在读取你的材料…"));
  resumeRead.resolve(resumes);
  projectRead.resolve(projects);
  tree = await harness.settle();
  assert.equal(calls.resumes, 1);
  assert.equal(calls.projects, 1);
  const selector = walk(tree).find(node => node.type === MaterialSelectMock);
  assert.ok(selector);
  assert.equal(selector.props.resumeVersionId, "rBv1");
  assert.deepEqual(selector.props.projectVersionIds, ["p2v1", "p1v1"]);
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0].endpoint, "/job-recommendations");
  assert.deepEqual(fake.requests[0].body, { resumeVersionId: "rBv1", projectVersionIds: ["p2v1", "p1v1"] });
  assert.equal(Object.hasOwn(fake.requests[0].body, "externalAiConsent"), false);
  assert.ok(textOf(tree).includes("正在对照已发布的岗位…"));
  assert.ok(!walk(tree).some(node => node.type === module.MatchedJobs));

  const apiResult = { summary: "排序说明", primaryDirection: "backend", materials: [{ kind: "resume", id: "rBv1", title: "简历B", versionNumber: 1, contentHash: "h" }], recommendations: [] };
  fake.requests[0].deferred.resolve(apiResult);
  tree = await harness.settle();
  assert.equal(fake.requests.length, 1);
  assert.equal(calls.resumes, 1);
  const matched = walk(tree).find(node => node.type === module.MatchedJobs);
  assert.ok(matched);
  assert.equal(matched.props.result, apiResult);
  assert.equal(matched.props.jobsContext, "q=Python");
  const rendered = walk(tree);
  const plan = rendered.find(node => node.props.children === "查看职业规划");
  assert.ok(rendered.indexOf(plan) > rendered.indexOf(matched));
  const planUrl = new URL(plan.props.href, "https://test.invalid");
  assert.equal(planUrl.pathname, "/recommendations");
  assert.equal(planUrl.searchParams.get("plan"), "1");
  assert.equal(planUrl.searchParams.get("resumeVersionId"), "rBv1");
  assert.deepEqual(planUrl.searchParams.getAll("projectVersionId"), ["p2v1", "p1v1"]);
  assert.equal(planUrl.searchParams.get("jobsContext"), "q=Python");
  assert.equal(planUrl.searchParams.has("externalAiConsent"), false);

  const changeSelector = walk(tree).find(node => node.type === MaterialSelectMock);
  changeSelector.props.onChange({ resumeVersionId: "rAv1", projectVersionIds: ["p1v1"] });
  tree = await harness.settle();
  assert.equal(fake.requests.length, 2);
  assert.equal(fake.requests[0].options.signal.aborted, true);
  assert.equal(fake.requests[1].endpoint, "/job-recommendations");
  assert.deepEqual(fake.requests[1].body, { resumeVersionId: "rAv1", projectVersionIds: ["p1v1"] });
  assert.ok(textOf(tree).includes("正在对照已发布的岗位…"));
  assert.ok(!walk(tree).some(node => node.type === module.MatchedJobs));
  fake.requests[1].deferred.resolve({ ...apiResult, materials: [{ kind: "resume", id: "rAv1", title: "简历A", versionNumber: 1, contentHash: "h2" }] });
  tree = await harness.settle();
  assert.ok(walk(tree).some(node => node.type === module.MatchedJobs && node.props.result.materials[0].id === "rAv1"));

  walk(tree).find(node => node.type === MaterialSelectMock).props.onChange({ resumeVersionId: "", projectVersionIds: ["p1v1"] });
  tree = await harness.settle();
  assert.equal(fake.requests.length, 3);
  assert.equal(fake.requests[1].options.signal.aborted, true);
  assert.equal(fake.requests[2].endpoint, "/project-job-previews");
  assert.deepEqual(fake.requests[2].body, { projectVersionIds: ["p1v1"] });
  fake.requests[2].deferred.resolve({ summary: "", primaryDirection: null, materials: [{ kind: "project", id: "p1v1", title: "项目一", versionNumber: 1, contentHash: "h3" }], recommendations: [] });
  tree = await harness.settle();
  assert.ok(textOf(tree).includes("先用项目看看方向"));
  assert.ok(!textOf(tree).includes("最多推荐 5 个"));
  assert.ok(walk(tree).some(node => node.type === module.MatchedJobs));
  harness.cleanup();
  assert.equal(fake.requests[2].options.signal.aborted, true);
});

test("project preview shows the scope at the search or result cap, without claiming a global ranking", async () => {
  for (const [scannedCount, listed, expected] of [[100, 1, true], [20, 5, true], [20, 2, false]]) {
    const { module, fake, ReactHooks } = loadEntryModule();
    Object.assign(fake.api, {
      listResumes: async () => [],
      listProjects: async () => [
        { id: "p", name: "订单", versions: [{ id: "pv", versionNumber: 1, status: "completed", createdAt: "2026-10-01T08:00:00Z" }] },
      ],
    });
    const harness = createEntryHarness(ReactHooks, module.RecommendationsEntry, {
      explicitSelection: true, initialProjectVersionIds: ["pv"],
    });
    harness.draw();
    await harness.settle();
    assert.equal(fake.requests[0].endpoint, "/project-job-previews");
    fake.requests[0].deferred.resolve({
      materials: [{ kind: "project", id: "pv", title: "订单" }], scannedCount,
      recommendations: Array.from({ length: listed }, (_, index) => ({ jobId: String(index) })),
    });
    const text = textOf(await harness.settle());
    assert.equal(text.includes(`已核对 ${scannedCount} 个在招岗位，最多推荐 5 个`), expected);
    harness.cleanup();
  }
});

test("explicit selections stay exact, missing versions are reported without fallback, and errors/empty are handled", async () => {
  const { module, fake, ReactHooks, MaterialSelectMock } = loadEntryModule();
  const resumes = [
    { id: "rA", title: "简历A", versions: [{ id: "rAv1", versionNumber: 1, status: "completed", createdAt: "2026-10-01T08:00:00Z" }] },
    { id: "rB", title: "简历B", versions: [{ id: "rBv1", versionNumber: 1, status: "completed", createdAt: "2026-10-09T08:00:00Z" }] },
  ];
  const projects = [
    { id: "p1", name: "项目一", versions: [{ id: "p1v1", versionNumber: 1, status: "completed", createdAt: "2026-10-02T08:00:00Z" }] },
  ];
  const resumeRead = deferred();
  const projectRead = deferred();
  Object.assign(fake.api, {
    listResumes: () => resumeRead.promise,
    listProjects: () => projectRead.promise,
  });
  const harness = createEntryHarness(ReactHooks, module.RecommendationsEntry, {
    explicitSelection: true, initialResumeVersionId: "missing-resume", initialProjectVersionIds: ["p1v1", "missing-project"],
  });
  let tree = harness.draw();
  resumeRead.resolve(resumes);
  projectRead.resolve(projects);
  tree = await harness.settle();
  const selector = walk(tree).find(node => node.type === MaterialSelectMock);
  assert.ok(selector);
  assert.equal(selector.props.resumeVersionId, "");
  assert.deepEqual(selector.props.projectVersionIds, ["p1v1"]);
  assert.ok(textOf(tree).includes("链接中的部分材料版本不可用"));
  assert.equal(fake.requests.length, 1);
  assert.equal(fake.requests[0].endpoint, "/project-job-previews");
  assert.deepEqual(fake.requests[0].body, { projectVersionIds: ["p1v1"] });
  selector.props.onChange({ resumeVersionId: "", projectVersionIds: [] });
  tree = await harness.settle();
  const plan = walk(tree).find(node => node.props.children === "查看职业规划");
  assert.equal(new URL(plan.props.href, "https://test.invalid").searchParams.get("resumeVersionId"), "");
  assert.equal(fake.requests.length, 1);
  harness.cleanup();

  const projectOnlyResume = deferred();
  const projectOnlyProjects = deferred();
  const secondFake = loadEntryModule();
  Object.assign(secondFake.fake.api, {
    listResumes: () => projectOnlyResume.promise,
    listProjects: () => projectOnlyProjects.promise,
  });
  const secondHarness = createEntryHarness(secondFake.ReactHooks, secondFake.module.RecommendationsEntry, {
    explicitSelection: true, initialResumeVersionId: "", initialProjectVersionIds: ["p1v1"],
  });
  secondHarness.draw();
  projectOnlyResume.resolve(resumes);
  projectOnlyProjects.resolve(projects);
  tree = await secondHarness.settle();
  const secondSelector = walk(tree).find(node => node.type === secondFake.MaterialSelectMock);
  assert.equal(secondSelector.props.resumeVersionId, "");
  assert.deepEqual(secondSelector.props.projectVersionIds, ["p1v1"]);
  assert.equal(secondFake.fake.requests.length, 1);
  assert.equal(secondFake.fake.requests[0].endpoint, "/project-job-previews");
  assert.deepEqual(secondFake.fake.requests[0].body, { projectVersionIds: ["p1v1"] });
  secondHarness.cleanup();

  const listError = loadEntryModule();
  Object.assign(listError.fake.api, {
    listResumes: () => Promise.resolve(resumes),
    listProjects: () => Promise.reject(new Error("材料读取失败")),
  });
  const errorHarness = createEntryHarness(listError.ReactHooks, listError.module.RecommendationsEntry, {});
  errorHarness.draw();
  tree = await errorHarness.settle();
  const notice = walk(tree).find(node => node.type === ErrorNoticeMock);
  assert.ok(notice);
  assert.match(notice.props.message, /材料读取失败/);
  assert.equal(listError.fake.requests.length, 0);
  assert.ok(!walk(tree).some(node => node.type === listError.MaterialSelectMock));
  errorHarness.cleanup();

  const empty = loadEntryModule();
  Object.assign(empty.fake.api, {
    listResumes: () => Promise.resolve([]),
    listProjects: () => Promise.resolve([]),
  });
  const emptyHarness = createEntryHarness(empty.ReactHooks, empty.module.RecommendationsEntry, {});
  emptyHarness.draw();
  tree = await emptyHarness.settle();
  assert.equal(empty.fake.requests.length, 0);
  const emptySelector = walk(tree).find(node => node.type === empty.MaterialSelectMock);
  assert.ok(emptySelector);
  assert.equal(emptySelector.props.resumeVersionId, "");
  assert.deepEqual(emptySelector.props.projectVersionIds, []);
  emptyHarness.cleanup();

  const retry = loadEntryModule();
  const retryResumes = deferred();
  const retryProjects = deferred();
  Object.assign(retry.fake.api, {
    listResumes: () => retryResumes.promise,
    listProjects: () => retryProjects.promise,
  });
  const retryHarness = createEntryHarness(retry.ReactHooks, retry.module.RecommendationsEntry, {});
  retryHarness.draw();
  retryResumes.resolve(resumes);
  retryProjects.resolve(projects);
  tree = await retryHarness.settle();
  assert.equal(retry.fake.requests.length, 1);
  retry.fake.requests[0].deferred.reject(new Error("匹配暂时不可用"));
  tree = await retryHarness.settle();
  const retryNotice = walk(tree).find(node => node.type === ErrorNoticeMock);
  assert.ok(retryNotice);
  assert.match(retryNotice.props.message, /匹配暂时不可用/);
  retryNotice.props.retry();
  tree = await retryHarness.settle();
  assert.equal(retry.fake.requests.length, 2);
  assert.deepEqual(retry.fake.requests[1].body, retry.fake.requests[0].body);
  retry.fake.requests[1].deferred.resolve({ summary: "", primaryDirection: null, materials: [], recommendations: [] });
  tree = await retryHarness.settle();
  assert.ok(walk(tree).some(node => node.type === retry.module.MatchedJobs));
  retryHarness.cleanup();
});
