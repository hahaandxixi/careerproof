import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as panorama from "../src/lib/skill-panorama.ts";
import * as reportNavigation from "../src/lib/report-navigation.ts";
import * as presentation from "../src/lib/demo-display-identity.js";
import { safeReturnPath, roleReturnPath } from "../src/lib/auth-return.ts";
import * as apiClient from "../src/lib/api/client.ts";
import { evidenceModules } from "./skill-evidence-modules.mjs";
const require = createRequire(import.meta.url), React = require("react"), { renderToStaticMarkup } = require("react-dom/server"), { transform } = require("sucrase");
let auth = { user: { id: "owner", role: "student" }, status: "authenticated" };
const source = readFileSync(new URL("../src/components/SkillPanorama.tsx", import.meta.url), "utf8");
const modules = {
  react: React, "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
  "next/navigation": { useSearchParams: () => new URLSearchParams() }, ...evidenceModules, "@/lib/report-navigation": reportNavigation,
  "@/lib/api/client": { api: {}, errorMessage: e => e.message },
  "@/lib/demo-display-identity.js": presentation, "@/lib/skill-panorama": panorama,
  "./EvidenceSnippet": { __esModule: true, default: ({ evidence, theme }) => React.createElement("code", { className: theme }, evidence.snippet) },
  "./SourceIdentity": { __esModule: true, default: ({ source, materials }) => React.createElement("span", null, evidenceModules["@/lib/source-label"].sourceLabel(source, materials)) },
  "./AuthProvider": { useAuth: () => auth }, "./AccessGate": { __esModule: true, default: ({ children }) => children },
  "./SkillPanorama.module.css": { __esModule: true, default: new Proxy({}, { get: (_, key) => key }) },
};
for (const name of ["SkillPanoramaTable", "SkillRecordScope"]) {
  const child = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const mod = { exports: {} };
  new Function("require", "module", "exports", transform(child, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code)(
    id => modules[id], mod, mod.exports);
  modules["./" + name] = mod.exports;
}
const evaluate = new Function("require", "module", "exports", transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code);
function loadPanorama(overrides = {}) {
  const mod = { exports: {} };
  const imports = { ...modules, ...overrides };
  evaluate(id => { assert.ok(id in imports, id); return imports[id]; }, mod, mod.exports);
  return mod.exports;
}
const { default: SkillPanorama, SkillPanoramaView } = loadPanorama();
const item = (id, skill, verdict) => ({ requirementId: id, skill, verdict, requirementTitle: `Original requirement ${id}` });
const report = (id, items, versionNumber, extra = {}) => ({ id, jobId: `job-${id}`, jobTitle: `Job ${id}`, createdAt: "2026-11-01T10:00:00Z", materials: [{ kind: "project", id: `version-${versionNumber}`, title: "Fixed material", versionNumber }], items, ...extra });
const reports = [report("old", [item("a", "Python", "partial")], 1, { isLatestForJob: false }), report("new", [item("a", "python", "unsupported"), item("b", "", "custom_state")], 2)];
const state = { ...panorama.initialPanoramaState(), summaries: reports, reports, total: 14, hasMore: true };
const props = { state, selected: null, onSelect() {}, loadMore() {}, retryFailed() {} };
const render = overrides => renderToStaticMarkup(React.createElement(SkillPanoramaView, { ...props, ...overrides }));

// Historical records and their filters stay separate from the current reports table.
const renderStatistics = overrides => render(overrides).split('<details class="statistics"')[1];

function mountWorkspace(t, client, restore) {
  const slots = [], effects = [], cleanups = [];
  let cursor = 0, dirty = false;
  function memo(fn, deps) {
    const i = cursor++;
    if (!slots[i] || deps.some((dep, j) => !Object.is(dep, slots[i].deps[j]))) {
      slots[i] = { deps, value: fn() };
    }
    return slots[i].value;
  }
  function effect(fn, deps) {
    memo(() => effects.push(() => cleanups.push(fn())), deps);
  }
  const hooks = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], value => {
        const next = typeof value === "function" ? value(slots[i]) : value;
        dirty ||= !Object.is(next, slots[i]);
        slots[i] = next;
      }];
    },
    useRef: current => memo(() => ({ current }), []), useMemo: memo, useEffect: effect,
  };
  const { SkillPanoramaWorkspace } = loadPanorama({ react: hooks, "@/lib/api/client": client });
  t.after(() => {
    for (const cleanup of cleanups) cleanup?.();
  });
  function commit() {
    let current;
    do {
      cursor = 0;
      dirty = false;
      current = SkillPanoramaWorkspace({ ownerId: "owner", restore }).props;
      for (const run of effects.splice(0)) run();
    } while (dirty);
    return current;
  }
  async function settle() {
    await new Promise(resolve => setImmediate(resolve));
    return commit();
  }
  commit();
  return { commit, settle };
}

async function rereadWorkspace(t, refreshedReports) {
  const size = panorama.PANORAMA_PAGE_SIZE;
  const initial = Array.from({ length: size }, (_, i) => ({
    ...report(`old-${i}`, i === 0 ? [item("old", "Python", "gap")] : [], 1), candidateId: "owner",
  }));
  const fresh = refreshedReports.map(entry => ({ ...entry, candidateId: "owner" }));
  const pending = new Map(fresh.map(entry => [entry.id, Promise.withResolvers()]));
  const pages = [];
  const api = {
    async listReports(page) {
      pages.push(page);
      if (pages.length === 1) return { items: initial, total: size + 1, page, pageSize: size };
      if (pages.length === 2) return { items: [], total: size - 1, page, pageSize: size };
      return { items: fresh, total: fresh.length, page, pageSize: size };
    },
    async getReport(id) {
      return pending.get(id)?.promise ?? initial.find(entry => entry.id === id);
    },
  };
  const { commit, settle } = mountWorkspace(t, { api, errorMessage: e => e.message, clearReadCache() {} });
  const first = await settle();
  assert.doesNotMatch(render(first), /重新读取报告列表/);
  first.onFilterChange("gap");
  commit().loadMore();
  const changed = await settle();
  assert.match(render(changed), /<button[^>]*>重新读取报告列表<\/button>/);
  changed.refresh();
  const refreshed = await settle();
  assert.deepEqual(pages, [1, 2, 1]);
  assert.equal(refreshed.filter, "gap");
  assert.equal(refreshed.selected, null);
  assert.doesNotMatch(render(refreshed), /重新读取报告列表/);
  return {
    async arrive(id) {
      pending.get(id).resolve(fresh.find(entry => entry.id === id));
      return settle();
    },
    choose(key) { commit().onSelect(key); return commit(); },
  };
}

test("sparse overview presents each saved status count in grouped rows once", () => {
  const html = render();
  assert.match(html, /编程语言/); assert.doesNotMatch(html, /数据与存储|<progress|熟练度：|综合评分|岗位技能雷达/);
  assert.doesNotMatch(html, /技能记录概览/);
  assert.match(html, /aria-label="按原报告状态筛选"/);
  assert.match(html, /统计范围/);
  assert.match(html, /aria-label="材料待补充 1\/2 条 · 暂未自动识别 1\/2 条"/);
  assert.match(html, /data-status="gap"><\/i><strong>1<\/strong> 还需说明/);
  assert.match(html, /data-status="unsupported"><\/i><strong>1<\/strong> 未识别/);
  assert.doesNotMatch(html, /data-status="supported"><\/i><strong>|摘要未加载|演示数据说明/); assert.match(html, /再加载最多 12 份报告/);
});
test("topic selection offers historical records while showing one original report and fixed version", () => {
  const html = renderStatistics({ selected: "python" });
  assert.match(html, /aria-haspopup="dialog"/);
  assert.match(html, /<dialog id="skill-evidence-drawer"/);
  assert.match(html, /Original requirement a/);
  assert.equal((html.match(/class="drawerJobs"/g) ?? []).length, 1);
  assert.equal((html.match(/href="\/reports\//g) ?? []).length, 1);
  assert.doesNotMatch(html, /该岗位最新报告/);
});
test("selected skill presents only the active saved record source, with its exact report link", () => {
  const python = report("p", [{...item("a","Python","supported"),evidenceList:[{citationId:"p",filePath:"python.py",lineStart:3,lineEnd:4,snippet:"python source"}]}], 1);
  const sql = report("s", [{...item("b","SQL","gap"),evidenceList:[]}], 2);
  const current = { ...state, reports:[python,sql], summaries:[python,sql], total:2,hasMore:false };
  const pythonHtml=renderStatistics({selected:"python",state:current});
  assert.match(pythonHtml,/python\.py/);assert.match(pythonHtml,/python source/);assert.match(pythonHtml,/\/reports\/p\?from=[^\"]+#requirement-a/);
  const sqlHtml=renderStatistics({selected:"sql",state:current});
  assert.doesNotMatch(sqlHtml,/python source|python\.py/);assert.match(sqlHtml,/还没找到对应的材料，可以补充一个具体例子/);assert.match(sqlHtml,/\/reports\/s\?from=[^\"]+#requirement-b/);
});

const citation = (overrides = {}) => ({
  projectVersionId: "version-1", projectFileId: "file-1", filePath: "version-1/src/test_tasks.py",
  sourceId: "source-1", citationId: "R2-E1", provenance: "portfolio", contentHash: "original",
  lineStart: 4, lineEnd: 6, snippet: "def test_tasks():\n    x = 1\n    assert x",
  contextComplete: true, contextNote: "", ...overrides,
});
function renderSources(sources, extra = {}) {
  const saved = report("saved", [{ ...item("tests", "pytest", "supported"), evidenceList: sources }], 1,
    { evidenceContextVersion: "source-context-v2", ...extra });
  return render({ selected: "pytest", filter: "supported", state: { ...state, reports: [saved], summaries: [saved], total: 1, hasMore: false } });
}

test("the same verified excerpt retains both source IDs and one numbered link, while uncited ranges keep their original ordinals", () => {
  const partial = { contextComplete: false, contextNote: "局部原文，需人工核验。" };
  const example = citation({ ...partial, filePath: "version-1/案例说明.txt", projectFileId: "file-2", contentHash: "second",
    lineStart: 1, lineEnd: 6, snippet: "six lines", citationId: "R2-E2", sourceId: "record-32cb92" });
  const notes = citation({ ...partial, filePath: "version-1/作品说明.txt", projectFileId: "file-3", contentHash: "third",
    lineStart: 3, lineEnd: 11, snippet: "first note", citationId: null, sourceId: "record-4" });
  const sources = [citation(), example, { ...example, sourceId: "record-943b8d" }, notes,
    { ...notes, lineStart: 10, lineEnd: 12, snippet: "second note", sourceId: "record-5" }];
  const before = structuredClone(sources);
  const html = renderSources(sources);
  assert.deepEqual(sources, before);
  assert.match(html, /5 条记录 · 4 段原文/);
  assert.equal((html.match(/<details class="excerpt" open=""/g) ?? []).length, 1);
  assert.equal((html.match(/<code class="dark">/g) ?? []).length, 4);
  assert.match(html, /class="excerpt" open=""><summary>.*?src\/test_tasks\.py.*?第 4–6 行/);
  assert.equal((html.match(/six lines/g) ?? []).length, 1);
  assert.match(html, /案例说明\.txt.*?2 次引用/);
  assert.equal((html.match(/作品说明\.txt/g) ?? []).length, 2);
  assert.match(html, /第 3–11 行.*?第 10–12 行/);
  assert.equal((html.match(/局部原文，需人工核验。/g) ?? []).length, 1);
  assert.equal((html.match(/aria-describedby="skill-evidence-limits"/g) ?? []).length, 3);
  assert.deepEqual([...html.matchAll(/data-source-id="([^"]+)"/g)].map(match => match[1]), sources.map(source => source.sourceId));
  assert.match(html, /原报告引用 2、3 · R2-E2.*来源尾号 32cb92.*来源尾号 943b8d/);
  const links = [...html.matchAll(/class="sourceLink"[^>]* href="([^"]+)"/g)];
  assert.deepEqual(links.map(link => new URL(link[1], "https://test.invalid").hash),
    ["#citation-R2-E1", "#citation-R2-E2", "#rule-source-tests-4", "#rule-source-tests-5"]);
  for (const [index, [, href]] of links.entries()) {
    const url = new URL(href, "https://test.invalid");
    assert.equal(url.pathname, "/reports/saved");
    assert.equal(reportNavigation.reportBackLink(url.searchParams.get("from")).href,
      "/skills?report=saved&requirement=tests&skill=pytest&filter=supported&source=" + [1, 2, 4, 5][index]);
  }
});

test("one changed identity, byte, range, purpose or restriction prevents merging even with identical citation IDs", () => {
  const variants = [
    { projectVersionId: "version-2" }, { projectFileId: "file-2" }, { filePath: "version-1/other/test_tasks.py" },
    { lineStart: 3 }, { lineEnd: 7 }, { snippet: citation().snippet + " " }, { contentHash: "different" },
    { provenance: "reference" }, { contextNote: "另有说明" }, { contextComplete: false }, { unitComplete: false }, { truncatedLines: 3 },
  ];
  const materials = [1, 2].map(versionNumber => ({ kind: "project", id: "version-" + versionNumber, title: "同名项目", versionNumber }));
  for (const changed of variants) {
    const html = renderSources([citation(), citation(changed)], { materials });
    assert.match(html, /2 条记录 · 2 段原文/, JSON.stringify(changed));
    assert.doesNotMatch(html, /#citation-R2-E1/);
    assert.equal((html.match(/#requirement-tests">引用编号重复，查看原报告要求/g) ?? []).length, 2);
    if (changed.projectVersionId) assert.match(html, /同名项目 · 第 1 版.*?同名项目 · 第 2 版/s);
  }
  for (const missing of [{ projectVersionId: null }, { projectFileId: null }, { contentHash: "" }]) {
    const html = renderSources([citation(missing), citation(missing)]);
    assert.match(html, /2 条记录 · 2 段原文/, JSON.stringify(missing));
  }
});

test("collisions outside the selected skill or the readable scope cannot open a different source", () => {
  const items = [
    { ...item("data", "SQL", "gap"), evidenceList: [citation({ snippet: "hidden SQL" })] },
    { ...item("tests", "pytest", "supported"), evidenceList: [citation()] },
  ];
  const otherSkill = renderSources([], { items });
  const restricted = renderSources([citation({ projectVersionId: "foreign", snippet: "hidden SQL" }), citation()]);
  for (const html of [otherSkill, restricted]) {
    assert.doesNotMatch(html, /hidden SQL|#citation-R2-E1/);
    assert.match(html, /#requirement-tests">引用编号重复，查看原报告要求/);
  }
  const separate = renderSources([citation(), citation({ sourceId: "different", citationId: "R2-E3" })]);
  assert.match(separate, /2 条记录 · 1 段原文/);
  assert.match(separate, /#citation-R2-E1.*#citation-R2-E3/);
});

test("out-of-scope and unusable excerpts never contribute text or links, and a readable portfolio source opens first", () => {
  const hidden = citation({ projectVersionId: "foreign", sourceId: "forbidden", filePath: "foreign/secret.py", snippet: "private text" });
  const unreadable = citation({ sourceId: "missing", lineStart: 0, snippet: "bad range" });
  const ref = citation({ projectVersionId: "version-2", projectFileId: "ref", sourceId: "reference", snippet: "reference only" });
  const materials = [
    { kind: "project", id: "version-1", title: "我的项目", versionNumber: 1 },
    { kind: "project", id: "version-2", title: "参考资料", versionNumber: 2, materialRole: "reference" },
  ];
  const html = renderSources([hidden, unreadable, ref, citation()], { materials });
  assert.doesNotMatch(html, /forbidden|secret\.py|private text|bad range|data-source-id="missing"/);
  assert.match(html, /4 条记录 · 2 段可读原文/);
  assert.match(html, /不在本报告材料范围/);
  assert.match(html, /来源暂不可读/);
  assert.match(html, /第三方参考，不计评级/);
  assert.match(html, /class="excerpt" open=""><summary>[^]*?我的项目 · 第 1 版/);
  assert.equal((html.match(/class="sourceLink"/g) ?? []).length, 2);
});

test("one notice covers a reference-only group, while mixed material keeps its per-excerpt limits", () => {
  const refs = Array.from({ length: 7 }, (_, i) => citation({ provenance: "reference", lineStart: i + 1, lineEnd: i + 1 }));
  const all = renderSources(refs);
  assert.match(all, /7 条记录 · 7 段原文.*?以下原文均为第三方参考，不计评级。.*?class="excerpt"/);
  assert.equal((all.match(/第三方参考，不计评级/g) ?? []).length, 1);
  const mixed = renderSources([citation(), ...refs.slice(0, 2)]);
  assert.doesNotMatch(mixed, /以下原文均为/);
  assert.equal((mixed.match(/第三方参考，不计评级/g) ?? []).length, 2);
});

test("source positions survive the report return whitelist only in a validated skills context", () => {
  const base = "/skills?report=saved&requirement=tests&skill=pytest";
  const back = from => reportNavigation.reportBackLink(reportNavigation.reportReturnOrigin(from)).href;
  assert.equal(back(base + "&source=4&snippet=private&path=a.py"), base + "&source=4");
  for (const value of ["0", "-1", "02", "1e3", "3.9", "9007199254740992", "R2-E3", "1%0A"]) {
    assert.equal(back(base + "&source=" + value), base);
  }
  for (const from of ["/skills?source=2", "/skills?report=r&requirement=x&source=3", base.replace("tests", "a/b") + "&source=2"]) {
    assert.equal(back(from), "/reports");
  }
});

test("restore by original position within the exact record, even after filtering, merging and regrouping", () => {
  const shared = citation({ sourceId: null, citationId: "duplicate", snippet: "shared" });
  const evidenceList = [
    citation({ projectVersionId: "forbidden", snippet: "hidden" }), shared, { ...shared },
    citation({ projectFileId: "file-2", citationId: null, sourceId: null, snippet: "unnumbered" }),
    citation({ citationId: "duplicate", lineEnd: 8, snippet: "last" }),
    { ...shared, citationId: "separate" },
  ];
  const saved = report("saved", [{ ...item("tests", "pytest", "supported"), evidenceList }], 1, { evidenceContextVersion: "source-context-v2" });
  const record = JSON.stringify(["saved", "tests"]);
  const read = (restoredSource, restoredKey = record) => render({ selected: "pytest", restoredKey, restoredSource,
    state: { ...state, reports: [saved], summaries: [saved], total: 1, hasMore: false } });
  const active = html => [...html.matchAll(/<details class="excerpt" open="">.*?<code class="dark">([^<]+)<\/code>/g)].map(match => match[1]);
  assert.deepEqual(active(read()), ["shared"]);
  assert.deepEqual(active(read(1)), []);
  assert.deepEqual(active(read(88)), []);
  assert.deepEqual(active(read(3)), ["shared"]);
  assert.deepEqual(active(read(4)), ["unnumbered"]);
  assert.deepEqual(active(read(5)), ["last"]);
  assert.deepEqual(active(read(6)), ["shared"]);
  assert.deepEqual(active(read(5, JSON.stringify(["saved", "other"]))), ["shared"]);
  assert.deepEqual(active(read(5, JSON.stringify(["another", "tests"]))), ["shared"]);
  assert.match(read(5), /data-skill-sources="5"[^>]*#requirement-tests"/);
  assert.match(read(6), /data-skill-sources="6"[^>]*#citation-separate"/);
  assert.doesNotMatch(read(1), />hidden<|data-skill-sources="1"/);
});

test("a deep link stops on the first page with the report even if the URL requests many pages", async t => {
  const saved = { ...report("saved", [item("tests", "Python", "supported")], 1), candidateId: "owner" };
  const pages = [];
  const { settle } = mountWorkspace(t, { api: {
    async listReports(page) { pages.push(page); return { items: [saved], total: 20, page, pageSize: 12 }; },
    async getReport() { return saved; },
  } }, "/skills?report=saved&requirement=tests&skill=python&source=2&pages=25");
  const current = await settle();
  assert.equal(current.restoringPages, false);
  assert.equal(current.restoredSource, 2);
  assert.deepEqual(pages, [1]);
});

test("browser Back and report return restore the same merged link, then Escape restores the card scroll and focus once", t => {
  const effects = [];
  const hooks = {
    useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useRef: current => ({ current }), useEffect(fn) { effects.push(fn); }, useMemo: fn => fn(),
  };
  const { SkillPanoramaView, SkillPanoramaWorkspace } = loadPanorama({ react: hooks });
  function find(node, match) {
    if (!React.isValidElement(node)) return;
    if (match(node)) return node;
    for (const child of React.Children.toArray(node.props.children)) {
      const found = find(child, match);
      if (found) return found;
    }
  }
  const calls = [];
  const action = {
    focus: options => calls.push(["evidence", options.preventScroll]),
    getBoundingClientRect: () => ({ top: 220, bottom: 256 }),
  };
  const fake = {
    document: { querySelector: () => null, getElementById: id => id === "skill-evidence-python" && action },
    location: { search: "" },
    window: { scrollY: 420, innerHeight: 900, scrollTo: options => calls.push(["scroll", options.top]),
      history: { state: { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: ["skills"] }, replaceState(state, _, url) {
        assert.equal(state, this.state);
        fake.location.search = new URL(url, "https://test.invalid").search;
      } } },
  };
  for (const [name, value] of Object.entries(fake)) {
    const before = globalThis[name];
    globalThis[name] = value;
    t.after(() => {
      if (before === undefined) delete globalThis[name];
      else globalThis[name] = before;
    });
  }
  const second = citation({ citationId: "R2-E2", lineStart: 5, snippet: "another passage" });
  const saved = report("saved", [{ ...item("tests", "Python", "supported"), evidenceList: [
    citation(), second, { ...second, sourceId: "other" },
  ] }], 1, { evidenceContextVersion: "source-context-v2", candidateId: "owner" });
  const summaries = [saved, ...Array.from({ length: 12 }, (_, i) => report("other-" + i, [], 1, { candidateId: "owner" }))];
  const current = { ...props, selected: "python", state: { ...state, reports: summaries, summaries, total: 13, hasMore: false } };
  const view = SkillPanoramaView(current);
  const dialog = find(view, node => node.type === "dialog");
  const records = find(dialog, node => node.props.skillKey === "python");
  const context = find(records.type(records.props), node => node.props.context);
  const body = context.type(context.props);
  const link = find(body, node => node.props["data-skill-sources"] === "2 3");
  link.props.onNavigate();
  const back = reportNavigation.reportBackLink(new URL(link.props.href, "https://test.invalid").searchParams.get("from"));
  assert.equal(back.href, "/skills?report=saved&requirement=tests&skill=python&pages=2&source=2");
  assert.equal("/skills" + fake.location.search, back.href);
  assert.doesNotMatch(back.href, /passage|test_tasks|source-1|R2-E2/);
  assert.equal(new URL(find(body, node => node.props.className === "reportLink").props.href, "https://test.invalid").searchParams.get("from"), context.props.origin);
  fake.window.scrollY = 0;
  const firstPage = { ...current.state, summaries: summaries.slice(0, 12), reports: summaries.slice(0, 12), hasMore: true };
  const initialState = hooks.useState;
  hooks.useState = initial => initialState(initial === panorama.initialPanoramaState ? firstPage : initial);
  const resume = SkillPanoramaWorkspace({ ownerId: "owner", restore: back.href }).props;
  assert.equal(resume.restoringPages, true);
  assert.equal(SkillPanoramaWorkspace({ ownerId: "other", restore: back.href }).props.restoringPages, false);
  assert.equal(SkillPanoramaWorkspace({ ownerId: "owner", restore: back.href.replace("source=2", "source=1") }).props.restoringPages, false);
  const waiting = find(SkillPanoramaView(resume), node => node.type === "dialog");
  waiting.props.ref.current = { showModal() { assert.fail("do not focus until previous page count is restored"); } };
  effects.at(-1)();
  const restored = SkillPanoramaView({ ...resume, state: current.state, restoringPages: false });
  const returned = find(restored, node => node.type === "dialog");
  returned.props.ref.current = {
    showModal() { calls.push("open"); },
    querySelector(selector) {
      assert.equal(selector, '[data-skill-sources~="2"]');
      return { focus: options => calls.push(["link", options.preventScroll]), scrollIntoView: options => calls.push(["reveal", options.block]) };
    },
  };
  const reopen = effects.at(-1);
  reopen();
  reopen();
  assert.deepEqual(calls.splice(0), ["open", ["link", true], ["reveal", "center"]]);
  returned.props.onClose();
  assert.equal(fake.location.search, "");
  returned.props.onClose();
  assert.deepEqual(calls, [["scroll", 420], ["evidence", true], ["evidence", true]]);
  calls.length = 0;
  link.props.onNavigate();
  const other = { ...saved, id: "other-report", candidateId: "other-owner" };
  const otherView = SkillPanoramaView({ ...current, restoredKey: JSON.stringify([saved.id, "tests"]), restoredSource: 2,
    state: { ...current.state, reports: [other], summaries: [other] } });
  const otherDialog = find(otherView, node => node.type === "dialog");
  otherDialog.props.ref.current = { showModal() { calls.push("open"); } };
  effects.at(-1)();
  assert.deepEqual(calls, []);
  find(otherView, node => node.props.id === "skill-evidence-python").props.onClick();
  otherDialog.props.onClose();
  assert.deepEqual(calls, ["open", ["evidence", true]]);
});

test("restoring the second page and an older same-name job keeps source links scoped to that report, filter and overview", () => {
  const rows = Array.from({ length: 13 }, (_, index) =>
    report("r" + index, [{ ...item("req" + index, "pytest", "supported"),
      evidenceList: [citation({ sourceId: "original-" + index })] }], 1, { jobTitle: "同名岗位", jobId: "job-" + (index % 2) }));
  rows[12].items.push(item("a", "Python", "supported"), item("b", "SQL", "supported"));
  const html = render({ state: { ...state, reports: rows, summaries: rows, total: 13, hasMore: false },
    restoredInOverview: true, selected: "pytest", filter: "supported", restoredKey: JSON.stringify(["r12", "req12"]) });
  assert.equal((html.match(/class="sourceLink"/g) ?? []).length, 1);
  const href = html.match(/data-source-id="original-12" href="([^"]+)"/)[1];
  const url = new URL(href, "https://test.invalid");
  assert.equal(url.pathname, "/reports/r12");
  assert.equal(reportNavigation.reportBackLink(url.searchParams.get("from")).href,
    "/skills?report=r12&requirement=req12&skill=pytest&action=overview&filter=supported&pages=2&source=1");
});
test("selected record retains its explicit latest flag and recognizable history label", () => {
  const latest=report("current",[item("a","Python","supported")],1,{isLatestForJob:true});
  const html=render({selected:"python",state:{...state,reports:[latest],summaries:[latest],total:1,hasMore:false}});
  assert.match(html,/该岗位最新报告/);assert.match(html,/当前记录/);assert.match(html,/Original requirement a/);
  const historical=report("old",[item("b","Python","supported")],1,{isLatestForJob:false});
  const oldHtml=render({selected:"python",state:{...state,reports:[historical],summaries:[historical],total:1,hasMore:false}});
  assert.doesNotMatch(oldHtml,/该岗位最新报告/);
});
test("historical records remain selectable when two jobs share a title", () => {
  const older = report("older", [item("a", "Python", "partial")], 1, { jobId: "same-job", jobTitle: "Same job", isLatestForJob: false });
  const newer = report("newer", [item("a", "Python", "supported")], 2, { jobId: "same-job", jobTitle: "Same job" });
  const other = report("other", [item("a", "Python", "gap")], 3, { jobId: "other-job", jobTitle: "Same job" });
  const html = renderStatistics({ selected: "python", state: { ...state, reports: [older, newer, other], summaries: [older, newer, other], total: 3, hasMore: false } });
  assert.deepEqual(html.match(/>Same job · [12]<\/button>/g)?.sort(),
    [">Same job · 1</button>", ">Same job · 2</button>"]);
  for (const label of ["Same job · 1", "Same job · 2"]) {
    assert.ok(html.indexOf(">" + label + "</button>") < html.indexOf("同岗位其他记录"));
  }
  assert.match(html, /同岗位其他记录（1）/);
  assert.match(html, /2 个岗位/);
  assert.equal((html.match(/href="\/reports\//g) ?? []).length, 1);
  assert.doesNotMatch(html, /该岗位最新报告/);
});
test("status filter keeps skills with a matching record and shows hit count against the full history", () => {
  const supported = report("s", [item("a", "Python", "supported")], 1, { jobId: "job-s" });
  const claimed = report("c", [item("b", "Python", "claimed_only")], 2, { jobId: "job-c" });
  const filtered = renderStatistics({ selected: "python", filter: "claimed_only", state: { ...state, reports: [supported, claimed], summaries: [supported, claimed], total: 2, hasMore: false } });
  assert.match(filtered, /简历提过，项目佐证不足 <span>1/);
  assert.match(filtered, /简历里提到了这些技能。可以举个例子，说说你在哪个项目里用过、做了什么。/);
  assert.match(filtered, /原报告 · 简历提过，项目佐证不足/);
  assert.doesNotMatch(filtered, /缺项目佐证|缺项目经验|可定位引用/);
  assert.doesNotMatch(filtered, /命中 1 条/);
  assert.match(filtered, /aria-label="材料里有依据 1\/2 条 · 简历提过，项目佐证不足 1\/2 条"/);
  assert.doesNotMatch(filtered, /Original requirement a/);
  assert.match(filtered, /Original requirement b/);
  const none = renderStatistics({ selected: "python", filter: "gap", state: { ...state, reports: [supported, claimed], summaries: [supported, claimed], total: 2, hasMore: false } });
  assert.doesNotMatch(none, /简历里提到了这些技能/);
  assert.match(none, /这个分类下还没有记录/);
});
test("unclassified requirements retain original unknown state, never invent a skill label", () => {
  const html = render({ selected: "" });
  assert.match(html, /未标注技能的要求/); assert.match(html, /Original requirement b/); assert.match(html, /原始状态：custom_state/); assert.match(html, /原报告 · 暂无判断/);
});
test("status filters own their color keys and only recorded extra statuses retain separate keys", () => {
  const records = verdicts => [report("keys", verdicts.map((verdict, index) => item(String(index), "Python", verdict)), 1)];
  const stateFor = verdicts => {
    const entries = records(verdicts);
    return { ...state, reports: entries, summaries: entries, total: 1, hasMore: false };
  };
  const ordinary = render({ state: stateFor(["supported", "claimed_only", "gap"]) });
  assert.doesNotMatch(ordinary, /aria-label="原报告状态图例"/);
  for (const status of ["supported", "claimed_only", "gap"]) {
    assert.match(ordinary, new RegExp(`<button[^>]*><i class="statusDot" data-status="${status}"`));
  }
  const mixed = render({ state: stateFor(["supported", "claimed_only", "claimed_only", "gap", "unsupported", "custom_state"]) });
  const keys = mixed.match(/<ul class="statusKeys"[^>]*>(.*?)<\/ul>/)?.[1];
  assert.ok(keys);
  assert.match(keys, /data-status="unsupported"/);
  assert.match(keys, /data-status="unknown"/);
  assert.doesNotMatch(keys, /data-status="(?:supported|claimed_only|gap)"/);
  assert.doesNotMatch(mixed, /<button[^>]*><i class="statusDot" data-status="(?:unsupported|unknown)"/);
  assert.match(mixed, /aria-label="材料里有依据 1\/6 条 · 简历提过，项目佐证不足 2\/6 条 · 材料待补充 1\/6 条 · 暂未自动识别 1\/6 条 · 暂无判断 1\/6 条"/);

  const gapOnly = render({ state: stateFor(["gap"]) });
  assert.match(gapOnly, /class="statusCounts" role="img" aria-label="材料待补充 1\/1 条"><span aria-hidden="true"><i class="metricDot" data-status="gap"><\/i><strong>1<\/strong> 还需说明<\/span><\/span>/);
  assert.doesNotMatch(gapOnly, /flex-grow:/);
});
test("partial failure and list failure preserve healthy selectable skills and independent retry actions", () => {
  const html = render({ state: { ...state, summaries: [...reports, report("failed", [], 1)], failures: { failed: "offline" }, listError: "page offline" } });
  assert.match(html, /仅重试失败详情/); assert.match(html, /重试列表读取/); assert.match(html, /Python/); assert.match(html, /1 份报告详情暂不可用/);
  assert.match(html, /offline/);
  assert.doesNotMatch(html, /再加载最多/);
});
test("loading and failed reads do not masquerade as empty skills", () => {
  const initial = panorama.initialPanoramaState();
  assert.match(render({ state: initial }), /正在读取报告/);
  const listError = render({ state: { ...initial, listError:"list offline" } });
  assert.match(listError, /重试列表读取/);
  assert.doesNotMatch(listError, /再加载最多|已读取报告中暂无|还没有已保存报告|技能记录概览/);
  const saved = report("saved", [], 1);
  const detail = { ...initial, total:1, hasMore:false, summaries:[saved] };
  const detailError = render({ state: { ...detail, failures:{ saved:"detail offline" } } });
  assert.match(detailError, /仅重试失败详情/);
  assert.doesNotMatch(detailError, /已读取报告中暂无|还没有已保存报告|技能记录概览/);
  const recovered = render({ state: { ...detail, reports:[saved] } });
  assert.match(recovered, /这几份报告里还没有技能或岗位要求/);
  assert.doesNotMatch(recovered, /报告详情暂不可用/);
});
test("empty account has one useful next action without an ornamental canvas", () => {
  const html = render({ state: { ...panorama.initialPanoramaState(), total: 0, hasMore: false } });
  assert.match(html, /还没有已保存报告/); assert.match(html, /href="\/jobs"/); assert.doesNotMatch(html, /技能版图|所选技能的岗位语境/);
});
test("workspace remount key isolates accounts; admin, logout and unresolved auth never mount product data", () => {
  auth = { user: { id: "a", role: "student" }, status: "authenticated" }; const a = SkillPanorama().props.children;
  auth = { user: { id: "b", role: "student" }, status: "authenticated" }; const b = SkillPanorama().props.children;
  assert.notEqual(a.key, b.key);
  for (const value of [{ user: { id: "b", role: "admin" }, status: "authenticated" }, { user: null, status: "unauthenticated" }, { user: { id: "a", role: "student" }, status: "error" }]) {
    auth = value; assert.ok(!SkillPanorama().props.children);
  }
});
test("normal authentication return path supports skills only for student", () => {
  assert.equal(safeReturnPath("/skills"), "/skills"); assert.equal(roleReturnPath("/skills", "student"), "/skills");
  assert.equal(roleReturnPath("/skills", "admin"), "/jobs"); assert.equal(roleReturnPath("/skills", "enterprise"), "/");
});
test("known fixture skills use the same job and fixed-material aliases with a visible disclosure",()=>{
 const saved=report("saved",[item("sql","SQL","claimed_only")],1,{
  jobId:"6c8ad563-ebf8-427c-b4a3-82905f37dbd0",jobTitle:"数据工程实习生 · 合成流程验收",
  materials:[{kind:"resume",id:"4df0cd38-f8d1-45d5-91b5-6f97958eb1dc",title:"本地验收简历",versionNumber:1}],
 });
 const before=structuredClone(saved);
 const html=render({selected:"sql",state:{...state,reports:[saved],summaries:[saved],total:1,hasMore:false}});
 assert.match(html,/数据工程实习生/);assert.match(html,/数据工程方向简历/);assert.doesNotMatch(html,/演示数据说明|合成流程验收|本地验收简历/);
 assert.doesNotMatch(html,/合成流程验收|本地验收简历/);assert.deepEqual(saved,before);
});


test("a status filter keeps a matching skill selected and otherwise moves to a visible one", () => {
  const landscape = panorama.buildSkillPanorama([
    report("one", [item("a", "Python", "supported")], 1, { jobId: "job-one" }),
    report("two", [item("b", "SQL", "gap")], 2, { jobId: "job-two" }),
  ]);
  assert.equal(panorama.selectionForFilter(landscape, "python", "supported"), "python");
  assert.equal(panorama.selectionForFilter(landscape, "python", "gap"), "sql");
  assert.equal(panorama.selectionForFilter(landscape, "sql", "supported"), "python");
  assert.equal(panorama.selectionForFilter(landscape, "python", "claimed_only"), null);
  assert.equal(panorama.selectionForFilter(landscape, null, "gap"), null);
});

test("manual reread fetches both report pages again inside the API client's read cache TTL", async t => {
  const size = panorama.PANORAMA_PAGE_SIZE;
  const records = (prefix, count) => Array.from({ length: count }, (_, index) => ({
    ...report(`${prefix}-${index}`, [item(`${prefix}-${index}`, "Python", "gap")], 1), candidateId: "owner",
  }));
  const old = records("old", size + 1);
  const fresh = records("fresh", size + 2);
  let available = old;
  const pages = [];
  apiClient.clearReadCache();
  t.after(() => apiClient.clearReadCache());
  t.mock.method(Date, "now", () => 1000);
  t.mock.method(globalThis, "fetch", async url => {
    const { pathname, searchParams } = new URL(url, "https://test.invalid");
    let data;
    if (pathname === "/backend/api/v1/match-reports") {
      const page = Number(searchParams.get("page"));
      const pageSize = Number(searchParams.get("pageSize"));
      assert.equal(searchParams.get("scope"), "product");
      pages.push(page);
      data = { page, pageSize, total: available.length, items: available.slice((page - 1) * pageSize, page * pageSize) };
    } else {
      data = available.find(entry => pathname === `/backend/api/v1/match-reports/${entry.id}`);
      assert.ok(data, pathname);
    }
    return Response.json({ code: 0, message: "success", data, requestId: "panorama-reread" });
  });

  const { commit, settle } = mountWorkspace(t, apiClient);
  const first = await settle();
  assert.match(render(first), /已统计 12 \/ 13 份报告/);
  await apiClient.api.listReports(1, size, { scope: "product" });
  assert.deepEqual(pages, [1], "normal reads reuse the cached first page");
  first.onFilterChange("gap");
  available = old.slice(0, size - 1);
  commit().loadMore();
  const changed = await settle();
  assert.match(render(changed), /<button[^>]*>重新读取报告列表<\/button>/);
  assert.deepEqual(pages, [1, 2]);

  available = fresh;
  changed.refresh();
  const refreshed = await settle();
  refreshed.loadMore();
  const complete = await settle();
  assert.deepEqual(pages, [1, 2, 1, 2], "rereading must fetch both cached page URLs again");
  assert.match(render(refreshed), /已统计 12 \/ 14 份报告/);
  assert.equal(complete.state.total, fresh.length);
  assert.deepEqual(complete.state.reports.map(entry => entry.id).sort(), fresh.map(entry => entry.id).sort());
  assert.equal(complete.filter, "gap");
  assert.doesNotMatch(render(complete), /重新读取报告列表/);
});

test("rereading keeps the filter and waits for a matching detail before selecting a skill", async t => {
  const h = await rereadWorkspace(t, [
    report("later", [item("sql", "SQL", "gap"), item("git", "Git", "gap")], 2),
    report("first", [item("python", "Python", "supported")], 2),
    report("last", [item("pytest", "pytest", "gap")], 2),
  ]);
  const first = await h.arrive("first");
  assert.equal(first.selected, null, "the first detail does not match the retained gap filter");
  assert.match(render(first), /暂时没有符合条件的要求/);
  const later = await h.arrive("later");
  assert.equal(later.selected, "sql");
  assert.match(render(later), /aria-pressed="true"><i class="statusDot" data-status="gap"/);
  assert.match(render(later), /Original requirement sql/);
  assert.equal(h.choose("git").selected, "git");
  const last = await h.arrive("last");
  assert.equal(last.selected, "git");
  assert.match(render(last), /Original requirement git/);
});

test("rereading leaves unclassified records unselected until the user chooses them", async t => {
  const h = await rereadWorkspace(t, [
    report("unclassified", [item("blank", "", "gap"), item("python", "Python", "supported")], 2),
    report("named", [item("sql", "SQL", "gap")], 2),
  ]);
  const first = await h.arrive("unclassified");
  assert.equal(first.selected, null);
  assert.match(render(first), /id="skill-evidence-" aria-haspopup="dialog" aria-controls="skill-evidence-drawer"><span>未标注技能的要求/);
  const manual = h.choose("");
  assert.match(render(manual), /data-selected="true"><span>未标注技能的要求/);
  const last = await h.arrive("named");
  assert.equal(last.selected, "");
  assert.match(render(last), /Original requirement blank/);
});

test("rereading with no matching records finishes without a selection", async t => {
  const h = await rereadWorkspace(t, [report("only", [item("python", "Python", "supported")], 2)]);
  const last = await h.arrive("only");
  assert.equal(last.state.busy, false);
  assert.equal(last.selected, null);
  assert.match(render(last), /暂时没有符合条件的要求/);
});


test("two requirements from one report stay together and show separate review counts", () => {
  const records = [report("sql", [
    { ...item("query", "SQL", "supported"), confirmationStatus: "rejected" },
    { ...item("index", "SQL", "supported"), confirmationStatus: "corrected" },
  ], 1)];
  const html = render({ selected: "sql", state: { ...state, reports: records, summaries: records } });
  assert.match(html, /同岗位其他记录（1）/);
  assert.match(html, /需复核 2 条/);
  assert.match(html, /原报告 · 材料里有依据/);
  assert.match(html, /\/reports\/sql\?from=[^\"]+#requirement-query/);
  assert.match(html, /Original requirement index/);
  assert.doesNotMatch(html, /\/reports\/sql\?from=[^\"]+#requirement-index/);
  assert.doesNotMatch(html, /该岗位其他/);
});

test("one keyboard action selects a skill and opens its evidence, preserving the status and scope descriptions", () => {
  const html = render({ selected: "python" });
  const list = html.split('<section class="records"')[1].split("<dialog")[0];
  assert.equal(list.match(/<button /g).length, 2); // Python and unclassified
  assert.match(list, /<button type="button" class="record" data-selected="true" id="skill-evidence-python" aria-haspopup="dialog" aria-controls="skill-evidence-drawer" aria-label="查看依据：Python"/);
  assert.match(list, /aria-describedby="counts-skill-evidence-python scope-skill-evidence-python"/);
  assert.match(list, /id="counts-skill-evidence-python".*id="scope-skill-evidence-python"/);
  assert.doesNotMatch(list, /aria-pressed|skillCardSelect|cardEvidence/);
});

test("statistics keep one evidence action per visible skill and restore older overview links to that skill", () => {
  const records = [report("mixed", [
    item("a", "Python", "supported"), item("b", "SQL", "gap"), item("c", "Git", "supported"),
  ], 1)];
  const single = renderCurrent(records, { selected: "sql" });
  assert.match(single, /材料待补充 1\/1 条/);
  assert.match(single, /id="skill-evidence-sql"/);
  records.push(report("second", [item("d", "Python", "supported")], 1));
  for (const key of ["sql", "python"]) {
    const html = renderCurrent(records, { selected: key });
    const stats = html.split('<details class="statistics"')[1].split("<dialog")[0];
    assert.doesNotMatch(stats, /<svg|占比|技能记录概览|currentBar|[0-9]%/);
    assert.equal(stats.split(`id="skill-evidence-${key}"`).length, 2);
    assert.equal((stats.match(/aria-haspopup="dialog"/g) ?? []).length, 3);
    assert.match(stats, new RegExp(`class="record" data-selected="true" id="skill-evidence-${key}"`));
  }
  const filtered = renderCurrent(records, { selected: "python", filter: "supported" });
  assert.doesNotMatch(filtered, /id="skill-evidence-sql"/);
  assert.match(filtered, /id="skill-evidence-python"/);
  for (const restoredInOverview of [true, false]) {
    const html = renderCurrent(records, { selected: "sql", restoredKey: JSON.stringify(["mixed", "b"]), restoredInOverview });
    assert.match(html, /<details class="statistics" open=""/);
    const cards = html.split('<section class="records"')[1];
    assert.equal(cards.match(/id="skill-evidence-sql"/g)?.length, 1);
    const reportHref = cards.match(/href="(\/reports\/mixed[^"]*)"/)[1];
    const origin = new URL(reportHref, "https://test.invalid").searchParams.get("from");
    const back = reportNavigation.reportBackLink(origin);
    assert.equal(new URL(back.href, "https://test.invalid").searchParams.get("action"), restoredInOverview ? "overview" : null);
  }
});
test("skill panorama lists assessed skills while leaving saved unsupported requirements in their report",()=>{
  const rows=[report("qa",[
    item("a","测试用例","unsupported"), item("b","接口测试","unsupported"), item("c","Python","supported"),
    item("d","pytest","supported"), item("e","Git","gap"),
  ],1)];
  const html=render({state:{...state,reports:rows,summaries:rows,total:1,hasMore:false}});
  assert.match(html, /aria-label="工程与协作"><div/);
  assert.match(html, /aria-label="编程语言"><div/);
  assert.doesNotMatch(html, /未评估技能（|查看依据：测试用例|查看依据：接口测试/);
  assert.match(html, /aria-label="查看依据：pytest"/);
  assert.equal(panorama.buildSkillPanorama(rows).skills.length, 5);
  assert.doesNotMatch(html, /skillIcon|skillDomain|已读取.*份报告|个技能 ·/);
});

test("comparison picker needs two current jobs even when an older report is visible", () => {
  const first = report("a", [item("x", "JS", "supported")], 1, { isLatestForJob: true });
  const previous = report("b", [item("y", "JavaScript", "gap")], 2, { isLatestForJob: false });
  const body = rows => render({ selected: "javascript",
    state: { ...state, reports: rows, summaries: rows, total: rows.length, hasMore: false } });
  const history = body([first, previous]);
  assert.doesNotMatch(history, /岗位技能对照/);
  assert.match(history, /也称 JS/);
  assert.match(history, /原报告技能名 · JS/);
  assert.equal(history.match(/id="skill-evidence-javascript"/g)?.length, 1);
  const current = body([first, { ...previous, isLatestForJob: true }]);
  assert.match(current, /<summary>岗位技能对照<\/summary>/);
  assert.doesNotMatch(current, /岗位技能对照.*1 项技能 · 2 条岗位要求/);
  assert.doesNotMatch(current, /任选两个/);
  assert.match(current, /2 项要求 · 2 个岗位/);
  assert.doesNotMatch(current, /当前涉及 2 个岗位/);
});

function renderCurrent(rows, options = {}) {
  return render({state:{...state,reports:rows,summaries:rows,total:rows.length,hasMore:false},...options});
}

test("untraceable support stays pending without borrowing a different skill's original", () => {
  const sql = citation({skill:"SQL", snippet:"SELECT channel FROM orders"});
  const stat = { ...item("stats","统计基础","supported"), finalScore:50.7, formulaVersion:"evidence-v5" };
  for (const evidenceList of [[], [sql], [{...sql,skill:""}], [citation({skill:"统计基础",snippet:" "})],
    [citation({skill:"统计基础",projectVersionId:"other"})], [citation({skill:"统计基础",provenance:"reference"})]]) {
    const html = renderCurrent([report("cur", [{...stat,evidenceList}], 1)], {selected:"统计基础",restoredInTable:true});
    assert.match(html, /本项支持度　待核对/);
    assert.doesNotMatch(html, /78%|SELECT channel FROM orders|原报告 · 材料里有依据/);
  }
});

test("same-skill aliases retain original citation ordinals and exclude unrelated or unavailable scores", () => {
  const js = {...item("req","JS","supported"), finalScore:52, formulaVersion:"evidence-v5"};
  const valid = report("current", [{...js, evidenceList:[
    citation({skill:"SQL",snippet:"unrelated SQL",citationId:"R1-E1"}),
    citation({skill:"JavaScript",snippet:"const active = true",citationId:"R1-E2"}),
  ]}], 1);
  const other = report("other", [{...js, finalScore:13, evidenceList:[]}], 1);
  const html = renderCurrent([valid,other], {selected:"javascript",restoredInTable:true});
  assert.match(html, /本项支持度　80%/);
  assert.match(html, /const active = true/);
  assert.match(html, /data-skill-sources="2"/);
  assert.match(html, /1 条待核对，未计入/);
  assert.doesNotMatch(html, /unrelated SQL|style="width:50%"/);
});

test("latest skills table separates diagnosis from support, and keeps the two detail sections collapsed", () => {
  const a = report("a", [item("a1", "JS", "partial"), item("a2", "Gantt", "supported")], 1);
  const b = report("b", [{ ...item("b1", "JavaScript", "supported"), evidenceList: [citation()] },
    { ...item("b2", "SQLite", "gap"), finalScore: 0, formulaVersion: "evidence-v5" }], 1);
  const history = report("old", [item("old1", "Rust", "gap")], 1, { isLatestForJob: false });
  const html = renderCurrent([a, history, b]);
  const table = html.split('<details class="comparison"')[0];
  assert.match(table, /目标岗位.*Job a · Job b/);
  assert.match(table, /技能体检总览.*待补材料<b>1 项.*待完善<b>1 项.*有依据<b>1 项/);
  assert.match(table, /优先补充 <b>SQLite<\/b>/);
  assert.equal([...table.matchAll(/scope="col"/g)].length, 4);
  assert.equal([...table.matchAll(/scope="row"/g)].length, 3);
  assert.match(table, /skill-table-sqlite.*?data-zero="true".*?>0%<\/span>/);
  assert.match(table, /skill-table-javascript.*?2 岗共同.*?未记录.*?待完善/);
  assert.match(table, /skill-table-gantt.*?有依据/);
  assert.doesNotMatch(table, /Rust|test_tasks.py|预计提升|能力评分|<aside|<g data-active/);
  assert.match(html, /<details class="comparison"><summary>岗位技能对照/);
  assert.match(html, /<details class="statistics"><summary>按原报告筛选<span>3 份报告 · 含历史记录/);
  assert.match(table, /<details><summary>怎么算的？<\/summary>.*先在岗位内平均，再按岗位平均/);
});

test("pending skills use the saved requirement and never fill a missing diagnosis with generic advice", () => {
  const generic = "补充与要求直接相关的材料。";
  const rows = [report("a", [
    { ...item("db", "SQL", "gap"), evidenceLevelGap: generic, requirementTitle: "按日期查询预约记录" },
    { ...item("api", "FastAPI", "claimed_only"), evidenceLevelGap: generic, requirementTitle: "验证重复预约请求" },
    { ...item("empty", "Redis", "gap"), evidenceLevelGap: generic, requirementTitle: "  " },
    { ...item("bare", "Git", "partial"), evidenceLevelGap: generic, requirementTitle: "Git" },
  ], 1)];
  const before = JSON.stringify(rows);
  const table = renderCurrent(rows).split("</table>")[0];
  assert.doesNotMatch(table, /补充与要求直接相关的材料|项目里还需补充例子/);
  assert.match(table, /#supplement-db".*?待补材料.*?按日期查询预约记录/);
  assert.doesNotMatch(table, /证据不足 · 按日期查询预约记录/);
  assert.match(table, /#supplement-api".*?简历提及 · 验证重复预约请求/);
  for (const skill of ["redis", "git"]) {
    const row = table.split("<tr ").find(value => value.includes("skill-table-" + skill + '"'));
    assert.match(row, /查看依据/);
    assert.doesNotMatch(row, /class="diagnosis"|#supplement-|＋补充/);
  }
  assert.equal(JSON.stringify(rows), before);
});

test("single supplement targets the exact requirement, multi-job choices return to that skill and report", () => {
  const a = report("a", [item("a1", "SQL", "partial"), item("a2", "Git", "gap")], 1);
  const b = report("b", [{ ...item("b1", "SQL", "claimed_only"), claimText:"熟悉 SQL", formulaVersion:"evidence-v6", finalScore: 13 }], 1);
  const first = renderCurrent([a,b]);
  assert.match(first, /优先补充 <b>SQL<\/b> · 2 个岗位的 2 条要求待完善/);
  assert.match(first, /选择要补充的 SQL 要求.*?选择岗位/);
  assert.match(first, /href="\/reports\/a\?from=[^"]+#supplement-a2"/);
  assert.doesNotMatch(first, /#supplement-(?:a1|b1)/);
  const restoredKey = JSON.stringify(["b", "b1"]);
  const second = renderCurrent([a,b], { selected:"sql", restoredInTable:true, restoredKey, filter:"supported" });
  const choices = second.match(/<div class="supplementChoices">(.*?)<\/div>/)[1];
  assert.match(choices, /Job a · Original requirement a1/);
  assert.match(choices, /aria-current="location".*?Original requirement b1/);
  assert.match(second, /本项支持度　20%/);
  assert.match(second, /材料依据.*?Job b · .*?原报告 · 简历提过/);
  const links = [...choices.matchAll(/href="([^"]+)"/g)].map(match => new URL(match[1], "https://test.invalid"));
  assert.deepEqual(links.map(url => url.hash), ["#supplement-a1", "#supplement-b1"]);
  for (const url of links) {
    const from = url.searchParams.get("from");
    const {href, label} = reportNavigation.reportBackLink(from);
    assert.equal(href, from);
    assert.equal(label, "技能全景");
    assert.match(href, /skill=sql&action=table&filter=supported/);
    assert.equal(new URL(href,"https://test.invalid").searchParams.get("report"),url.pathname.split("/").at(-1));
  }
});

test("return from a comparison restores the actual two jobs and the exact requirement, never arbitrary destinations", () => {
  const rows = ["a","b","c"].map(id => report(id, [item("r" + id,"Python","supported")],1));
  const comparisonOrigin = "/skills?action=map&left=c&report=a&requirement=ra&right=a";
  const html = renderCurrent(rows, {comparisonOrigin});
  const comparison = html.split('<details class="comparison" open="">')[1].split('<details class="statistics"')[0];
  assert.match(comparison, /岗位技能对照.*1 项技能 · 2 条岗位要求/);
  assert.match(comparison, /<option value="job-c" selected=""/);
  assert.match(comparison, /<option value="job-a" selected=""/);
  assert.match(comparison, /\/reports\/c\?from=[^"]+#requirement-rc/);
  assert.match(comparison, /aria-current="location".*?Original requirement ra/);
  assert.doesNotMatch(comparison, /\/reports\/b/);
  for (const path of ["action=map&left=a&report=b&requirement=r7", "action=map&left=a&report=a&requirement=r7&right=//bad",
    "action=table&report=//outside&skill=sql&requirement=r1", "action=table&report=a&skill=sql&requirement=//outside"]) {
    assert.equal(reportNavigation.skillEvidenceReturnHref(new URLSearchParams(path)),null);
  }
});

test("native row button opens evidence independently of the supplement link, browser Back and report return agree", t => {
  const rows = [report("a",[item("a1","Redis","gap")],1,{candidateId:"owner"})];
  const previous = globalThis.window;
  let origin, selected, opened = 0;
  globalThis.window = { scrollY: 199, history: {state: {preserved:true}, replaceState(state,title,value){
    assert.equal(state, this.state); origin = value;
  }}};
  t.after(() => { if (previous) globalThis.window = previous; else delete globalThis.window; });
  const hooks = {
    useState: initial => [typeof initial === "function" ? initial() : initial, () => {}],
    useRef: current => ({current}), useEffect() {}, useMemo: fn => fn(),
  };
  const view = loadPanorama({react:hooks}).SkillPanoramaView({...props, state:{...state, summaries:rows,reports:rows},
    onSelect(key){ selected=key; }});
  function find(node, match) {
    if (!React.isValidElement(node)) return;
    if (match(node)) return node;
    for (const child of React.Children.toArray(node.props.children)) {
      const result = find(child, match);
      if (result) return result;
    }
  }
  find(view,node=>node.type==="dialog").props.ref.current={showModal(){ opened++; }};
  const table = find(view,node=>node.type===modules["./SkillPanoramaTable"].default);
  const markup = table.type(table.props);
  const row = find(markup,node=>node.props.id==="skill-table-redis");
  assert.equal(row.type, "button");
  assert.equal(row.props["aria-controls"], "skill-evidence-drawer");
  row.props.onClick();
  assert.equal(selected, "redis"); assert.equal(opened, 1);
  const supplement = find(markup,node=>node.props.className==="skillJump");
  assert.equal(find(markup,node=>node.props.className==="priority").type, "p");
  assert.match(supplement.props.href, /#supplement-a1$/);
  const tableHtml = renderToStaticMarkup(markup);
  assert.equal(tableHtml.match(/#supplement-a1"/g)?.length, 1);
  assert.equal(tableHtml.match(/aria-haspopup="dialog"/g)?.length, 1);
  const drawer = renderCurrent(rows, { selected: "redis", restoredInTable: true }).split("<dialog")[1];
  assert.doesNotMatch(drawer, /按岗位查看记录|选择要补充的要求/);
  assert.equal(drawer.match(/#supplement-a1"/g)?.length, 1);
  assert.match(drawer, /补充 Redis 材料/);
  supplement.props.onNavigate();
  const from = new URL(supplement.props.href,"https://test.invalid").searchParams.get("from");
  assert.equal(origin, reportNavigation.reportBackLink(from).href);
  assert.equal(origin, "/skills?report=a&requirement=a1&skill=redis&action=table");
});
