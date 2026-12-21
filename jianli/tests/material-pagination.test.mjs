// 材料列表轻量分页与筛选回归：先筛选再分页、筛选回第一页、历史版本不计入
// 分页总数、数量减少后页码回落有效页。沿用 sucrase 转译加载真实 page.tsx，
// 用可重放的 useState 单元驱动真实 ListPagination 的翻页按钮。
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import * as listPagination from "../src/lib/list-pagination.js";
import * as jobReturn from "../src/lib/job-return.js";
import * as matchingFunnel from "../src/lib/matching-funnel.ts";
import * as upload from "../src/lib/portfolio-upload.ts";
import * as contract from "../src/lib/material-upload.ts";
import * as apiClient from "../src/lib/api/client.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { transform } = require("sucrase");
const runtime = require("react/jsx-runtime");

// Compile the real ListPagination (tsx) so pagination assertions hit production code.
const paginationModule = { exports: {} };
new Function("require", "module", "exports",
  transform(readFileSync(new URL("../src/components/ListPagination.tsx", import.meta.url), "utf8"),
    { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code
)(id => (id === "@/lib/list-pagination.js" ? listPagination : id === "react/jsx-runtime" ? runtime : assert.fail(id)), paginationModule, paginationModule.exports);

const version = (id, number, createdAt) => ({
  id, versionNumber: number, originalFilename: `${id}.zip`, sizeBytes: 1024, createdAt,
  status: "completed", taskId: null, progress: 100, currentStep: null, errorMessage: null,
});

function workspace(client, seeded = {}) {
  const data = { resumes: [], projects: [] };
  const cells = [];
  for (const [index, value] of Object.entries(seeded)) cells[Number(index)] = { value };
  const effects = [];
  const listReads = [];
  let cursor = 0;
  let needsRender = false;
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const hooks = {
    Suspense: props => props.children,
    useState(initialValue) {
      const cell = cells[cursor++] ??= { value: initialValue };
      return [cell.value, next => {
        const value = typeof next === "function" ? next(cell.value) : next;
        if (!Object.is(cell.value, value)) {
          cell.value = value;
          needsRender = true;
        }
      }];
    },
    useRef(value) { const i = cursor++; return cells[i] ??= { current: value }; },
    useMemo(fn, deps) { const i = cursor++; if (!cells[i] || !same(cells[i].deps, deps)) cells[i] = { deps, value: fn() }; return cells[i].value; },
    useCallback(fn, deps) { const i = cursor++; if (!cells[i] || !same(cells[i].deps, deps)) cells[i] = { deps, value: fn }; return cells[i].value; },
    useEffect(fn, deps) { const i = cursor++; if (!cells[i] || !same(cells[i].deps, deps)) { const cleanup = cells[i]?.cleanup; cells[i] = { deps }; effects.push(() => { cleanup?.(); cells[i].cleanup = fn(); }); } },
  };
  const materialClient = client ?? {
    clearReadCache() {},
    errorMessage: String,
    api: {
      listResumes: async () => data.resumes,
      listProjects: async () => data.projects,
    },
  };
  const trackRead = promise => {
    listReads.push(promise);
    return promise;
  };
  const modules = {
    "@/components/OverflowMenu": { __esModule: true, default: () => null },
    "@/lib/demo-display-identity.js": demoPresentation,
    "./material-cards.module.css": { __esModule: true, default: { cards: "cards", group: "group", history: "history" } },
    react: hooks,
    "react/jsx-runtime": runtime,
    "next/link": { __esModule: true, default: props => runtime.jsx("a", props) },
    "next/navigation": { useSearchParams: () => new URLSearchParams() },
    "@/lib/job-return": jobReturn, "@/lib/job-return.js": jobReturn,
    "@/lib/matching-funnel": matchingFunnel,
    "@/components/PortfolioJobReturnBanner": { __esModule: true, default: () => null },
    "@/components/GrowthUploadReturn": { __esModule: true, default: () => null },
    "@/components/ReportUploadReturn": { __esModule: true, default: () => null },
    "@/components/MaterialUploadIntent": { __esModule: true, default: () => null },
    "@/components/WorkbenchTabs": { __esModule: true, default: () => null },
    "@/components/ListPagination": { __esModule: true, default: paginationModule.exports.default },
    "@/components/MaterialFileDropzone": { __esModule: true, default: () => null },
    "@/components/LoginLink": { __esModule: true, default: () => null },
    "@/components/AuthProvider": { useAuth: () => ({}) },
    "@/components/AccessGate": { ErrorNotice: () => null },
    "@/lib/portfolio-upload": upload,
    "@/lib/material-upload": contract,
    "@/lib/api/client": {
      ...materialClient,
      api: {
        ...materialClient.api,
        listResumes: (...args) => trackRead(materialClient.api.listResumes(...args)),
        listProjects: (...args) => trackRead(materialClient.api.listProjects(...args)),
      },
    },
  };
  const source = readFileSync(new URL("../src/app/portfolio/page.tsx", import.meta.url), "utf8");
  const mod = { exports: {} };
  new Function("require", "module", "exports",
    transform(`${source}\nexport { PortfolioWorkspace };`, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code
  )(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
  const render = () => { cursor = 0; return mod.exports.PortfolioWorkspace({ userId: "owner" }); };
  const settle = async () => {
    let tree;
    do {
      needsRender = false;
      tree = render();
      while (effects.length) effects.shift()();
      if (listReads.length) {
        await Promise.all(listReads.splice(0));
        // Let refresh and polling continuations finish without advancing the fake clock.
        await nextTurn();
      }
    } while (needsRender || listReads.length);
    return tree;
  };
  const unmount = () => { for (const cell of cells) cell?.cleanup?.(); };
  return { data, render, settle, unmount };
}

const flat = node => !node || typeof node !== "object" ? [] : [node, ...React.Children.toArray(node.props?.children).flatMap(flat)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node) : React.Children.toArray(node?.props?.children).map(text).join("");
const rows = tree => flat(tree).filter(node => node.type === "button" && node.props?.["data-material-row"]);
const detailCard = tree => {
  const element = flat(tree).find(node => node.props?.item && node.props?.onArchive);
  return element ? element.type(element.props) : null;
};
const rowStatus = tree => text(rows(tree)[0]);
const button = (tree, label) => flat(tree).find(node => node.type === "button" && text(node).startsWith(label));
// The pager is a function element in the tree; invoke it once to reach its buttons.
const pager = tree => {
  const element = flat(tree).find(node => node.type === paginationModule.exports.default);
  return element ? { element, nav: element.type(element.props) } : null;
};

test("seven listed materials split into 6 + 1 without historical versions or the retired diagram", async () => {
  const originalWindow = globalThis.window, originalDocument = globalThis.document;
  globalThis.window = { location: { search: "" }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  globalThis.document = { getElementById: () => null };
  try {
    const h = workspace();
    // Seven listed resources, one historical version, and one retired fixture.
    h.data.resumes = [1, 2, 3].map(n => ({ id: `resume-${n}`, title: `简历${n}`, createdAt: `2026-11-0${n}T00:00:00Z`, versions: [version(`rv-${n}`, 1, `2026-11-0${n}T00:00:00Z`)] }));
    h.data.projects = [
      { id: "project-1", name: "项目一", description: "", version: 2, createdAt: "2026-11-04T00:00:00Z", versions: [version("pv-1-old", 1, "2026-11-01T00:00:00Z"), version("pv-1", 2, "2026-11-04T00:00:00Z")] },
      { id: "568fe744-0286-4fa1-b7c0-3a6414737b8f", name: "报名服务架构图", description: "", version: 1, createdAt: "2026-11-08T00:00:00Z", versions: [version("retired", 1, "2026-11-08T00:00:00Z")] },
      ...[2, 3, 4].map(n => ({ id: `project-${n}`, name: `项目${["二", "三", "四"][n - 2]}`, description: "", version: 1, createdAt: `2026-11-0${n + 3}T00:00:00Z`, versions: [version(`pv-${n}`, 1, `2026-11-0${n + 3}T00:00:00Z`)] })),
    ];
    let tree = await h.settle();
    assert.match(text(button(tree, "全部")), /全部 7/);
    assert.match(text(button(tree, "简历")), /简历 3/);
    assert.match(text(button(tree, "项目")), /项目 4/);
    assert.equal(rows(tree).length, 6, "page one shows six material items");
    assert.doesNotMatch(text(tree), /报名服务架构图/);
    let page = pager(tree);
    assert.match(text(page.nav), /共 7 条 · 第 1 \/ 2 页 · 本页记录 1–6/);
    // The list identifies the active version by upload date. History stays in the detail pane.
    assert.match(text(tree), /项目一第 2 版 · 11月4日/);
    assert.doesNotMatch(text(tree), /历史版本（1）/);

    await flat(page.nav).find(node => node.type === "button" && text(node) === "下一页").props.onClick();
    tree = await h.settle();
    assert.equal(rows(tree).length, 1, "page two shows the remaining single item");
    page = pager(tree);
    assert.match(text(page.nav), /第 2 \/ 2 页 · 本页记录 7–7/);
    assert.deepEqual(page.element.props.value, { total: 7, page: 2, pageSize: 6 });

    // Filter change returns to page 1 and shows only that kind with its count.
    await button(tree, "简历").props.onClick(); tree = await h.settle();
    assert.equal(rows(tree).length, 3);
    assert.equal(button(tree, "简历").props["aria-pressed"], true);
    assert.match(text(button(tree, "简历")), /简历 3/);
    assert.equal(pager(tree), null, "filtered list within one page hides the pager");
    for (const kind of rows(tree)) assert.equal(kind.props["data-material-kind"], "resume");
    await button(tree, "全部").props.onClick(); tree = await h.settle();
    assert.equal(rows(tree).length, 6, "back to all kinds stays on page one");
  } finally { globalThis.window = originalWindow; globalThis.document = originalDocument; }
});

test("a file return outranks an earlier selection and opens the exact historic link", async () => {
  const originalWindow = globalThis.window, originalDocument = globalThis.document;
  let opened = false, focused = false;
  const link = { focus: () => { focused = true; } };
  const details = { open: false };
  const versionNode = {
    closest: selector => selector === "details" ? details : null,
    scrollIntoView() {},
    querySelector: selector => selector.includes("/materials/project/") ? link : null,
  };
  globalThis.window = {
    location: { search: "?materialVersion=a1&materialType=project&materialPage=1" },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  globalThis.document = { getElementById: id => {
    if (id !== "material-a1") return null;
    opened = true;
    return versionNode;
  } };
  try {
    // The reader had selected material B before returning to a file of material A.
    // Hook cell 42 is useMaterialRegister's selectedKey state.
    const h = workspace(undefined, { 42: "project:b" });
    h.data.projects = [
      { id: "a", name: "材料 A", versions: [version("a2", 2, "2026-11-02T00:00:00Z"), version("a1", 1, "2026-11-01T00:00:00Z")] },
      { id: "b", name: "材料 B", versions: [version("b1", 1, "2026-11-03T00:00:00Z")] },
    ];
    const tree = await h.settle();
    const selected = rows(tree).find(row => row.props["aria-pressed"] === true);
    assert.ok(selected);
    assert.equal(selected.props["data-material-row"], "a");
    assert.equal(details.open, true, "the existing history disclosure opens for the returned version");
    assert.equal(focused, true, "the exact returned version link receives focus");
    assert.equal(opened, true, "the returned historic article is reachable");
  } finally {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  }
});

test("shrinking the list after page 2 falls back to a valid page instead of a blank one", async () => {
  const originalWindow = globalThis.window, originalDocument = globalThis.document;
  globalThis.window = { location: { search: "" }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  globalThis.document = { getElementById: () => null };
  try {
    const h = workspace();
    h.data.resumes = [1, 2].map(n => ({ id: `resume-${n}`, title: `简历${n}`, createdAt: `2026-11-0${n}T00:00:00Z`, versions: [version(`rv-${n}`, 1, `2026-11-0${n}T00:00:00Z`)] }));
    h.data.projects = [1, 2, 3, 4, 5].map(n => ({ id: `project-${n}`, name: `项目${n}`, description: "", version: 1, createdAt: `2026-11-0${n}T00:00:00Z`, versions: [version(`pv-${n}`, 1, `2026-11-0${n}T00:00:00Z`)] }));
    let tree = await h.settle();
    const firstPage = pager(tree);
    await flat(firstPage.nav).find(node => node.type === "button" && text(node) === "下一页").props.onClick();
    tree = await h.settle();
    assert.equal(rows(tree).length, 1);
    // Archive two projects elsewhere, then hit the page's own refresh action.
    h.data.projects = h.data.projects.slice(0, 3);
    await button(tree, "刷新列表").props.onClick(); tree = await h.settle();
    assert.equal(rows(tree).length, 5, "clamped page one shows every remaining item");
    assert.equal(pager(tree), null, "no pager once the list fits one page");
    assert.match(text(button(tree, "全部")), /全部 5/);
  } finally { globalThis.window = originalWindow; globalThis.document = originalDocument; }
});

const materialPaths = ["/resumes", "/projects"];

function cachedWorkspace(t) {
  const h = workspace(apiClient);
  const calls = [];
  const originalWindow = globalThis.window, originalDocument = globalThis.document;
  globalThis.window = { location: { search: "" }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  const document = Object.assign(new EventTarget(), { getElementById: () => null, hidden: false });
  globalThis.document = document;
  apiClient.clearReadCache();
  t.after(() => {
    h.unmount();
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    apiClient.clearReadCache();
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  t.mock.method(globalThis, "fetch", async url => {
    const path = String(url).replace(/^\/backend\/api\/v1/, "");
    calls.push(path);
    const data = path === "/jobs?" ? { items: [] } : h.data[path.slice(1)];
    assert.ok(data, path);
    return Response.json({ code: 0, message: "success", data, requestId: "material-history" });
  });
  return { ...h, calls, document };
}

function controlledStreams(t) {
  const originalEventSource = globalThis.EventSource;
  const streams = [];
  globalThis.EventSource = class extends EventTarget {
    constructor(url) { super(); this.url = url; streams.push(this); }
    close() { this.closed = true; }
  };
  t.after(() => { globalThis.EventSource = originalEventSource; });
  return streams;
}

test("manual refresh fetches both material lists within the cache TTL and keeps the filter", async t => {
  const h = cachedWorkspace(t);
  const old = version("v1", 1, "2026-11-01T00:00:00Z");
  const fresh = version("v2", 2, "2026-11-02T00:00:00Z");
  h.data.resumes = [{ id: "resume", title: "简历", createdAt: old.createdAt, versions: [old] }];
  h.data.projects = [{ id: "project", name: "项目", createdAt: old.createdAt, versions: [old] }];
  await h.settle();
  const secondMount = workspace(apiClient);
  await secondMount.settle();
  secondMount.unmount();
  assert.deepEqual(h.calls, materialPaths, "ordinary initial loads reuse the material lists");
  await apiClient.api.listJobs();

  let tree = await h.settle();
  button(tree, "项目").props.onClick();
  tree = await h.settle();
  h.data.resumes[0].versions = [fresh, old];
  h.data.projects[0].versions = [fresh, old];
  button(tree, "刷新列表").props.onClick();
  tree = await h.settle();
  await apiClient.api.listJobs();
  assert.deepEqual(h.calls, [...materialPaths, "/jobs?", ...materialPaths], "refresh must fetch both lists while the jobs cache stays warm");
  assert.equal(button(tree, "项目").props["aria-pressed"], true);
  assert.deepEqual(rows(tree).map(node => [node.props["data-material-kind"], node.props["data-material-version"]]), [["project", "v2"]]);
  const card = detailCard(tree);
  const history = flat(card).find(node => node.type === "details" && text(node).includes("历史版本（1）"));
  assert.ok(history);
  assert.equal(history.props.open, undefined);
  assert.ok(flat(history).some(node => node.props?.historical && node.props.item.versionId === "v1"));
  button(tree, "简历").props.onClick();
  assert.deepEqual(rows(await h.settle()).map(node => [node.props["data-material-kind"], node.props["data-material-version"]]), [["resume", "v2"]]);
  assert.deepEqual(h.calls, [...materialPaths, "/jobs?", ...materialPaths]);
});

for (const status of ["completed", "failed"]) {
  test(`task.${status} fetches terminal material state within the cache TTL`, async t => {
    const h = cachedWorkspace(t);
    const streams = controlledStreams(t);
    const active = { ...version("v1", 1, "2026-11-01T00:00:00Z"), status: "running", taskId: "task-1", progress: 50 };
    h.data.projects = [{ id: "project", name: "项目", createdAt: active.createdAt, versions: [active] }];
    const first = await h.settle();
    assert.match(rowStatus(first), /正在解析/);
    assert.equal(streams.length, 1);
    const [stream] = streams;
    assert.equal(stream.url, "/backend/api/v1/analysis-tasks/task-1/events");
    if (status === "failed") {
      stream.dispatchEvent(new Event("task.progress"));
      await h.settle();
      assert.deepEqual(h.calls, materialPaths, "progress keeps using the cache");
    }
    h.data.projects[0].versions = [{ ...active, status }];
    stream.dispatchEvent(new Event(`task.${status}`));
    if (status === "failed") {
      assert.deepEqual(h.calls, materialPaths, "terminal events still honor the existing throttle");
      t.mock.timers.tick(1200);
    }
    const tree = await h.settle();
    assert.deepEqual(h.calls, [...materialPaths, ...materialPaths], "terminal event must fetch both lists again");
    assert.match(rowStatus(tree), status === "completed" ? /第 1 版/ : /解析失败/);
    assert.doesNotMatch(rowStatus(tree), /正在解析/);
    assert.equal(stream.closed, true);
  });
}

for (const [status, fallback] of [["completed", false], ["failed", true]]) {
  test(`returning after hidden task.${status} refreshes within the cache TTL${fallback ? " with polling and a pending timer" : ""}`, async t => {
    const h = cachedWorkspace(t);
    const streams = controlledStreams(t);
    const active = { ...version("v1", 1, "2026-11-01T00:00:00Z"), status: "running", taskId: "task-1", progress: 50 };
    h.data.projects = [{ id: "project", name: "项目", createdAt: active.createdAt, versions: [active] }];
    assert.match(rowStatus(await h.settle()), /正在解析/);
    const [stream] = streams;
    if (fallback) {
      stream.dispatchEvent(new Event("task.progress"));
      stream.dispatchEvent(new Event("task.progress"));
    }

    h.document.hidden = true;
    h.document.dispatchEvent(new Event("visibilitychange"));
    h.data.projects[0].versions = [{ ...active, status }];
    stream.dispatchEvent(new Event(`task.${status}`));
    if (fallback) {
      stream.onerror();
      assert.equal(stream.closed, true);
    }
    t.mock.timers.tick(100);
    assert.match(rowStatus(await h.settle()), /正在解析/);
    assert.deepEqual(h.calls, materialPaths, "the hidden tab makes no new requests");

    h.document.hidden = false;
    h.document.dispatchEvent(new Event("visibilitychange"));
    t.mock.timers.tick(0);
    assert.match(rowStatus(await h.settle()), status === "completed" ? /第 1 版/ : /解析失败/);
    assert.deepEqual(h.calls, [...materialPaths, ...materialPaths], "returning fetches both lists once");
    t.mock.timers.tick(5000);
    await h.settle();
    assert.deepEqual(h.calls, [...materialPaths, ...materialPaths], "the old timer causes no extra fetches");
  });
}

test("empty projects occupy real slots in the same filtered register and never repeat", async () => {
  const originalWindow = globalThis.window, originalDocument = globalThis.document;
  globalThis.window = { location: { search: "" }, sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} } };
  globalThis.document = { getElementById: () => null };
  try {
    const h = workspace();
    h.data.projects = Array.from({ length: 7 }, (_, i) => ({ id: `p-${i}`, name: `空项目${i}`, versions: [] }));
    h.data.resumes = [{ id: "r", title: "简历", versions: [version("rv", 1, "2026-12-01T00:00:00Z")] }];
    let tree = await h.settle();
    assert.equal(pager(tree).element.props.value.total, 8);
    assert.match(text(button(tree, "项目")), /项目 7/);
    assert.equal(rows(tree).length, 6);
    const seen = new Set(rows(tree).map(row => row.props["data-material-row"]));
    await button(pager(tree).nav, "下一页").props.onClick();
    tree = await h.settle();
    assert.deepEqual(rows(tree).map(row => row.props["data-material-row"]), ["p-6", "r"]);
    assert.ok(rows(tree).every(row => !seen.has(row.props["data-material-row"])));
    await button(tree, "项目").props.onClick();
    tree = await h.settle();
    assert.equal(pager(tree).element.props.value.total, 7);
    assert.equal(rows(tree).length, 6);
    assert.doesNotMatch(text(tree), /当前筛选类型暂无材料/);
  } finally { globalThis.window = originalWindow; globalThis.document = originalDocument; }
});
