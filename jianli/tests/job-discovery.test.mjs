import * as demoPresentation from "../src/lib/demo-display-identity.js";
import { watchJobReturns } from "../src/lib/job-visible-refresh.ts";
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const root = fileURLToPath(new URL("../", import.meta.url));
const modules = new Map();
function ts(file) {
  if (modules.has(file)) return modules.get(file);
  if (file.endsWith(".json")) return JSON.parse(readFileSync(file, "utf8"));
  const mod = { exports: {} };
  const code = transform(readFileSync(file, "utf8"), { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  new Function("require", "module", "exports", code)(id => {
    if (!id.startsWith(".")) return require(id);
    const target = path.resolve(path.dirname(file), id);
    return /\.(js|json)$/.test(target) ? require(target) : ts(target.endsWith(".ts") ? target : target + ".ts");
  }, mod, mod.exports);
  modules.set(file, mod.exports); return mod.exports;
}
const helpers = ts(path.join(root, "src/lib/job-discovery.ts"));
const parse = value => helpers.readDiscoveryQuery(new URLSearchParams(value));

test("seven direction groups retain meaningful children without inventing published jobs", () => {
  assert.equal(helpers.CAREER_DIRECTIONS.length, 7);
  assert.equal(new Set(helpers.CAREER_DIRECTIONS.map(x => x.id)).size, 7);
  for (const group of helpers.CAREER_DIRECTIONS) assert.ok(group.specialties.length >= 4);
  assert.deepEqual(parse("direction=backend&specialty=python&city=深圳&employmentType=internship&language=python&q=API&page=2"), {
    direction: "backend", specialty: "python", city: "深圳", employmentType: "internship", language: "python", q: "API", category: "", page: 2,
  });
});
test("invalid direction/child/language/page are normalized; old q/category still work", () => {
  const invalid = parse("direction=javascript:alert(1)&specialty=python&language=unknown&employmentType=social&page=-4&q=旧岗位&category=software");
  assert.equal(invalid.direction, ""); assert.equal(invalid.specialty, ""); assert.equal(invalid.language, ""); assert.equal(invalid.employmentType, ""); assert.equal(invalid.page, 1);
  assert.equal(invalid.q, "旧岗位"); assert.equal(invalid.category, "software");
  assert.equal(parse("direction=frontend&specialty=python").specialty, "");
  assert.equal(parse("q=" + "a".repeat(300)).q.length, 200);
});
test("URLs roundtrip every independent filter and preserve legacy keyword links", () => {
  const query = parse("direction=testing&specialty=automation&language=python&city=广州&employmentType=full_time&q=a%26b&page=3");
  const url = helpers.discoveryHref(query);
  assert.deepEqual(parse(url.split("?")[1]), query);
  assert.equal(helpers.discoveryHref(helpers.EMPTY_DISCOVERY), "/jobs");
  assert.equal(parse("q=Python").q, "Python");
});

test("recommendation return retains applied filters and position and rejects outside destinations", () => {
  const query = parse("direction=testing&specialty=automation&language=python&city=广州&employmentType=full_time&q=a%26b&page=3");
  const recommendation = new URL(helpers.discoveryRecommendationHref(query, 130.4), "http://localhost");
  assert.equal(recommendation.pathname, "/recommendations");
  const context = helpers.normalizeJobsContext(recommendation.searchParams.get("jobsContext"));
  assert.equal(helpers.recommendationDiscoveryReturnHref(context), helpers.discoveryHref(query) + "#discovery-scroll-130");
  assert.equal(helpers.discoveryReturnScroll("#discovery-scroll-130"), 130);
  assert.equal(helpers.discoveryReturnScroll("#discovery-scroll-1.5"), null);
  assert.equal(helpers.recommendationDiscoveryReturnHref(helpers.normalizeJobsContext("next=https://external.invalid&y=-1")), "/jobs");
  assert.equal(helpers.recommendationDiscoveryReturnHref(helpers.normalizeJobsContext(undefined)), "/jobs");
});

test("job detail carries the bounded discovery context independently of material selection", async () => {
  const contextQuery = parse("direction=backend&specialty=python&city=杭州&employmentType=internship&language=python&q=flask&page=2");
  const jobUrl = new URL(helpers.discoveryDetailHref("job-1", contextQuery, 220.4), "http://localhost");
  assert.equal(jobUrl.pathname, "/jobs/job-1");
  const View = () => null;
  const { default: page } = component("src/app/jobs/[id]/page.tsx", {
    "../../recommendations/material-selection.css": {}, "../../styles/job-match.css": {},
    "react/jsx-runtime": require("react/jsx-runtime"), "@/lib/job-discovery": helpers,
    "@/components/JobDetailView": { __esModule: true, default: View },
    "@/lib/recommendation-selection": ts(path.join(root, "src/lib/recommendation-selection.ts")),
    "@/lib/managed-job-navigation": { managedJobListHref: () => "/jobs/mine" },
    "@/lib/report-navigation": ts(path.join(root, "src/lib/report-navigation.ts")),
  });
  const props = await page({ params: Promise.resolve({ id:"job-1" }), searchParams: Promise.resolve({
    jobsContext: jobUrl.searchParams.get("jobsContext") + "&next=https://external.invalid",
    resumeVersionId: "resume-1", projectVersionId: ["project-1", "project-2"], compareTo:"base", sourceRequirement:"r1",
  }) });
  assert.equal(props.type, View);
  const { id, initialResumeVersionId, initialProjectVersionIds, compareTo, sourceRequirement, discoveryBackHref } = props.props;
  assert.deepEqual({ id, initialResumeVersionId, initialProjectVersionIds, compareTo, sourceRequirement, discoveryBackHref }, {
    id:"job-1", initialResumeVersionId:"resume-1", initialProjectVersionIds:["project-1","project-2"], compareTo:"base", sourceRequirement:"r1",
    discoveryBackHref:helpers.discoveryHref(contextQuery) + "#discovery-scroll-220" });
  const direct = await page({ params: Promise.resolve({ id:"job-1" }), searchParams: Promise.resolve({ jobsContext:["q=one","q=two"] }) });
  assert.equal(direct.props.discoveryBackHref, "/jobs");
  assert.equal(direct.props.applicationBackHref, undefined);
  const fromApplication = from => page({ params: Promise.resolve({ id: "job-1" }), searchParams: Promise.resolve({ from }) });
  const savedOrigin = "/applications?q=Python&view=action&page=2#application-a";
  assert.equal((await fromApplication(savedOrigin)).props.applicationBackHref, savedOrigin);
  assert.equal((await fromApplication("https://external.invalid/applications#application-a")).props.applicationBackHref, undefined);
  const workbench = "/applications?q=SQL&view=action&page=2#workspace-career-plan";
  const fromPlan = await page({ params: Promise.resolve({ id: "job-1" }), searchParams: Promise.resolve({ returnPlan: "saved", from: workbench }) });
  assert.equal(fromPlan.props.applicationBackHref, undefined);
  const planReturn = new URL(fromPlan.props.recommendationBackHref, "http://localhost");
  assert.equal(planReturn.searchParams.get("from"), workbench);
  assert.equal(planReturn.hash, "#plan-job-job-1");
  const selection = ts(path.join(root, "src/lib/recommendation-selection.ts"));
  const current = new URL(selection.jobAnalysisHref("job-2", "resume-v2", ["p2", "p3"], {
    workbenchOrigin: workbench, currentRecommendations: true,
  }), "http://localhost");
  assert.equal(current.searchParams.get("returnRecommendations"), "1");
  const openJob = extra => page({ params: Promise.resolve({ id: "job-2" }), searchParams: Promise.resolve({
    ...Object.fromEntries(current.searchParams), projectVersionId: current.searchParams.getAll("projectVersionId"), ...extra,
  }) });
  const returned = (await openJob({})).props;
  assert.equal(returned.applicationBackHref, undefined);
  const target = new URL(returned.recommendationBackHref, "http://localhost");
  assert.equal(target.pathname, "/recommendations");
  assert.equal(target.hash, "#recommendation-job-job-2");
  assert.equal(target.searchParams.get("from"), workbench);
  assert.deepEqual(target.searchParams.getAll("projectVersionId"), ["p2", "p3"]);
  assert.equal(target.searchParams.get("resumeVersionId"), "resume-v2");
  assert.equal(target.searchParams.has("returnRecommendations"), false);
  assert.equal((await openJob({returnRecommendations:["1","1"]})).props.recommendationBackHref, undefined);
  assert.equal((await openJob({returnTask:"invalid"})).props.recommendationBackHref, undefined);
  assert.match((await openJob({returnPlan:"older"})).props.recommendationBackHref, /#plan-job-job-2$/);
  const task = "70000000-0000-4000-9000-000000000123";
  const viaTask = query => page({ params: Promise.resolve({id:"job-1"}), searchParams: Promise.resolve({
    returnTask:task, from:workbench, resumeVersionId:"resume-v2", projectVersionId:["p2","p3"],
    jobsContext:"q=Python&next=https://external.invalid", ...query,
  }) });
  const temporary = (await viaTask({})).props;
  assert.equal(temporary.applicationBackHref, undefined);
  const back = new URL(temporary.recommendationBackHref, "http://localhost");
  assert.equal(back.pathname, "/recommendations");
  assert.equal(back.hash, "#plan-job-job-1");
  assert.equal(back.searchParams.get("returnTask"), task);
  assert.equal(back.searchParams.get("returnPlan"), null);
  assert.equal(back.searchParams.get("from"), workbench);
  assert.equal(back.searchParams.get("jobsContext"), "q=Python");
  assert.equal(back.searchParams.get("resumeVersionId"), "resume-v2");
  assert.deepEqual(back.searchParams.getAll("projectVersionId"), ["p2","p3"]);
  for (const bad of [{returnPlan:"saved"}, {returnTask:[task,task]}, {returnTask:"latest"}, {returnTask:""}]) {
    assert.equal((await viaTask(bad)).props.recommendationBackHref, undefined);
  }
  const unsafe = new URL((await viaTask({from:"https://external.invalid/applications"})).props.recommendationBackHref, "http://localhost");
  assert.equal(unsafe.searchParams.has("from"), false);
  const home = new URL(helpers.discoveryDetailHref("job-1", parse("q=Python"), 412, true), "http://localhost");
  const homeBack = helpers.recommendationDiscoveryReturnHref(helpers.normalizeJobsContext(home.searchParams.get("jobsContext")));
  assert.equal(homeBack, "/?q=Python#discovery-scroll-412");
  assert.equal(helpers.discoveryDetailHref("job-1", helpers.EMPTY_DISCOVERY), "/jobs/job-1");
});

test("a recommendation file returns to its saved citation and only accepts the named workbench origin", async () => {
  const { default: page } = component("src/app/materials/[kind]/[id]/page.tsx", {
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/navigation": { notFound: assert.fail },
    "@/components/AccessGate": { __esModule: true, default: () => null },
    "@/components/MaterialPreview": { __esModule: true, default: () => null },
    "@/components/LegacyResumeRedirect": { __esModule: true, default: () => null },
    "@/lib/job-discovery": helpers,
    "@/lib/material-report-link": ts(path.join(root, "src/lib/material-report-link.ts")),
    "@/lib/report-navigation": ts(path.join(root, "src/lib/report-navigation.ts")),
  });
  const original = { from: "recommendations", planId: "saved", planCitation: "J3-E1" };
  const target = async extra => (await page({ params: Promise.resolve({ id: "fixed-version", kind: "project" }),
    searchParams: Promise.resolve({ ...original, ...extra }) })).props.children.props.reportReturnHref;
  assert.equal(await target({ recommendationFrom: "workbench" }), "/recommendations?from=workbench&returnPlan=saved#plan-citation-J3-E1");
  const task = "70000000-0000-4000-9000-000000000123";
  assert.equal(await target({ planId: undefined, returnTask: task, recommendationFrom: "workbench", jobsContext: "q=Python" }),
    `/recommendations?from=workbench&jobsContext=q%3DPython&returnTask=${task}#plan-citation-J3-E1`);
  assert.equal(await target({ returnTask: task }), "/recommendations");
  assert.equal(await target({ planId: undefined, returnTask: [task, task] }), "/recommendations");
  const workbench = "/applications?q=SQL&view=action&page=2#workspace-career-plan";
  const fromFiltered = new URL(await target({ recommendationFrom: workbench }), "http://localhost");
  assert.equal(fromFiltered.searchParams.get("from"), workbench);
  assert.equal(fromFiltered.hash, "#plan-citation-J3-E1");
  assert.equal(await target({ jobsContext: "q=Python" }), "/recommendations?jobsContext=q%3DPython&returnPlan=saved#plan-citation-J3-E1");
  assert.equal(await target({ recommendationFrom: "/applications?view=action" }), "/recommendations?returnPlan=saved#plan-citation-J3-E1");
});

test("the saved-plan return uses its bounded workbench state or its original direct and discovery entrances", async () => {
  const { default: page } = component("src/app/recommendations/page.tsx", {
    "./material-selection.css": {},
    "react/jsx-runtime": require("react/jsx-runtime"), "next/link": link,
    "@/components/AccessGate": { __esModule: true, default: () => null },
    "@/components/CareerRecommendations": { __esModule: true, default: () => null },
    "@/components/MatchedJobs": { __esModule: true, default: () => null },
    "@/components/WorkbenchTabs": { __esModule: true, default: () => null },
    "@/lib/job-discovery": helpers, "@/lib/report-navigation": ts(path.join(root, "src/lib/report-navigation.ts")),
  });
  const back = async searchParams => (await page({ searchParams: Promise.resolve(searchParams) })).props.children.find(child => child.type === link.default).props.href;
  const filtered = "/applications?q=SQL&view=action&page=2#workspace-career-plan";
  assert.equal(await back({ from: filtered }), filtered);
  assert.equal(await back({ from: "/applications?view=unknown&next=https://outside.invalid&page=-1#workspace-career-plan" }), "/applications#workspace-career-plan");
  assert.equal(await back({ from: "workbench" }), "/applications");
  assert.equal(await back({ from: "/applications#workbench-recommendations" }), "/applications#workbench-recommendations");
  for (const from of [undefined, "https://outside.invalid/applications#workspace-career-plan", [filtered]]) {
    assert.equal(await back({ from, jobsContext: "q=Python" }), "/jobs?q=Python");
  }
});

function walk(tree) {
  if (!tree || typeof tree !== "object") return [];
  return [tree, ...React.Children.toArray(tree.props?.children).flatMap(walk)];
}
function component(file, mocks) {
  const mod = { exports: {} };
  const code = transform(readFileSync(path.join(root, file), "utf8"), { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  new Function("require", "module", "exports", code)(id => { assert.ok(id in mocks, id); return mocks[id]; }, mod, mod.exports);
  return mod.exports;
}
const link = { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) };
const icon = { __esModule: true, default: () => React.createElement("svg", { "aria-hidden": true }) };
const previousWindow = globalThis.window;
afterEach(() => { if (previousWindow === undefined) delete globalThis.window; else globalThis.window = previousWindow; });

function harness(search, compact = false, role = null, preview = false, watch = () => {}) {
  let cursor = 0; let effects = []; const requests = []; const routes = [];
  const invalidated = [];
  const state = [{ q: parse(search).q, city: parse(search).city }, null, true, "", 0, false, []];
  const api = { listJobs(filters) { return new Promise((resolve, reject) => { requests.push({ filters, resolve, reject }); }); } };
  globalThis.window = { location: { hash: "" }, history: {
    pushState(_state, _unused, href) { routes.push(["push", href]); },
    replaceState(state, _unused, href) { this.state = state; if (href !== undefined) routes.push(["replace", href]); },
  } };
  const mod = component("src/components/JobDiscovery.tsx", {
    react: { ...React, useMemo: fn => fn(), useState: () => { const n = cursor++; return [state[n], value => { state[n] = typeof value === "function" ? value(state[n]) : value; }]; }, useEffect: fn => effects.push(fn) },
 "@/lib/demo-display-identity.js":demoPresentation,
    "react/jsx-runtime": require("react/jsx-runtime"), "next/link": link,
    "next/navigation": { useSearchParams: () => new URLSearchParams(search), useRouter: () => ({ push: href => routes.push(["router", href]) }) },
    "@/lib/api/client": { api, errorMessage: String, clearReadCache: path => invalidated.push(path) }, "@/lib/api/domain": ts(path.join(root, "src/lib/api/domain.ts")),
    "@/lib/job-visible-refresh": { watchJobReturns: watch },
    "@/lib/job-discovery": helpers, "./CareerDirectionIcon": icon,
    "./AccessGate": { ErrorNotice: ({ message }) => React.createElement("p", { role: "alert" }, message) },
    "./AuthProvider": { useAuth: () => ({ user: role ? { role } : null, status: role ? "authenticated" : "unauthenticated" }) },
  });
  return { requests, routes, state, mod, invalidated, setSearch(value) { search = value; }, render() { cursor = 0; effects = []; return mod.default({ compact, preview }); }, start() { this.render(); return effects.map(fn => fn()).filter(Boolean); } };
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); };
const job = id => ({ id, title: `岗位${id}`, companyName: "企业原文", city: "杭州", category: "software", employmentType: "internship", requirementCount: 5, isDemo: false, technicalTags: [] });

test("return events refresh discovery once with the current filters, and a stale result cannot undo a pause", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const previousDocument = globalThis.document;
  t.after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
  const h = harness("direction=backend&city=广州&page=2", false, "student", false, watchJobReturns);
  globalThis.window = Object.assign(new EventTarget(), window);
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const show = persisted => window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted }));
  const focus = () => window.dispatchEvent(new Event("focus"));
  const visibility = state => {
    document.visibilityState = state;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  const first = h.start();
  show(false);
  t.mock.timers.tick(1500);
  visibility("hidden");
  focus();
  show(true);
  t.mock.timers.tick(1500);
  assert.deepEqual(h.invalidated, ["/jobs"]);
  visibility("visible");
  focus();
  show(true);
  t.mock.timers.tick(150);
  assert.equal(h.state[4], 1);
  first.forEach(stop => stop());
  const current = h.start();
  assert.deepEqual(h.invalidated, ["/jobs", "/jobs"]);
  assert.deepEqual(h.requests[1].filters, h.requests[0].filters);
  h.requests[1].resolve({ page: 2, items: [job("open")], total: 13, pageSize: 12 });
  h.requests[0].resolve({ page: 2, items: [job("paused")], total: 14, pageSize: 12 });
  await tick();
  assert.deepEqual(h.state[1].items.map(item => item.id), ["open"]);
  show(true);
  t.mock.timers.tick(150);
  assert.equal(h.state[4], 2);
  for (let n = 0; n < 50; n++) focus();
  t.mock.timers.tick(600);
  assert.equal(h.state[4], 2);
  t.mock.timers.tick(500);
  assert.equal(h.state[4], 3);
  focus();
  current.forEach(stop => stop());
  focus();
  t.mock.timers.tick(1500);
  assert.equal(h.state[4], 3);
});

test("a pending return cannot run in a hidden tab or after the account switches", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const previousDocument = globalThis.document;
  t.after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
  globalThis.window = new EventTarget();
  globalThis.document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const controller = new AbortController();
  let calls = 0;
  watchJobReturns(() => calls++, controller.signal);
  window.dispatchEvent(new Event("focus"));
  document.visibilityState = "hidden";
  t.mock.timers.tick(1200);
  assert.equal(calls, 0);
  document.visibilityState = "visible";
  window.dispatchEvent(new Event("focus"));
  controller.abort();
  window.dispatchEvent(new Event("focus"));
  t.mock.timers.tick(1200);
  assert.equal(calls, 0);
});

test("a late home preview restores its fragment without overriding a scroll or other links", () => {
  for (const [preview, hash, scrollY, expected] of [
    [true, "#technical-jobs", 0, [["technical-jobs", "start"]]],
    [true, "#technical-jobs", 97, []],
    [true, "#other", 0, []],
    [false, "#technical-jobs", 0, []],
  ]) {
    const h = harness("", true, null, preview);
    const visits = [];
    window.location.hash = hash;
    window.scrollY = scrollY;
    window.document = { getElementById: id => ({ scrollIntoView: ({ block }) => visits.push([id, block]) }) };
    h.start().forEach(cleanup => cleanup());
    assert.deepEqual(visits, expected);
  }
});

test("only authenticated students see the material recommendation action", () => {
  for (const role of [null, "student", "enterprise", "admin"]) {
    const html = renderToStaticMarkup(harness("", false, role).render());
    assert.equal(html.includes('href="/recommendations"'), role === "student");
    if (role === "student") assert.ok(html.includes("按我的材料推荐岗位"));
  }
});

test("recommendation click captures scroll and the return restores it only after results load", async () => {
  const search = "direction=backend&q=Python&page=2";
  const h = harness(search, false, "student");
  window.location = { hash: "#discovery-scroll-125" };
  window.scrollY = 125;
  window.scrollTo = (x, y) => h.routes.push(["scroll", x, y]);
  const tree = h.render();
  const recommendation = walk(tree).find(node => node.props?.className?.includes("job-recommendation-link"));
  recommendation.props.onNavigate({ preventDefault() { h.routes.push(["handled"]); } });
  assert.deepEqual(h.routes, [["handled"], ["router", helpers.discoveryRecommendationHref(parse(search), 125)]]);
  h.routes.length = 0;
  h.start();
  assert.deepEqual(h.routes, []);
  h.requests[0].resolve({ items: [job("restored")], total: 13, page: 2, pageSize: 12 });
  await tick();
  h.start();
  assert.deepEqual(h.routes, [["replace", helpers.discoveryHref(parse(search))], ["scroll", 0, 125]]);
});

test("discovery has one whole-row link, a persistent count and a hover or keyboard-only detail hint", async () => {
  const search = "direction=backend&q=Python&page=2";
  const h = harness(search);
  h.start();
  h.requests[0].resolve({ items:[job("target")], total:13, page:2, pageSize:12 });
  await tick();
  const card = walk(h.render()).find(node => node.type === h.mod.DiscoveryJobCard);
  const row = h.mod.DiscoveryJobCard(card.props);
  const nodes = walk(row);
  assert.equal(row.type, link.default);
  assert.equal(nodes.filter(node => [link.default, "button", "a"].includes(node.type)).length, 1);
  assert.equal(row.props["aria-label"], "岗位target，企业原文，查看详情");
  assert.match(row.props.className, /group\/job/);
  const hint = nodes.find(node => node.props.children === "查看详情");
  assert.equal(hint.props["aria-hidden"], "true");
  for (const rule of ["opacity-0", "group-hover/job:opacity-100", "group-focus-visible/job:opacity-100", "motion-reduce:transition-none"]) {
    assert.ok(hint.props.className.split(" ").includes(rule));
  }
  const html = renderToStaticMarkup(row);
  assert.match(html, /5 项要求/);
  assert.doesNotMatch(html, /查看要求|action-link/);
  assert.equal(row.props.href, helpers.discoveryDetailHref("target", parse(search)));
  window.scrollY = 341;
  window.history.state = { existing: true };
  row.props.onNavigate({ preventDefault() { h.routes.push(["handled"]); } });
  assert.equal(window.history.state.existing, true);
  assert.deepEqual(h.routes, [["handled"], ["router", helpers.discoveryDetailHref("target", parse(search), 341)]]);
});

test("returning from job detail restores the exact row and scroll without taking focus from another control", async t => {
  const previousDocument = globalThis.document;
  t.after(() => { if (previousDocument === undefined) delete globalThis.document; else globalThis.document = previousDocument; });
  const search = "direction=backend&q=Python&page=2";
  const body = {};
  for (const mode of ["back", "link", "top", "different filter", "other focus"]) {
    const h = harness(search, false, "student");
    h.start();
    h.requests[0].resolve({ items: ["first", "second"].map(id => ({ ...job(id), title: "同名岗位" })), total: 14, page: 2, pageSize: 12 });
    await tick();
    const card = walk(h.render()).find(node => node.type === h.mod.DiscoveryJobCard && node.props.job.id === "second");
    const row = h.mod.DiscoveryJobCard(card.props);
    window.scrollY = mode === "top" ? 0 : 341;
    const nextState = { __NA: true, tree: ["jobs"], other: "unchanged" };
    window.history.state = { ...nextState };
    row.props.onNavigate({ preventDefault() { h.routes.push(["handled"]); } });
    if (mode === "top") assert.deepEqual(h.routes, [], "the default Link handles top-of-page navigation");
    h.routes.length = 0;
    if (mode !== "back") {
      window.history.state = {};
      window.location.hash = mode === "top" ? "" : "#discovery-scroll-341";
    }
    if (mode === "different filter") h.setSearch("direction=testing&page=2");
    const actions = [];
    window.scrollTo = (x, y) => actions.push(["scroll", x, y]);
    globalThis.document = {
      body, activeElement: mode === "other focus" ? {} : body,
      getElementById(id) { return { focus(options) { actions.push(["focus", id, options]); } }; },
    };
    h.start();
    const expected = [["scroll", 0, window.scrollY]];
    if (mode !== "different filter" && mode !== "other focus") expected.push(["focus", "discovery-job-second", { preventScroll: true }]);
    assert.deepEqual(actions, expected, mode);
    if (mode === "back") {
      assert.deepEqual(window.history.state, nextState, "Back consumes only this entry's job target");
      const recommendation = walk(h.render()).find(node => node.props?.className?.includes("job-recommendation-link"));
      window.scrollY = 0;
      recommendation.props.onNavigate({ preventDefault() { assert.fail("use the ordinary link at the top"); } });
      actions.length = 0;
      h.requests[1].resolve({ items: [job("first"), job("second")], total: 14, page: 2, pageSize: 12 });
      await tick();
      h.start();
      assert.deepEqual(actions, [], "Back from recommendations must not restore the previous job again");
    }
  }
});

test("compact discovery keeps its separate title and requirement links and home return URL", async () => {
  const search = "direction=backend&q=Python";
  const h = harness(search, true);
  h.start();
  h.requests[0].resolve({ items:[job("target")], total:1, page:1, pageSize:3 });
  await tick();
  const card = walk(h.render()).find(node => node.type === h.mod.DiscoveryJobCard);
  const row = h.mod.DiscoveryJobCard(card.props);
  const links = walk(row).filter(node => node.type === link.default);
  assert.deepEqual(links.map(node => node.props.children), ["岗位target", "查看要求 →"]);
  assert.doesNotMatch(renderToStaticMarkup(row), /查看详情/);
  for (const node of links) {
    assert.equal(node.props.href, helpers.discoveryDetailHref("target", parse(search), 0, true));
    window.scrollY = 341;
    node.props.onNavigate({ preventDefault() { h.routes.push(["handled"]); } });
    assert.equal(window.history.state, undefined);
    assert.deepEqual(h.routes.splice(0), [["handled"], ["router", helpers.discoveryDetailHref("target", parse(search), 341, true)]]);
  }
});

test("home and jobs keep old cards through a deferred filter request instead of collapsing into skeletons", async () => {
  for (const compact of [false, true]) {
    const h = harness("", compact), cleanup = h.start();
    const oldPage = { items: [job("old")], total: 13, page: 1, pageSize: compact ? 3 : 12 };
    h.requests[0].resolve(oldPage); await tick();
    cleanup.at(-1)(); h.setSearch("direction=testing"); h.start();
    assert.equal(h.state[1], oldPage, "the previous page stays mounted during loading");
    const pending = renderToStaticMarkup(h.render());
    assert.ok(pending.includes("岗位old"));
    assert.ok(!pending.includes('href="/jobs/old'));
    assert.ok(pending.includes("暂时保留上一组结果"));
    assert.ok(pending.includes('aria-busy="true"'));
    assert.ok(!pending.includes('aria-label="岗位加载占位"'));
    if (!compact) {
      assert.match(pending, /disabled=""[^>]*>下一页/);
      assert.match(pending, /<div aria-disabled="true"[^>]*discovery-job-row/);
      assert.match(pending, /5 项要求/);
      assert.doesNotMatch(pending, /group\/job|查看要求/);
    }
    h.requests[1].resolve({ items: [job("new")], total: 1, page: 1, pageSize: oldPage.pageSize }); await tick();
    const completed = renderToStaticMarkup(h.render());
    assert.ok(completed.includes(compact ? 'href="/jobs/new?jobsContext=direction%3Dtesting%26home%3D1"' : 'href="/jobs/new?jobsContext=direction%3Dtesting"'));
    assert.ok(!completed.includes('href="/jobs/old'));
    assert.ok(!completed.includes("暂时保留上一组结果"));
  }
});

test("late previous filters cannot replace retained cards or the latest result", async () => {
  const h = harness(""); const firstCleanup = h.start();
  h.requests[0].resolve({ items:[job("original")],total:1,page:1,pageSize:12 }); await tick(); firstCleanup.at(-1)();
  h.setSearch("direction=backend"); const secondCleanup = h.start(); secondCleanup.at(-1)();
  h.setSearch("direction=frontend"); h.start();
  h.requests[1].resolve({ items:[job("stale")],total:1,page:1,pageSize:12 }); await tick();
  assert.equal(h.state[1].items[0].id,"original"); assert.equal(h.state[2],true);
  h.requests[2].resolve({ items:[job("latest")],total:1,page:1,pageSize:12 }); await tick();
  assert.equal(h.state[1].items[0].id,"latest"); assert.equal(h.state[2],false);
});

test("a failed replacement is explicit and never presents old cards as matching the new filter", async () => {
  const h = harness(""); const cleanup = h.start();
  h.requests[0].resolve({items:[job("old")],total:1,page:1,pageSize:12}); await tick(); cleanup.at(-1)();
  h.setSearch("direction=backend"); h.start(); h.requests[1].reject(new Error("筛选读取失败")); await tick();
  const html=renderToStaticMarkup(h.render());
  assert.ok(html.includes("筛选读取失败")); assert.ok(!html.includes('href="/jobs/old"'));
  assert.ok(!html.includes("暂时没有符合条件的岗位"));
});

test("public list sends all filters to the server and ignores a response after cleanup", async () => {
  const h = harness("direction=backend&specialty=python&city=深圳&employmentType=internship&page=3");
  const cleanup = h.start();
  assert.equal(h.requests[0].filters.page, 3); assert.equal(h.requests[0].filters.specialty, "python"); assert.equal(h.requests[0].filters.city, "深圳");
  assert.equal(h.requests[0].filters.pageSize, 12);
  cleanup.at(-1)(); h.requests[0].resolve({ items: [{ id: "late" }], total: 1, page: 1, pageSize: 12 }); await tick();
  assert.equal(h.state[1], null); assert.deepEqual(h.routes, []);
});
test("server clamping replaces the URL rather than displaying an impossible page", async () => {
  const h = harness("direction=backend&page=99"); h.start();
  h.requests[0].resolve({ items: [], total: 13, page: 2, pageSize: 12 }); await tick();
  assert.deepEqual(h.routes, [["replace", "/jobs?direction=backend&page=2"]]);
});
test("home view-all carries actual selection; choosing a direction retains city/type/keyword", () => {
  const h = harness("direction=backend&specialty=python&city=深圳&employmentType=internship&q=API", true);
  const tree = h.render(); const nodes = walk(tree);
  assert.ok(nodes.some(n => n.props?.href === "/jobs?direction=backend&specialty=python&city=%E6%B7%B1%E5%9C%B3&employmentType=internship&q=API"));
  const button = nodes.find(n => n.type === "button" && walk(n).some(c => c.type === "span" && c.props.children === "数据工程"));
  button.props.onClick(); const route = h.routes.at(-1)[1];
  assert.equal(h.routes.at(-1)[0], "push", "home filter selections create native history entries too");
  const params = parse(route.split("?")[1]);
  assert.equal(params.direction, "data"); assert.equal(params.specialty, ""); assert.equal(params.city, "深圳"); assert.equal(params.q, "API"); assert.equal(params.employmentType, "internship");
});
test("primary keyword search submits the retained secondary filters and resets only the page", () => {
  const h = harness("direction=backend&specialty=python&city=杭州&employmentType=internship&language=python&page=2", true);
  const input = walk(h.render()).find(n => n.type === "input" && n.props.id === "job-discovery-keyword");
  input.props.onChange({ target: { value: " FastAPI 数据库 " } });
  const nodes = walk(h.render()), form = nodes.find(n => n.type === "form");
  let prevented = false; form.props.onSubmit({ preventDefault() { prevented = true; } });
  assert.ok(prevented);
  assert.deepEqual(parse(h.routes.at(-1)[1].split("?")[1]), {
    direction: "backend", specialty: "python", language: "python", city: "杭州", employmentType: "internship", category: "", q: "FastAPI 数据库", page: 1,
  });
  for (const field of nodes.filter(n => ["input", "select"].includes(n.type) && n !== input && n.props.id !== "job-discovery-keyword")) assert.equal(field.props.form, form.props.id, "secondary controls retain native form submission");
});
test("empty and failure are separate states; cards only use saved public facts", async () => {
  const h = harness(""); h.start(); h.requests[0].resolve({ items: [], total: 0, page: 1, pageSize: 12 }); await tick();
  const html = renderToStaticMarkup(h.render()); assert.ok(html.includes("暂时没有符合条件的岗位")); assert.ok(!html.includes("演示岗位"));
  const failed = harness(""); failed.start(); failed.requests[0].reject(new Error("offline")); await tick();
  assert.ok(renderToStaticMarkup(failed.render()).includes("offline"));
  const card = renderToStaticMarkup(React.createElement(h.mod.DiscoveryJobCard, { job: { id: "actual-id", title: "待分类岗位", companyName: "企业原文", city: "", category: "other", employmentType: "full_time", requirementCount: 3, isDemo: true, technicalTags: [] } }));
  assert.ok(!card.includes("演示岗位") && card.includes("全职") && card.includes("未细分"));
  assert.ok(!card.includes("社招") && !card.includes("匹配度") && !card.includes("薪资"));
});

test("known diagnostic has a natural sample title, never a false technical claim; raw snapshot is unchanged", async () => {
  const h = harness(""); h.start();
  const known = { ...job("1233f1e2-169f-4ea5-a5a0-542fa940e897"), title: "材料证据边界验收", isDemo: true };
  h.requests[0].resolve({items:[known],total:1,page:1,pageSize:12});await tick();
  const html = renderToStaticMarkup(h.render());
  assert.doesNotMatch(html, /数据说明|虚构岗位/);
  const card=renderToStaticMarkup(React.createElement(h.mod.DiscoveryJobCard,{job:known}));
  assert.ok(card.includes("材料核查实习生"));assert.equal(known.title,"材料证据边界验收");
  assert.ok(!card.includes("Python 后端开发实习生"));
  const ordinary=renderToStaticMarkup(React.createElement(h.mod.DiscoveryJobCard,{job:{...known,id:"ordinary"}}));
  assert.ok(ordinary.includes("材料证据边界验收"));
});

test("known technical fixture display aliases do not mutate saved facts", async () => {
  for (const id of ["72e49e95-4f27-4412-ac94-f1675a5f8970", "6c8ad563-ebf8-427c-b4a3-82905f37dbd0", "f05872f3-1b5f-4bb3-bfcd-9629d170b471"]) {
    const h = harness(""); h.start();
    const experience = { ...job(id), title: "技术岗位原文", companyName: "机构原文", isDemo: false };
    h.requests[0].resolve({items:[experience],total:1,page:1,pageSize:12});await tick();
    const html = renderToStaticMarkup(h.render());
    assert.doesNotMatch(html, /数据说明|虚构岗位/);
    const card = renderToStaticMarkup(React.createElement(h.mod.DiscoveryJobCard,{job:experience}));
    assert.ok(card.includes(demoPresentation.displayJobTitle(experience.title,id)) && card.includes("云栈科技"));
    assert.equal(experience.title,"技术岗位原文");assert.equal(experience.companyName,"机构原文");
  }
  assert.equal(demoPresentation.demoJobAlias("1233f1e2-169f-4ea5-a5a0-542fa940e897").title,"材料核查实习生");
});

test("paging keeps applied keyword and city separate from the search draft", async () => {
  const search = "q=Python&city=广州&page=2";
  const h = harness(search);
  h.start();
  h.requests[0].resolve({ items: [job("target")], total: 30, page: 2, pageSize: 12 });
  await tick();
  const input = walk(h.render()).find(node => node.props?.id === "job-discovery-keyword");
  input.props.onChange({ target: { value: "React" } });
  walk(h.render()).find(node => node.type === "select").props.onChange({ target: { value: "__custom_city__" } });
  const city = walk(h.render()).find(node => node.props?.["aria-label"] === "其他城市");
  city.props.onChange({ target: { value: "深圳" } });
  const tree = walk(h.render());
  tree.find(node => node.type === "button" && node.props.children === "下一页").props.onClick();
  tree.find(node => node.type === "button" && node.props.children === "上一页").props.onClick();
  tree.find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  const applied = parse(search);
  assert.deepEqual(h.routes, [
    ["push", helpers.discoveryHref({ ...applied, page: 3 })],
    ["push", helpers.discoveryHref({ ...applied, page: 1 })],
    ["push", helpers.discoveryHref({ ...applied, q: "React", city: "深圳", page: 1 })],
  ]);
});

test("a single page does not render inert pagination controls", async () => {
  const h = harness("");
  h.start();
  h.requests[0].resolve({ items: [job("target")], total: 1, page: 1, pageSize: 12 });
  await tick();
  const html = renderToStaticMarkup(h.render());
  assert.match(html, /共 1 个符合条件的岗位/);
  assert.doesNotMatch(html, /aria-label="岗位分页"/);
});

test("city selector retains free-form city search", () => {
  const h = harness("q=Python&language=python");
  const nodes = walk(h.render());
  assert.equal(nodes.filter(n => n.type === "select").length, 3);
  nodes.find(n => n.type === "select").props.onChange({ target: { value: "__custom_city__" } });
  walk(h.render()).find(n => n.props?.["aria-label"] === "其他城市").props.onChange({ target: { value: " 珠海 " } });
  walk(h.render()).find(n => n.type === "form").props.onSubmit({ preventDefault() {} });
  assert.equal(parse(h.routes.at(-1)[1].split("?")[1]).city, "珠海");
});
