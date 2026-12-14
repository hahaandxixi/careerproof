import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as panorama from "../src/lib/skill-panorama.ts";
import * as reportNavigation from "../src/lib/report-navigation.ts";
import * as presentation from "../src/lib/demo-display-identity.js";
import { safeReturnPath, roleReturnPath } from "../src/lib/auth-return.ts";
import * as apiClient from "../src/lib/api/client.ts";
import { practiceBridge } from "./practice-bridge-modules.mjs";
import { evidenceModules } from "./skill-evidence-modules.mjs";
const require = createRequire(import.meta.url), React = require("react"), { renderToStaticMarkup } = require("react-dom/server"), { transform } = require("sucrase");
let auth = { user: { id: "owner", role: "student" }, status: "authenticated" };
const source = readFileSync(new URL("../src/components/SkillPanorama.tsx", import.meta.url), "utf8");
const modules = {
  react: React, "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": { __esModule: true, default: ({ children, ...props }) => {
    delete props.prefetch;
    return React.createElement("a", props, children);
  } },
  "next/navigation": { useSearchParams: () => new URLSearchParams() }, ...evidenceModules, "@/lib/practice-bridge": practiceBridge, "@/lib/report-navigation": reportNavigation,
  "@/lib/api/client": { api: {}, errorMessage: e => e.message },
  "@/lib/demo-display-identity.js": presentation, "@/lib/skill-panorama": panorama,
  "./EvidenceSnippet": { __esModule: true, default: ({ evidence, theme }) => React.createElement("code", { className: theme }, evidence.snippet) },
  "./SourceIdentity": { __esModule: true, default: ({ source, materials }) => React.createElement("span", null, evidenceModules["@/lib/source-label"].sourceLabel(source, materials)) },
  "./SkillOverviewRadar": { __esModule: true, default: () => React.createElement("div", { "aria-label": "技能记录概览" }), SkillRecordScope: () => React.createElement("summary", null, "统计范围") },
  "./AuthProvider": { useAuth: () => auth }, "./AccessGate": { __esModule: true, default: ({ children }) => children },
  "./SkillPanorama.module.css": { __esModule: true, default: new Proxy({}, { get: (_, key) => key }) },
};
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
    useRef: current => memo(() => ({ current }), []), useMemo: memo, useEffect: effect, useLayoutEffect: effect,
  };
  const { SkillPanoramaWorkspace } = loadPanorama({ react: hooks, "@/lib/api/client": client });
  const originalWindow = globalThis.window;
  globalThis.window = { matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) };
  t.after(() => {
    for (const cleanup of cleanups) cleanup?.();
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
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

test("sparse overview presents each saved status count in the active material distribution", () => {
  const html = render();
  assert.match(html, /编程语言/); assert.doesNotMatch(html, /数据与存储|<progress|熟练度：|综合评分|岗位技能雷达/);
  assert.match(html, /技能记录概览/);
  assert.match(html, /class="supportBox"/);
  assert.match(html, /aria-label="材料待补充 1\/2 条 · 规则暂未支持 1\/2 条"/);
  assert.match(html, /data-status="gap"><\/i>材料待补充 <strong>1<\/strong> 条/);
  assert.match(html, /data-status="unsupported"><\/i>规则暂未支持 <strong>1<\/strong> 条/);
  assert.doesNotMatch(html, /data-status="supported"><\/i><strong>|摘要未加载|演示数据说明/); assert.match(html, /再加载最多 12 份报告/);
});
test("a single skill keeps the original version and lets the reader select history beside the bar", () => {
  const html = render({ selected: "python" });
  assert.match(html, /aria-haspopup="dialog"/);
  assert.match(html, /<dialog id="skill-evidence-drawer"/);
  assert.match(html, /Original requirement a/);
  assert.match(html, /class="inlineRecords"/);
  assert.doesNotMatch(html, /class="picker"/);
  assert.equal((html.match(/class="recordButton"/g) ?? []).length, 2);
  assert.match(html, /aria-pressed="true">条形图/);
  assert.match(html, /disabled="" title="至少需要 3 项技能" aria-pressed="false">雷达图/);
  assert.equal((html.match(/href="\/reports\//g) ?? []).length, 1);
  assert.doesNotMatch(html, /该岗位最新报告/);
});
test("selected skill presents only the active saved record source, with its exact report link", () => {
  const python = report("p", [{...item("a","Python","supported"),evidenceList:[{citationId:"p",filePath:"python.py",lineStart:3,lineEnd:4,snippet:"python source"}]}], 1);
  const sql = report("s", [{...item("b","SQL","gap"),evidenceList:[]}], 2);
  const current = { ...state, reports:[python,sql], summaries:[python,sql], total:2,hasMore:false };
  const pythonHtml=render({selected:"python",state:current});
  assert.match(pythonHtml,/python\.py/);assert.doesNotMatch(pythonHtml,/python source|<code|<pre/);assert.match(pythonHtml,/\/reports\/p\?from=[^\"]+#requirement-a/);
  const sqlHtml=render({selected:"sql",state:current});
  assert.doesNotMatch(sqlHtml,/python source|python\.py/);assert.match(sqlHtml,/暂无此项要求的可定位引用/);assert.match(sqlHtml,/\/reports\/s\?from=[^\"]+#requirement-b/);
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

test("the same verified excerpt retains both source IDs and separate material targets at original ordinals", () => {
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
  assert.match(html, /5 条引用 · 4 段材料/);
  assert.equal((html.match(/<details class="excerpt" open=""/g) ?? []).length, 1);
  assert.doesNotMatch(html, /<code|<pre|def test_tasks|assert x|six lines|first note|second note/);
  assert.match(html, /class="excerpt" open=""><summary>.*?src\/test_tasks\.py.*?第 4–6 行/);
  assert.equal((html.match(/class="excerpt"/g) ?? []).length, 4);
  assert.match(html, /案例说明\.txt.*?2 次引用/);
  assert.equal((html.match(/作品说明\.txt/g) ?? []).length, 2);
  assert.match(html, /第 3–11 行.*?第 10–12 行/);
  assert.equal((html.match(/部分引用只保留了局部信息/g) ?? []).length, 1);
  assert.equal((html.match(/aria-describedby="skill-evidence-limits"/g) ?? []).length, 3);
  assert.deepEqual([...html.matchAll(/data-source-id="([^"]+)"/g)].map(match => match[1]), sources.map(source => source.sourceId));
  assert.match(html, /查看原文 · 引用 2 · R2-E2.*来源尾号 32cb92.*查看原文 · 引用 3 · R2-E2.*来源尾号 943b8d/);
  const links = [...html.matchAll(/class="sourceLink"[^>]* href="([^"]+)"/g)];
  assert.deepEqual(links.map(link => new URL(link[1], "https://test.invalid").hash),
    sources.map((_, index) => "#report-materials/tests/" + (index + 1)));
  for (const [index, [, href]] of links.entries()) {
    const url = new URL(href, "https://test.invalid");
    assert.equal(url.pathname, "/reports/saved");
    assert.equal(reportNavigation.reportBackLink(url.searchParams.get("from")).href,
      "/skills?report=saved&requirement=tests&skill=pytest&filter=supported&source=" + (index + 1));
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
    assert.match(html, /2 条引用 · 2 段材料/, JSON.stringify(changed));
    assert.doesNotMatch(html, /#citation-R2-E1/);
    assert.deepEqual(html.match(/#report-materials\/tests\/\d+/g), ["#report-materials/tests/1", "#report-materials/tests/2"]);
    if (changed.projectVersionId) assert.match(html, /同名项目 · 第 1 版.*?同名项目 · 第 2 版/s);
  }
  for (const missing of [{ projectVersionId: null }, { projectFileId: null }, { contentHash: "" }]) {
    const html = renderSources([citation(missing), citation(missing)]);
    assert.match(html, /2 条引用 · 2 段材料/, JSON.stringify(missing));
    if (!("contentHash" in missing)) {
      assert.doesNotMatch(html, /#citation-|\/portfolio|查看原文/);
      assert.deepEqual(html.match(/#report-materials\/tests\/\d+">查看摘录/g),
        ['#report-materials/tests/1">查看摘录', '#report-materials/tests/2">查看摘录']);
    }
  }
});

test("collisions outside the selected skill or the readable scope cannot open a different source", () => {
  const items = [
    { ...item("data", "SQL", "gap"), evidenceList: [citation({ snippet: "hidden SQL" })] },
    { ...item("tests", "pytest", "supported"), evidenceList: [citation()] },
  ];
  const otherSkill = renderSources([], { items });
  const restricted = renderSources([citation({ projectVersionId: "foreign", snippet: "hidden SQL" }), citation()]);
  for (const [index, html] of [otherSkill, restricted].entries()) {
    assert.doesNotMatch(html, /hidden SQL|#citation-R2-E1/);
    assert.deepEqual(html.match(/#report-materials\/tests\/\d+/g), ["#report-materials/tests/" + (index + 1)]);
  }
  const separate = renderSources([citation(), citation({ sourceId: "different", citationId: "R2-E3" })]);
  assert.match(separate, /2 条引用 · 1 段材料/);
  assert.match(separate, /#report-materials\/tests\/1.*R2-E1.*#report-materials\/tests\/2.*R2-E3/);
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
  assert.match(html, /4 条引用 · 2 段可读材料/);
  assert.match(html, /不在本报告材料范围/);
  assert.match(html, /来源暂不可读/);
  assert.match(html, /第三方参考，不计评级/);
  assert.match(html, /class="excerpt" open=""><summary>[^]*?我的项目 · 第 1 版/);
  assert.equal((html.match(/class="sourceLink"/g) ?? []).length, 2);
});

test("one notice covers a reference-only group, while mixed material keeps its per-excerpt limits", () => {
  const refs = Array.from({ length: 7 }, (_, i) => citation({ provenance: "reference", lineStart: i + 1, lineEnd: i + 1 }));
  const all = renderSources(refs);
  assert.match(all, /7 条引用 · 7 段材料.*?以下材料均为第三方参考，不计评级。.*?class="excerpt"/);
  assert.equal((all.match(/第三方参考，不计评级/g) ?? []).length, 1);
  const mixed = renderSources([citation(), ...refs.slice(0, 2)]);
  assert.doesNotMatch(mixed, /以下材料均为/);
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
  const active = html => [...html.matchAll(/<details class="excerpt" open="">(.*?)<\/details>/g)]
    .map(match => [...match[1].matchAll(/data-skill-sources="([^"]+)"/g)].map(link => link[1]).join(" "));
  assert.deepEqual(active(read()), ["2 3 6"]);
  assert.deepEqual(active(read(1)), []);
  assert.deepEqual(active(read(88)), []);
  assert.deepEqual(active(read(3)), ["2 3 6"]);
  assert.deepEqual(active(read(4)), ["4"]);
  assert.deepEqual(active(read(5)), ["5"]);
  assert.deepEqual(active(read(6)), ["2 3 6"]);
  assert.deepEqual(active(read(5, JSON.stringify(["saved", "other"]))), []);
  assert.deepEqual(active(read(5, JSON.stringify(["another", "tests"]))), []);
  assert.match(read(5), /data-skill-sources="5"[^>]*#report-materials\/tests\/5"/);
  assert.match(read(6), /data-skill-sources="6"[^>]*#report-materials\/tests\/6"/);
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
    useRef: current => ({ current }), useEffect(fn) { effects.push(fn); }, useLayoutEffect() {}, useMemo: fn => fn(),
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
    closest: () => ({ querySelector: () => ({ focus: options => calls.push(["card", options.preventScroll]) }) }),
    focus: options => calls.push(["evidence", options.preventScroll]),
    getBoundingClientRect: () => ({ top: 220, bottom: 256 }),
  };
  const fake = {
    getComputedStyle: () => ({ visibility: "hidden" }),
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
  const context = find(dialog, node => node.props.context);
  const body = context.type(context.props);
  const link = find(body, node => node.props["data-skill-sources"] === "3");
  assert.match(link.props.href, /#report-materials\/tests\/3$/);
  link.props.onNavigate();
  const back = reportNavigation.reportBackLink(new URL(link.props.href, "https://test.invalid").searchParams.get("from"));
  assert.equal(back.href, "/skills?report=saved&requirement=tests&skill=python&pages=2&source=3");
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
  assert.equal(SkillPanoramaWorkspace({ ownerId: "owner", restore: back.href.replace("source=3", "source=2") }).props.restoringPages, false);
  const waiting = find(SkillPanoramaView(resume), node => node.type === "dialog");
  waiting.props.ref.current = { showModal() { assert.fail("do not focus until previous page count is restored"); } };
  effects.at(-1)();
  const restored = SkillPanoramaView({ ...resume, state: current.state, restoringPages: false });
  const returned = find(restored, node => node.type === "dialog");
  returned.props.ref.current = {
    showModal() { calls.push("open"); },
    querySelector(selector) {
      assert.equal(selector, '[data-skill-sources~="3"]');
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
  assert.ok(!otherDialog);
  effects.at(-1)();
  assert.deepEqual(calls, []);
  assert.ok(!find(otherView, node => node.props.id === "skill-evidence-python"));
});

test("an older skill return never offers another report with the same requirement while loading or missing", () => {
  const row = report("new", [item("same", "Python", "supported")], 2);
  for (const restoringPages of [true, false]) {
    const html = render({ selected: "python", restoredKey: JSON.stringify(["old", "same"]), restoringPages,
      state: { ...state, reports: [row], summaries: [row], hasMore: restoringPages } });
    assert.doesNotMatch(html, /id="skill-practice"|id="skill-evidence-python"|\/interview\?/);
    assert.match(html, restoringPages ? /正在查找原报告/ : /未在已读取的报告中找到原记录/);
  }
});

test("restoring the second page and an older same-name job keeps source links scoped to that report, filter and overview", () => {
  const rows = Array.from({ length: 13 }, (_, index) =>
    report("r" + index, [{ ...item("req" + index, "pytest", "supported"),
      evidenceList: [citation({ sourceId: "original-" + index })] }], 1, { jobTitle: "同名岗位", jobId: "job-" + (index % 2) }));
  rows[12].items.push(item("a", "Python", "supported"), item("b", "SQL", "supported"));
  const html = render({ state: { ...state, reports: rows, summaries: rows, total: 13, hasMore: false },
    singleColumn: true, restoredInOverview: true, selected: "pytest", filter: "supported", restoredKey: JSON.stringify(["r12", "req12"]) });
  assert.equal((html.match(/class="sourceLink"/g) ?? []).length, 1);
  const href = html.match(/data-source-id="original-12" href="([^"]+)"/)[1];
  const url = new URL(href, "https://test.invalid");
  assert.equal(url.pathname, "/reports/r12");
  assert.equal(reportNavigation.reportBackLink(url.searchParams.get("from")).href,
    "/skills?report=r12&requirement=req12&skill=pytest&action=overview&filter=supported&pages=2&source=1");
});
test("summary-only records wait for a request and keep the bound material and practice link while loading or retrying", () => {
  const summary = report("saved", [item("req", "Redis", "claimed_only")], 2, { candidateId: "owner" });
  const current = { ...state, reports: [summary], summaries: [summary], total: 1, hasMore: false };
  const renderSummary = updates => render({ selected: "redis", filter: "claimed_only", state: { ...current, ...updates },
    onLoadReport() { assert.fail("no request during summary rendering"); } });
  const first = renderSummary({});
  assert.match(first, /查看材料依据/);
  assert.match(first, /Fixed material · 第 2 版/);
  assert.doesNotMatch(first, /暂无此项要求|data-source-id=|#requirement-|原报告引用/);
  const href = first.match(/href="(\/interview\?[^"]+)"/)[1].replaceAll("&amp;", "&");
  assert.deepEqual(practiceBridge.readPracticeEntry(new URL(href, "https://test.invalid").searchParams), {
    jobId: "job-saved", reportId: "saved", requirementId: "req", from: "/skills?report=saved&requirement=req&skill=redis&filter=claimed_only",
  });
  assert.match(renderSummary({ loadingReportId: "saved" }), /disabled="">正在读取…/);
  assert.match(renderSummary({ failures: { saved: "详情读取失败" } }), /重试读取依据/);
  const detailed = { ...summary, items: [{ ...summary.items[0], evidenceList: [] }] };
  const ready = renderSummary({ reports: [detailed] });
  assert.match(ready, /暂无此项要求的可定位引用，目前仅见简历声明/);
  assert.doesNotMatch(ready, /查看材料依据/);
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
  const html = render({ selected: "python", state: { ...state, reports: [older, newer, other], summaries: [older, newer, other], total: 3, hasMore: false } });
  assert.equal((html.match(/<h3>Same job · 岗位 [12]<\/h3>/g) ?? []).length, 2);
  assert.equal((html.match(/class="recordButton"/g) ?? []).length, 3);
  assert.match(html, /选择记录/);
  assert.match(html, /2 个岗位/);
  assert.equal((html.match(/href="\/reports\//g) ?? []).length, 1);
  assert.doesNotMatch(html, /该岗位最新报告/);
});
test("status filter keeps skills with a matching record and shows hit count against the full history", () => {
  const supported = report("s", [item("a", "Python", "supported")], 1, { jobId: "job-s" });
  const claimed = report("c", [item("b", "Python", "claimed_only")], 2, { jobId: "job-c" });
  const filtered = render({ selected: "python", filter: "claimed_only", state: { ...state, reports: [supported, claimed], summaries: [supported, claimed], total: 2, hasMore: false } });
  assert.match(filtered, /仅简历声明 <span>1/);
  assert.doesNotMatch(filtered, /命中 1 条/);
  assert.match(filtered, /aria-label="有证据支持 1\/2 条 · 仅简历声明 1\/2 条"/);
  assert.doesNotMatch(filtered, /Original requirement a/);
  assert.match(filtered, /Original requirement b/);
  const none = render({ selected: "python", filter: "gap", state: { ...state, reports: [supported, claimed], summaries: [supported, claimed], total: 2, hasMore: false } });
  assert.match(none, /当前筛选没有匹配的要求记录/);
});
test("unclassified requirements retain original unknown state, never invent a skill label", () => {
  const html = render({ selected: "" });
  assert.match(html, /未标注技能的要求/); assert.match(html, /Original requirement b/); assert.match(html, /原始状态：custom_state/); assert.match(html, /状态未知 \/ 未评估/);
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
  assert.match(mixed, /aria-label="有证据支持 1\/6 条 · 仅简历声明 2\/6 条 · 材料待补充 1\/6 条 · 规则暂未支持 1\/6 条 · 状态未知 \/ 未评估 1\/6 条"/);

  const gapOnly = render({ state: stateFor(["gap"]) });
  assert.match(gapOnly, /class="strip" role="img" aria-label="材料待补充 1\/1 条"/);
  assert.match(gapOnly, /<i class="metricDot" data-status="gap"><\/i>材料待补充 <strong>1<\/strong> 条/);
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
  assert.match(recovered, /已读取报告中暂无技能或要求记录/);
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
  assert.equal(roleReturnPath("/skills", "admin"), "/jobs"); assert.equal(roleReturnPath("/skills", "enterprise"), "/jobs/mine");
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

  // Explicitly exercise the legacy list cache even when the same client also
  // exports the independently fetched panorama summaries.
  const { commit, settle } = mountWorkspace(t, {
    ...apiClient, api: { listReports: apiClient.api.listReports, getReport: apiClient.api.getReport },
  });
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

test("the integrated panorama client reads one summary per page, re-reads on refresh and defers evidence", async t => {
  const size = panorama.PANORAMA_PAGE_SIZE;
  const rows = Array.from({ length: size + 1 }, (_, index) => ({
    ...report("r" + index, [{ ...item("same", "Python", "supported"), confirmationStatus: "pending" }], index + 1),
    candidateId: "owner", reviewRevision: 2, evidenceContextVersion: "source-context-v2",
  }));
  const requests = [];
  apiClient.setApiSessionUser("owner");
  t.after(() => { apiClient.setApiSessionUser(null); apiClient.clearReadCache(); });
  t.mock.method(globalThis, "fetch", async url => {
    const { pathname, searchParams } = new URL(url, "https://test.invalid");
    const path = pathname.replace("/backend/api/v1/match-reports/", "");
    let data;
    if (path === "skill-panorama/summary") {
      const page = Number(searchParams.get("page"));
      assert.equal(Number(searchParams.get("pageSize")), size);
      requests.push(page);
      data = { page, pageSize: size, total: rows.length, items: rows.slice((page - 1) * size, page * size) };
    } else {
      assert.equal(path, "r12");
      assert.equal(searchParams.get("scope"), "product");
      requests.push(path);
      data = { ...rows[12], items: [{ ...rows[12].items[0], evidenceList: [] }] };
    }
    return Response.json({ code: 0, message: "success", data, requestId: "summary-check" });
  });
  const { settle } = mountWorkspace(t, apiClient);
  const first = await settle();
  assert.equal(first.state.listError, "");
  assert.deepEqual(requests, [1]);
  assert.equal(first.state.reports.length, 12);
  first.loadMore();
  const second = await settle();
  assert.deepEqual(requests, [1, 2]);
  assert.equal(second.state.reports.length, 13);
  const old = panorama.buildSkillPanorama(second.state.reports).skills[0].contexts[12];
  second.onLoadReport(old);
  const opened = await settle();
  assert.deepEqual(opened.state.reports[12].items[0].evidenceList, []);
  assert.deepEqual(requests, [1, 2, "r12"]);
  opened.refresh();
  const next = await settle();
  assert.equal(next.state.reports.length, 12);
  assert.deepEqual(requests, [1, 2, "r12", 1]);
});

test("rereading keeps the filter and waits for a matching detail before selecting a skill", async t => {
  const h = await rereadWorkspace(t, [
    report("later", [item("sql", "SQL", "gap"), item("git", "Git", "gap")], 2),
    report("first", [item("python", "Python", "supported")], 2),
    report("last", [item("pytest", "pytest", "gap")], 2),
  ]);
  const first = await h.arrive("first");
  assert.equal(first.selected, null, "the first detail does not match the retained gap filter");
  assert.match(render(first), /当前筛选没有匹配的要求记录/);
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
  assert.match(render(first), /aria-pressed="false">其中 <strong>1<\/strong> 条未标注技能/);
  const manual = h.choose("");
  assert.match(render(manual), /aria-pressed="true">其中 <strong>1<\/strong> 条未标注技能/);
  const last = await h.arrive("named");
  assert.equal(last.selected, "");
  assert.match(render(last), /Original requirement blank/);
});

test("rereading with no matching records finishes without a selection", async t => {
  const h = await rereadWorkspace(t, [report("only", [item("python", "Python", "supported")], 2)]);
  const last = await h.arrive("only");
  assert.equal(last.state.busy, false);
  assert.equal(last.selected, null);
  assert.match(render(last), /当前筛选没有匹配的要求记录/);
});


test("two requirements from one report stay together and show separate review counts", () => {
  const records = [report("sql", [
    { ...item("query", "SQL", "supported"), confirmationStatus: "rejected" },
    { ...item("index", "SQL", "supported"), confirmationStatus: "corrected" },
  ], 1)];
  const html = render({ selected: "sql", state: { ...state, reports: records, summaries: records } });
  assert.match(html, /选择记录/);
  assert.match(html, /需复核 2 条/);
  assert.match(html, /原报告 · 有证据支持/);
  assert.match(html, /\/reports\/sql\?from=[^\"]+#requirement-query/);
  assert.match(html, /Original requirement index/);
  assert.doesNotMatch(html, /\/reports\/sql\?from=[^\"]+#requirement-index/);
  assert.doesNotMatch(html, /该岗位其他/);
});

test("record selection and evidence use separate dialogs and retain the active report and requirement for practice", () => {
  const rows = [...reports, report("others", [item("b", "SQL", "gap"), item("c", "Git", "supported")], 1)];
  const html = render({ selected: "python", state: { ...state, reports: rows, summaries: rows } });
  assert.equal((html.match(/class="picker"/g) ?? []).length, 1);
  assert.doesNotMatch(html, /class="inlineRecords"/);
  assert.match(html, /class="pickButton" aria-haspopup="dialog"/);
  assert.match(html, /class="cardEvidence" aria-haspopup="dialog" aria-controls="skill-evidence-drawer" id="skill-evidence-python" aria-label="查看依据：Python"/i);
  assert.doesNotMatch(html, /aria-pressed="(?:true|false)" aria-haspopup="dialog"/);
  const practice = html.match(/id="skill-practice"[^>]*href="([^"]+)"/)?.[1];
  const parsed = new URL(practice.replaceAll("&amp;", "&"), "https://test.invalid");
  assert.equal(parsed.pathname,"/interview");
  assert.equal(parsed.searchParams.get("job"), "job-old");
  assert.equal(parsed.searchParams.get("from"), "/skills?report=old&requirement=a&skill=python");
});

test("the selection keeps a single visible evidence action regardless of layout or history", () => {
  const records = [report("mixed", [
    item("a", "Python", "supported"), item("b", "SQL", "gap"), item("c", "Git", "supported"),
  ], 1)];
  const current = { ...state, reports: records, summaries: records, total: 1, hasMore: false };
  for (const key of ["sql", "python"]) {
    const html = render({ state: current, selected: key });
    assert.equal((html.match(/class="cardEvidence"/g) ?? []).length, 1);
    assert.ok(html.includes('id="skill-evidence-'+key+'"'));
  }
  const filtered = render({ state: current, selected: "sql", filter: "supported" });
  assert.ok(!filtered.includes("skill-evidence-sql"));
  const restore = { state: current, selected: "sql", restoredKey: JSON.stringify(["mixed", "b"]) };
  for (const restoredInOverview of [true, false]) {
    const html = render({ ...restore, restoredInOverview });
    assert.ok(html.includes('id="skill-evidence-sql"'));
    const reportHref = html.match(/href="(\/reports\/mixed[^"]*)"/)[1];
    const back = reportNavigation.reportBackLink(new URL(reportHref, "https://test.invalid").searchParams.get("from"));
    assert.equal(new URL(back.href, "https://test.invalid").searchParams.get("action"), restoredInOverview ? "overview" : null);
  }
});

test("skill panorama lists assessed skills while leaving saved unsupported requirements in their report",()=>{
  const rows=[report("qa",[
    item("a","测试用例","unsupported"), item("b","接口测试","unsupported"), item("c","Python","supported"),
    item("d","pytest","supported"), item("e","Git","gap"),
  ],1)];
  const html=render({state:{...state,reports:rows,summaries:rows,total:1,hasMore:false},selected:"pytest"});
  assert.match(html, /<span>工程与协作<\/span>/);
  assert.match(render({state:{...state,reports:rows,summaries:rows,total:1,hasMore:false},selected:"python"}), /<span>编程语言<\/span>/);
  assert.doesNotMatch(html, /未评估技能（|查看依据：测试用例|查看依据：接口测试/);
  assert.match(html, /aria-label="查看依据：pytest"/);
  assert.match(html, /另有 2 条未评估，未入图/);
  assert.match(html, /全部 <span>3<\/span>/);
  assert.equal(panorama.buildSkillPanorama(rows).skills.length, 5);
  assert.doesNotMatch(html, /skillIcon|skillDomain|个技能 ·/);
  assert.doesNotMatch(html, />[^<>]*已读取[^<>]*份报告/);
  assert.equal((html.match(/已统计 1 \/ 1 份报告/g) ?? []).length, 1);
  assert.doesNotMatch(html, /class="statusKeys"/, "report-only rows cannot inflate the visible counts");
});
