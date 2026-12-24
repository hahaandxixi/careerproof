// P2-01 招聘台分页回归：服务端分页 + 全局筛选契约、按当前页轮询/回写、
// 撤销或版本变化立即隐藏、可见性与陈旧响应保护。
import test from "node:test";
import assert from "node:assert/strict";
import * as interviewRounds from "../src/lib/interview-rounds.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import { transform } from "sucrase";
import * as identity from "../src/lib/demo-display-identity.js";
import * as listPagination from "../src/lib/list-pagination.js";

const require = createRequire(import.meta.url);
const React = require("react");
const runtime = require("react/jsx-runtime");

function loadTs(file, bindings) {
  const src = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
  const { code } = transform(src, { transforms: ["typescript", "imports"] });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(key => {
    assert.ok(Object.hasOwn(bindings, key), "Unexpected dependency: " + key);
    return bindings[key];
  }, mod, mod.exports);
  return mod.exports;
}

const desk = loadTs("lib/recruitment.ts", { "./demo-display-identity.js": identity, "./interview-rounds.ts": interviewRounds });

const entry = {
  applicationId: "a1", candidateId: "s1", jobId: "j1", version: 1, name: "张桐",
  jobTitle: "研发", reviewed: true, replyKind: null, replyText: null, rounds: [], archived: false,
};
const pageEntry = { ...entry, rounds: [{ roundNumber: 1, startsAt: "", location: "", status: "pending", scores: null }] };

test("非负责人无法通过旧入口请求材料、归档导出或写入", async () => {
  const client = {
    bindApiSession: () => ({}),
    ApiError: class extends Error { constructor(message, status) { super(message); this.status = status; } },
    request() { assert.fail("非负责人没有操作权限"); },
  };
  const api = loadTs("lib/recruitment-api.ts", { "./api/client": client, "./recruitment": desk });
  for (const kind of ["view", "export", "schedule", "score", "reply", "result", "archive"]) {
    await assert.rejects(api.updateRecruitment("hr", { ...pageEntry, managedByAnotherHr: true }, { kind }), { status: 403 });
  }
});

test("paged API sends page, page_size and global q/job_id to both scopes", async () => {
  const requests = [];
  let role = "hr";
  let responder = () => null;
  const session = { assertCurrent() {}, async confirmLiveSession() {} };
  const client = {
    bindApiSession: () => session,
    ApiError: class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } },
    request: async (url, init) => {
      requests.push([url, init]);
      return responder(url);
    },
    api: { listEnterprises: async () => [{ role }] },
  };
  const api = loadTs("lib/recruitment-api.ts", { "./api/client": client, "./recruitment": desk });

  responder = url => {
    if (url.startsWith("/recruitment?scope=access")) {
      return { versions: { a1: 4 }, total: 60, page: 3, page_size: 25 };
    }
    return {
      items: [{ ...pageEntry, name: "演示学生", jobTitle: "研发" }],
      total: 60, visibleMaterialCount: 12, page: 2, page_size: 25,
      jobs: [{ id: "j1", title: "研发" }],
    };
  };
  const page = await api.readRecruitmentPage("hr", { page: 2, q: " 张 ", jobId: "j1" });
  assert.equal(page.total, 60);
  assert.equal(page.visibleMaterialCount, 12);
  assert.equal(page.page, 2);
  assert.equal(page.pageSize, 25);
  assert.equal(page.entries.length, 1);
  assert.equal(page.entries[0].rounds[0].roundNumber, 1);
  assert.deepEqual(page.jobs, [{ id: "j1", title: "研发" }]);
  const fullUrl = new URL(requests[0][0], "http://127.0.0.1");
  assert.equal(fullUrl.pathname, "/recruitment");
  assert.equal(fullUrl.searchParams.get("page"), "2");
  assert.equal(fullUrl.searchParams.get("page_size"), "25");
  assert.equal(fullUrl.searchParams.get("q"), "张");
  assert.equal(fullUrl.searchParams.get("job_id"), "j1");
  assert.equal(fullUrl.searchParams.get("scope"), null);
  assert.equal(requests[0][1].cache, "no-store");
  assert.ok(requests[0][1].signal instanceof AbortSignal);

  const signal = new AbortController().signal;
  const access = await api.recruitmentAccessPage("hr", { page: 3, q: "张", jobId: "j1" }, signal);
  assert.deepEqual(access, { versions: { a1: 4 }, total: 60, page: 3, pageSize: 25 });
  const accessUrl = new URL(requests[1][0], "http://127.0.0.1");
  assert.equal(accessUrl.pathname, "/recruitment");
  assert.equal(accessUrl.searchParams.get("scope"), "access");
  assert.equal(accessUrl.searchParams.get("page"), "3");
  assert.equal(accessUrl.searchParams.get("page_size"), "25");
  assert.equal(accessUrl.searchParams.get("q"), "张");
  assert.equal(accessUrl.searchParams.get("job_id"), "j1");
  assert.equal(accessUrl.searchParams.get("application_id"), null);

  const selected = { page: 2, applicationId: "a1" };
  await api.readRecruitmentPage("hr", selected);
  await api.recruitmentAccessPage("hr", { ...selected, page: 3 }, signal);
  await api.boardAccess("reviewer", "j1", signal, "a1");
  for (const [url] of requests.slice(2)) {
    assert.equal(new URL(url, "http://127.0.0.1").searchParams.get("application_id"), "a1");
  }
  assert.equal(requests[4][0], "/jobs/j1/applications/access?application_id=a1");
  assert.equal(requests[4][1].signal, signal);
  await api.boardAccess("reviewer", "j1", signal);
  assert.equal(requests[5][0], "/jobs/j1/applications/access");

  responder = () => ({ items: [], total: 0, page: 1, page_size: 25 });
  role = "owner";
  const before = requests.length;
  assert.equal(await api.readRecruitmentPage("hr", { page: 1 }), null);
  assert.equal(requests.length, before, "non-HR members never read the roster");
  role = "hr";
  await assert.rejects(api.readRecruitmentPage("hr", { page: 2 }), /分页信息已变化/);
  responder = () => ({ items: [], total: 0, visibleMaterialCount: 1, page: 1, page_size: 25 });
  await assert.rejects(api.readRecruitmentPage("hr", { page: 1 }), /可查看的材料数已变化/);
  responder = () => ({ items: [], total: 0, page: 1, page_size: 25, jobs: "bad" });
  await assert.rejects(api.readRecruitmentPage("hr", { page: 1 }), /岗位列表/);
  responder = () => ({ versions: { a1: "1" }, total: 1, page: 1, page_size: 25 });
  await assert.rejects(api.recruitmentAccessPage("hr", { page: 1 }, signal), /响应无效/);
});

test("post-mutation view/reply refresh is bounded to the requested page and filters", async () => {
  const requests = [];
  const fresh = { ...entry, version: 5, jobId: "j1", candidateId: "s1" };
  const session = { assertCurrent() {}, async confirmLiveSession() {} };
  let application = {
    id: entry.applicationId, jobId: entry.jobId, candidateId: entry.candidateId,
    status: "viewed", workflowVersion: 4, transferredToHr: true,
  };
  const client = {
    bindApiSession: () => session,
    ApiError: class ApiError extends Error { constructor(message, status) { super(message); this.status = status; } },
    request: async (url, init) => {
      requests.push([url, init]);
      if (url.startsWith("/recruitment")) {
        return { items: [fresh], total: 60, page: 2, page_size: 25, jobs: [{ id: "j1", title: "研发" }] };
      }
      return {};
    },
    api: {
      listEnterprises: async () => [{ role: "hr" }],
      openApplication: async () => application,
      replyApplication: async () => {
        application = { ...application, status: "replied", replyKind: "continue", replyText: "已核对", workflowVersion: 5 };
        return application;
      },
    },
  };
  const api = loadTs("lib/recruitment-api.ts", { "./api/client": client, "./recruitment": desk });
  const query = { page: 2, q: "张", jobId: "j1" };
  const opened = await api.updateRecruitment("hr", entry, { kind: "view" }, query);
  assert.equal(opened.entry.version, 5);
  assert.equal(opened.page.page, 2);
  assert.equal(opened.page.total, 60);
  const rosterReads = requests.filter(([url]) => url.startsWith("/recruitment"));
  assert.equal(rosterReads.length, 1);
  const url = new URL(rosterReads[0][0], "http://127.0.0.1");
  assert.equal(url.searchParams.get("page"), "2");
  assert.equal(url.searchParams.get("page_size"), "25");
  assert.equal(url.searchParams.get("q"), "张");
  assert.equal(url.searchParams.get("job_id"), "j1");

  const replied = await api.updateRecruitment("hr", fresh, { kind: "reply", replyKind: "continue", text: "已核对" }, query);
  assert.equal(replied.application.status, "replied");
  assert.equal(requests.filter(([path]) => path.startsWith("/recruitment")).length, 2);

  const missing = await (async () => {
    client.request = async (rosterUrl, init) => {
      requests.push([rosterUrl, init]);
      return { items: [], total: 60, page: 2, page_size: 25 };
    };
    application = { ...application, workflowVersion: 6 };
    return api.updateRecruitment("hr", fresh, { kind: "view" }, query).catch(reason => reason);
  })();
  assert.ok(missing instanceof api.RecruitmentRefreshError);
  assert.match(missing.message, /刷新名单/);

  const beforeWithdrawn = requests.length;
  client.api.openApplication = async () => ({ ...application, status: "withdrawn", workflowVersion: 7 });
  const withdrawn = await api.updateRecruitment("hr", fresh, { kind: "view" }, query).catch(reason => reason);
  assert.ok(withdrawn instanceof client.ApiError);
  assert.equal(withdrawn.status, 403);
  assert.match(withdrawn.message, /授权已变更/);
  assert.equal(requests.length, beforeWithdrawn, "a withdrawn application never refreshes the roster");
});

test("page identity and revocation helpers do not invent or hide changes", () => {
  const access = { versions: { a1: 1, a2: 1 }, total: 30, page: 1, pageSize: 25 };
  const rows = [entry, { ...entry, applicationId: "a2", candidateId: "s2" }];
  assert.equal(desk.rosterPageMatches(rows, { total: 30, page: 1, pageSize: 25 }, access), true);
  assert.equal(desk.rosterPageMatches(rows, { total: 30, page: 1, pageSize: 25 }, { ...access, total: 31 }), false);
  assert.equal(desk.rosterPageMatches(rows, { total: 30, page: 1, pageSize: 25 }, { ...access, page: 2 }), false);
  assert.equal(desk.rosterPageMatches(rows, { total: 30, page: 2, pageSize: 25 }, { ...access, page: 2 }), true);
  assert.equal(desk.rosterPageMatches(rows, { total: 30, page: 1, pageSize: 25 }, { ...access, versions: { a1: 2, a2: 1 } }), false);
  assert.equal(desk.rosterPageMatches(rows, { total: 30, page: 1, pageSize: 25 }, { ...access, versions: { a1: 1 } }), false);
  assert.equal(desk.rosterPageRevoked(rows, { total: 30, page: 1, pageSize: 25 }, { ...access, total: 29 }), true);
  assert.equal(desk.rosterPageRevoked(rows, { total: 30, page: 1, pageSize: 25 }, { ...access, versions: { a1: 1 } }), true);
  assert.equal(desk.rosterPageRevoked(rows, { total: 30, page: 1, pageSize: 25 }, { ...access, versions: { a1: 2, a2: 1 } }), false);
  assert.equal(desk.rosterPageRevoked(rows, { total: 30, page: 1, pageSize: 25 }, { ...access, total: 31, versions: { a1: 1, a2: 1, a3: 1 } }), false);
});

test("job options stay global from server jobs or fall back to loaded pages", () => {
  const pageRows = [entry, { ...entry, applicationId: "a2", jobId: "j2", jobTitle: "设计" }];
  assert.deepEqual(desk.mergeJobOptions([{ id: "j1", title: "研发" }, { id: "j2", title: "设计" }], [], pageRows), [
    { id: "j1", title: "研发" }, { id: "j2", title: "设计" },
  ]);
  assert.deepEqual(desk.mergeJobOptions(undefined, [{ id: "j3", title: "运营" }], pageRows), [
    { id: "j3", title: "运营" }, { id: "j1", title: "研发" }, { id: "j2", title: "设计" },
  ]);
  assert.deepEqual(
    desk.mergeJobOptions([{ id: "80be904d-28a1-42e2-afa6-4d60858c0345", title: "旧标题" }], [], []),
    [{ id: "80be904d-28a1-42e2-afa6-4d60858c0345", title: "Python 后端开发实习生" }],
  );
});

// ---- Desk component harness -------------------------------------------------

const source = readFileSync(new URL("../src/components/RecruitmentDesk.tsx", import.meta.url), "utf8");
const componentCode = transform(`${source}\nexport { MemberDesk };`, {
  transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
}).code;

function createHarness(apiHandlers = {}) {
  const calls = { read: [], access: [], update: [], stats: 0 };
  const watchers = [];
  const refreshGate = { createRefreshGate(run) { return { trigger() { run(); return true; }, reset() {} }; } };
  const ApiError = class ApiError extends Error {
    constructor(message, status) { super(message); this.status = status; }
  };
  const RecruitmentRefreshError = apiHandlers.RecruitmentRefreshError ?? class RecruitmentRefreshError extends Error {};
  const Panels = props => runtime.jsx("button", {
    type: "button",
    "data-panels": props.entry.applicationId,
    "data-application": props.application?.id ?? "",
    onClick: () => void props.act({ kind: "view" }),
  }, "查看授权报告");
  const ErrorNotice = props => runtime.jsx("div", { "data-error": props.message, children: props.message });
  const apiMock = {
    readRecruitmentPage: (userId, query, signal) => {
      calls.read.push({ userId, query, signal });
      return apiHandlers.read ? apiHandlers.read(userId, query, signal) : Promise.resolve(null);
    },
    recruitmentAccessPage: (userId, query, signal) => {
      calls.access.push({ userId, query, signal });
      return apiHandlers.access ? apiHandlers.access(userId, query, signal) : Promise.resolve(null);
    },
    updateRecruitment: (userId, selected, action, query) => {
      calls.update.push({ userId, selected, action, query });
      return apiHandlers.update ? apiHandlers.update(userId, selected, action, query) : Promise.reject(new Error("unexpected update"));
    },
    RecruitmentRefreshError,
    watchRecruitmentAccess: (read, accept, unavailable, options) => {
      const watcher = { read, accept, unavailable, options, stopped: false };
      watchers.push(watcher);
      return () => { watcher.stopped = true; };
    },
  };
  const modules = {
    "@/lib/api/client": { ApiError },
    "@/lib/list-pagination.js": listPagination,
    "@/lib/refresh-gate": refreshGate,
    "@/lib/recruitment": desk,
    "@/lib/interview-rounds": interviewRounds,
    "@/lib/recruitment-api": apiMock,
    "@/lib/scheduling": { requestStats: () => {
      calls.stats++;
      return apiHandlers.stats ? apiHandlers.stats() : Promise.resolve({ pendingSchedule: 0 });
    } },
    "@/lib/workspace": { readWorkspace: () => apiHandlers.workspace ?? null, saveWorkspace() {} },
    "./AccessGate": { ErrorNotice },
    "./AuthProvider": { useAuth: () => ({ user: { id: "hr-1" } }) },
    "./HrInterviewQueue": { __esModule: true, default: () => null },
    "./InterviewRatings": { ScoreReminder: () => null },
    "./RecruitmentDeskPanels": { __esModule: true, default: Panels },
    "./RecruitmentDeskResults": { __esModule: true, default: () => null },
    "./RecruitmentDesk.module.css": { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) },
    react: null,
    "react/jsx-runtime": runtime,
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
  };

  const cells = [];
  const effects = [];
  let cursor = 0;
  let needsRender = false;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const hooks = {
    useState(initialValue) {
      const cell = cells[cursor++] ??= { value: typeof initialValue === "function" ? initialValue() : initialValue };
      return [cell.value, next => {
        const value = typeof next === "function" ? next(cell.value) : next;
        if (!Object.is(cell.value, value)) {
          cell.value = value;
          needsRender = true;
        }
      }];
    },
    useRef(initialValue) {
      const index = cursor++;
      return cells[index] ??= { current: initialValue };
    },
    useCallback(fn, deps) {
      const index = cursor++;
      if (!cells[index] || !same(cells[index].deps, deps)) cells[index] = { deps, value: fn };
      return cells[index].value;
    },
    useEffect(fn, deps) {
      const index = cursor++;
      if (!cells[index] || !same(cells[index].deps, deps)) {
        const cleanup = cells[index]?.cleanup;
        cells[index] = { deps };
        effects.push(() => {
          cleanup?.();
          cells[index].cleanup = fn();
        });
      }
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      const index = cursor++;
      const cell = cells[index] ??= { snapshot: getSnapshot() };
      return cell.snapshot;
    },
  };
  modules.react = hooks;
  const mod = { exports: {} };
  new Function("require", "module", "exports", componentCode)(key => {
    assert.ok(Object.hasOwn(modules, key), "Unexpected component dependency: " + key);
    return modules[key];
  }, mod, mod.exports);

  const render = () => { cursor = 0; return mod.exports.MemberDesk(mod.exports.default().props); };
  const settle = async () => {
    let tree;
    for (let i = 0; i < 12; i++) {
      needsRender = false;
      tree = render();
      const queued = effects.splice(0);
      for (const fn of queued) fn();
      await nextTurn();
      if (!needsRender && effects.length === 0 && i >= 1) return tree;
    }
    return render();
  };
  const unmount = () => {
    for (const cell of cells) cell?.cleanup?.();
    effects.length = 0;
  };
  return { calls, watchers, Panels, render, settle, unmount, ApiError };
}

function environment() {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const listeners = { window: new Map(), document: new Map() };
  const add = (map, type, fn) => { const set = map.get(type) ?? new Set(); map.set(type, set); set.add(fn); };
  const remove = (map, type, fn) => { map.get(type)?.delete(fn); };
  const timers = new Map();
  let nextId = 1;
  const windowMock = {
    location: { hash: "", search: "" },
    addEventListener: (type, fn) => add(listeners.window, type, fn),
    removeEventListener: (type, fn) => remove(listeners.window, type, fn),
    setTimeout: (fn, ms) => { const id = nextId++; timers.set(id, { fn, ms }); return id; },
    clearTimeout: id => { timers.delete(id); },
  };
  const documentMock = {
    visibilityState: "visible",
    addEventListener: (type, fn) => add(listeners.document, type, fn),
    removeEventListener: (type, fn) => remove(listeners.document, type, fn),
    getElementById: () => null,
  };
  globalThis.window = windowMock;
  globalThis.document = documentMock;
  try {
    Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true } });
  } catch {
    // Node's navigator may already satisfy the onLine check.
  }
  const restore = () => {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
    try {
      if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
      else delete globalThis.navigator;
    } catch {
      // Ignore non-configurable host navigator.
    }
  };
  return {
    windowMock,
    documentMock,
    restore,
    dispatch(target, type, event = {}) {
      for (const fn of [...(listeners[target].get(type) ?? [])]) fn(event);
    },
    runTimers(ms) {
      for (const [id, timer] of [...timers]) {
        if (timer.ms === ms) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
    timerDelays() { return [...timers.values()].map(timer => timer.ms); },
  };
}

const flat = node => !node || typeof node !== "object" ? [] : Array.isArray(node)
  ? node.flatMap(flat)
  : [node, ...React.Children.toArray(node.props?.children).flatMap(flat)];
const text = node => typeof node === "string" || typeof node === "number"
  ? String(node)
  : Array.isArray(node)
    ? node.map(text).join("")
    : React.Children.toArray(node?.props?.children).map(text).join("");
const button = (tree, label) => flat(tree).find(node => node.type === "button" && text(node) === label);
const rosterButton = (tree, label) => flat(tree).find(node =>
  node.type === "button" && typeof node.props?.["aria-pressed"] === "boolean" && text(node).includes(label));
const pressedButtons = tree =>
  flat(flat(tree).find(node => node.props?.["aria-label"] === "候选人名单"))
    .filter(node => node.type === "button" && node.props?.["aria-pressed"] === true);
const input = tree => flat(tree).find(node => node.type === "input" && node.props?.type === "search");
const select = tree => flat(tree).find(node => node.type === "select");
const panelsNode = (tree, Panels) => flat(tree).find(node => node.type === Panels);
const errorMessage = tree => flat(tree)
  .filter(node => typeof node.props?.message === "string" && typeof node.props?.retry === "function")
  .map(node => node.props.message)
  .join("");

const makeEntry = (n, overrides = {}) => ({
  applicationId: `a${n}`,
  candidateId: `c${n}`,
  jobId: "job-1",
  version: 1,
  name: `候选人${n}`,
  jobTitle: "研发工程师",
  archived: false,
  finalResult: null,
  rounds: [],
  replyKind: null,
  replyText: null,
  reviewed: false,
  ...overrides,
});
const jobs = [{ id: "job-1", title: "研发工程师" }, { id: "job-2", title: "设计实习生" }];
const pageResult = (entries, { total = 30, page = 1, pageSize = 25, jobOptions = jobs } = {}) => ({
  entries, total, page, pageSize, jobs: jobOptions,
});
const accessFor = (result) => ({
  versions: Object.fromEntries(result.entries.map(item => [item.applicationId, item.version])),
  total: result.total, page: result.page, pageSize: result.pageSize,
});
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

test("desk pages at 25, binds next-page polling and keeps pager and keyboard buttons clear", async t => {
  const env = environment();
  const rows = Array.from({ length: 30 }, (_, index) => makeEntry(index + 1));
  const resolvePage = query => {
    const start = (query.page - 1) * 25;
    return pageResult(rows.slice(start, start + 25), { total: 30, page: query.page });
  };
  const h = createHarness({
    read: async (_userId, query) => resolvePage(query),
    access: async (_userId, query) => accessFor(resolvePage(query)),
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.read.length, 1);
  assert.deepEqual(h.calls.read[0].query, { mine: true, page: 1, q: "", jobId: "" });
  assert.equal(h.calls.read[0].userId, "hr-1");
  assert.match(text(tree), /共 30 份投递 · 第 1 \/ 2 页 · 本页记录 1–25/);
  assert.match(text(tree), /30 份投递/);
  assert.equal(button(tree, "上一页").props.disabled, true);
  assert.equal(button(tree, "下一页").props.disabled, false);
  const nav = flat(tree).find(node => node.type === "nav" && node.props?.["aria-label"] === "招聘名单分页");
  assert.ok(nav);
  assert.equal(pressedButtons(tree).length, 0, "no roster button is pressed by default");
  assert.equal(rosterButton(tree, "候选人1").props["aria-pressed"], false);
  assert.equal(h.calls.update.length, 0, "loading the roster never opens a candidate");
  assert.equal(panelsNode(tree, h.Panels), undefined);
  const links = flat(tree).filter(node => node.type === "a" && node.props?.href?.startsWith("#"));
  assert.ok(links.length > 0, "keyboard hash navigation remains available");
  assert.equal(h.watchers.length, 1);
  assert.equal(h.watchers[0].stopped, false);
  assert.equal(h.watchers[0].options.intervalMs, 700);
  assert.equal(h.watchers[0].options.timeoutMs, 3_000);
  const polled = await h.watchers[0].read(new AbortController().signal);
  assert.equal(polled.page, 1);
  assert.deepEqual(h.calls.access.at(-1).query, { mine: true, page: 1, q: "", jobId: "" });

  button(tree, "下一页").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.read.at(-1).query, { mine: true, page: 2, q: "", jobId: "" });
  assert.deepEqual(h.calls.access.at(-1).query, { mine: true, page: 2, q: "", jobId: "" });
  assert.match(text(tree), /候选人26/);
  assert.doesNotMatch(text(tree), /候选人1(?:\D|$)/);
  assert.match(text(tree), /共 30 份投递 · 第 2 \/ 2 页 · 本页记录 26–30/);
  assert.equal(button(tree, "上一页").props.disabled, false);
  assert.equal(button(tree, "下一页").props.disabled, true);
  assert.equal(h.watchers[0].stopped, true, "old page watcher is released");
  assert.equal(h.watchers.at(-1).stopped, false);
  assert.deepEqual(
    await h.watchers.at(-1).read(new AbortController().signal),
    { versions: { a26: 1, a27: 1, a28: 1, a29: 1, a30: 1 }, total: 30, page: 2, pageSize: 25 },
  );
  assert.deepEqual(h.calls.access.at(-1).query, { mine: true, page: 2, q: "", jobId: "" });
});

test("global search and job filters use server params, reset to page one and keep jobs global", async t => {
  const env = environment();
  const baseRows = Array.from({ length: 30 }, (_, index) => makeEntry(index + 1));
  const filtered = pageResult(
    [makeEntry(99, { name: "李四", jobId: "job-2", jobTitle: "设计实习生" })],
    { total: 40, page: 1 },
  );
  const searched = pageResult([makeEntry(77, { name: "王五" })], { total: 1, page: 1 });
  let resolver = query => {
    const start = (query.page - 1) * 25;
    return pageResult(baseRows.slice(start, start + 25), { total: 30, page: query.page });
  };
  const h = createHarness({
    read: async (_userId, query) => resolver(query),
    access: async (_userId, query) => accessFor(resolver(query)),
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  button(tree, "下一页").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.read.at(-1).query.page, 2);

  resolver = query => ({ ...filtered, page: query.page });
  input(tree).props.onChange({ target: { value: "张" } });
  tree = await h.settle();
  env.runTimers(300);
  tree = await h.settle();
  assert.deepEqual(h.calls.read.at(-1).query, { mine: true, page: 1, q: "张", jobId: "" });
  assert.match(text(tree), /李四/, "server results are displayed without client-side page filtering");
  assert.match(text(tree), /共 40 份投递 · 第 1 \/ 2 页/);
  await h.watchers.at(-1).read(new AbortController().signal);
  assert.deepEqual(h.calls.access.at(-1).query, { mine: true, page: 1, q: "张", jobId: "" });

  select(tree).props.onChange({ target: { value: "job-2" } });
  tree = await h.settle();
  assert.deepEqual(h.calls.read.at(-1).query, { mine: true, page: 1, q: "张", jobId: "job-2" });
  assert.equal(select(tree).props.value, "job-2");
  const labels = flat(select(tree)).filter(node => node.type === "option").map(node => text(node));
  assert.deepEqual(labels, ["全部岗位", "研发工程师", "设计实习生"]);

  resolver = query => {
    const start = (query.page - 1) * 25;
    return pageResult(baseRows.slice(start, start + 25), { total: 30, page: query.page });
  };
  button(tree, "清除筛选").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.read.at(-1).query, { mine: true, page: 1, q: "", jobId: "" });
  assert.equal(input(tree).props.value, "");
  assert.equal(select(tree).props.value, "");

  resolver = () => searched;
  input(tree).props.onChange({ target: { value: "王" } });
  tree = await h.settle();
  let prevented = false;
  input(tree).props.onKeyDown({ key: "Enter", preventDefault() { prevented = true; } });
  tree = await h.settle();
  assert.equal(prevented, true);
  assert.deepEqual(h.calls.read.at(-1).query, { mine: true, page: 1, q: "王", jobId: "" });
  assert.match(text(tree), /王五/);
  assert.ok(!env.timerDelays().includes(300), "Enter applies search immediately without a pending debounce timer");
});

test("poll mismatch conceals immediately, refreshes the same page and preserves visibility", async t => {
  const env = environment();
  const rows = [makeEntry(1), makeEntry(2)];
  const pageOne = pageResult(rows, { total: 30, page: 1 });
  let readImpl = async () => pageOne;
  let accessImpl = async () => accessFor(pageOne);
  const h = createHarness({
    read: (...args) => readImpl(...args),
    access: (...args) => accessImpl(...args),
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.match(text(tree), /候选人1/);
  assert.equal(h.watchers.length, 1);

  const gate = deferred();
  readImpl = () => gate.promise;
  h.watchers[0].accept({
    versions: { a1: 1 }, total: 30, page: 1, pageSize: 25,
  });
  tree = await h.settle();
  assert.doesNotMatch(text(tree), /候选人1|候选人2/);
  assert.match(text(tree), /正在核对权限和招聘名单/);
  gate.resolve(pageOne);
  tree = await h.settle();
  assert.match(text(tree), /候选人1/);
  assert.equal(h.watchers[0].stopped, true);
  assert.equal(h.watchers.at(-1).stopped, false);

  env.documentMock.visibilityState = "hidden";
  env.dispatch("document", "visibilitychange");
  tree = await h.settle();
  assert.doesNotMatch(text(tree), /候选人1|候选人2/);
  const readsWhileHidden = h.calls.read.length;
  env.documentMock.visibilityState = "visible";
  env.dispatch("document", "visibilitychange");
  tree = await h.settle();
  assert.match(text(tree), /候选人1/);
  assert.equal(h.calls.read.length, readsWhileHidden + 1, "returning re-reads the current page only");
  assert.deepEqual(h.calls.read.at(-1).query, { mine: true, page: 1, q: "", jobId: "" });

  const changedGate = deferred();
  readImpl = () => changedGate.promise;
  h.watchers.at(-1).accept({ versions: { a1: 2, a2: 1 }, total: 30, page: 1, pageSize: 25 });
  tree = await h.settle();
  assert.doesNotMatch(text(tree), /候选人1|候选人2/);
  changedGate.resolve(pageOne);
  tree = await h.settle();
  assert.match(text(tree), /候选人1/);

  h.watchers.at(-1).accept({ versions: { a1: 1, a2: 1 }, total: 30, page: 1, pageSize: 25 });
  assert.match(text(await h.settle()), /候选人1/, "unchanged page is not concealed");

  h.watchers.at(-1).unavailable();
  tree = await h.settle();
  assert.doesNotMatch(text(tree), /候选人1|候选人2/);
  assert.match(errorMessage(tree), /当前授权已失效或无法确认/);
});

test("post-mutation refresh stays on the current page and filters; refresh errors clear data", async t => {
  const env = environment();
  const rows = Array.from({ length: 30 }, (_, index) => makeEntry(index + 1));
  let resolver = query => {
    const start = (query.page - 1) * 25;
    return pageResult(rows.slice(start, start + 25), { total: 30, page: query.page });
  };
  const fresh = makeEntry(26, { version: 2, name: "候选人已更新", reviewed: true });
  const application = {
    id: fresh.applicationId, jobId: fresh.jobId, candidateId: fresh.candidateId,
    status: "viewed", workflowVersion: 1, transferredToHr: true,
  };
  let updateImpl = async (_userId, _entry, _action, query) => ({
    entry: fresh,
    page: pageResult([fresh], { total: 30, page: query.page }),
    application,
  });
  const RecruitmentRefreshError = class RecruitmentRefreshError extends Error {};
  let updateError = null;
  const h = createHarness({
    read: async (_userId, query) => resolver(query),
    access: async (_userId, query) => accessFor(resolver(query)),
    update: (...args) => {
      if (updateError) return Promise.reject(updateError);
      return updateImpl(...args);
    },
    RecruitmentRefreshError,
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.update.length, 0, "loading the roster never opens a candidate");
  assert.equal(panelsNode(tree, h.Panels), undefined);
  assert.equal(pressedButtons(tree).length, 0, "no candidate is pressed before a click");
  input(tree).props.onChange({ target: { value: "张" } });
  tree = await h.settle();
  input(tree).props.onKeyDown({ key: "Enter", preventDefault() {} });
  tree = await h.settle();
  button(tree, "下一页").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.read.at(-1).query, { mine: true, page: 2, q: "张", jobId: "" });
  assert.deepEqual(h.calls.access.at(-1).query, { mine: true, page: 2, q: "张", jobId: "" });
  assert.equal(h.calls.update.length, 0);

  const beforeReads = h.calls.read.length;
  const candidate = rosterButton(tree, "候选人26");
  assert.equal(candidate.props["aria-pressed"], false);
  candidate.props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.update.length, 1);
  assert.equal(h.calls.update[0].userId, "hr-1");
  assert.equal(h.calls.update[0].selected.applicationId, "a26");
  assert.deepEqual(h.calls.update[0].action, { kind: "view" });
  assert.deepEqual(h.calls.update[0].query, { mine: true, page: 2, q: "张", jobId: "" });
  assert.equal(h.calls.read.length, beforeReads, "view refresh applies the page result without an unpaged roster pull");
  assert.match(text(tree), /候选人已更新/);
  const panels = panelsNode(tree, h.Panels);
  assert.ok(panels);
  assert.equal(panels.props.entry.applicationId, fresh.applicationId);
  assert.equal(panels.props.application?.id, fresh.applicationId);
  assert.equal(rosterButton(tree, "候选人已更新").props["aria-pressed"], true);

  updateError = new RecruitmentRefreshError("名单已变化，请重新读取。");
  const refreshed = panelsNode(tree, h.Panels);
  refreshed.type(refreshed.props).props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.update.length, 2);
  assert.doesNotMatch(text(tree), /候选人已更新|候选人26/);
  assert.match(errorMessage(tree), /名单已变化，请重新读取。/);
});

test("旧反馈链接打开合并视图，选择另一人后面板操作只发给当前投递", async t => {
  const env = environment();
  env.windowMock.location.hash = "#feedback";
  const rows = [makeEntry(1), makeEntry(2)];
  const page = pageResult(rows, { total: 2 });
  const h = createHarness({
    read: async () => page,
    access: async () => accessFor(page),
    update: async (_userId, selected) => ({ entry: selected, page }),
  });
  t.after(() => { h.unmount(); env.restore(); });
  const results = tree => flat(tree).find(node => node.props?.renderFollowup).props;
  const initial = results(await h.settle());
  initial.onSelect("a2");
  const active = results(await h.settle());
  assert.equal(active.selectedId, "a2");
  const panel = panelsNode(active.renderFollowup(active.entries[1]), h.Panels);
  assert.equal(panel.props.step, "feedback");
  assert.equal(panel.props.entry.applicationId, "a2");
  assert.equal(h.calls.update.length, 0);
  await panel.props.act({ kind: "reply", text: "测试回复" });
  await h.settle();
  assert.deepEqual(h.calls.update.map(call => call.selected.applicationId), ["a2"]);
});

test("non-preview draft steps select a candidate first and only act from the panel", async t => {
  const env = environment();
  env.windowMock.location.hash = "#schedule";
  const rows = [makeEntry(1), makeEntry(2)];
  const h = createHarness({
    read: async (_userId, query) => pageResult(rows, { total: 2, page: query.page }),
    access: async () => ({ versions: { a1: 1, a2: 1 }, total: 2, page: 1, pageSize: 25 }),
    update: async (_userId, selected) => ({
      entry: { ...selected, version: selected.version + 1 },
      page: pageResult(rows.map(row => row.applicationId === selected.applicationId
        ? { ...row, version: row.version + 1 } : row), { total: 2, page: 1 }),
    }),
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.read.length, 1);
  assert.equal(h.calls.update.length, 0);
  assert.equal(rosterButton(tree, "候选人1").props["aria-pressed"], false);
  assert.equal(panelsNode(tree, h.Panels), undefined);

  rosterButton(tree, "候选人1").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.update.length, 0, "non-preview steps select without auto-opening material");
  assert.equal(rosterButton(tree, "候选人1").props["aria-pressed"], true);
  assert.equal(rosterButton(tree, "候选人2").props["aria-pressed"], false);
  const panels = panelsNode(tree, h.Panels);
  assert.ok(panels);
  assert.equal(panels.props.step, "schedule");
  assert.equal(panels.props.entry.applicationId, "a1");
  assert.equal(panels.props.application, null);

  panels.type(panels.props).props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.update.length, 1);
  assert.equal(h.calls.update[0].userId, "hr-1");
  assert.equal(h.calls.update[0].selected.applicationId, "a1");
  assert.deepEqual(h.calls.update[0].action, { kind: "view" });
  assert.deepEqual(h.calls.update[0].query, { page: 1, q: "", jobId: "" });
});

test("desk applicationId deep link preselects the candidate without auto-opening material", async t => {
  const env = environment();
  env.windowMock.location.search = "?applicationId=a2";
  const rows = [makeEntry(2)];
  const h = createHarness({
    read: async (_userId, query) => pageResult(rows, { total: 1, page: query.page }),
    access: async () => ({ versions: { a2: 1 }, total: 1, page: 1, pageSize: 25 }),
  });
  t.after(() => { h.unmount(); env.restore(); });

  const tree = await h.settle();
  assert.equal(h.calls.update.length, 0, "deep link selection does not record a view by itself");
  assert.equal(h.calls.read[0].query.applicationId, "a2");
  assert.equal(rosterButton(tree, "候选人1"), undefined);
  assert.equal(rosterButton(tree, "候选人2"), undefined);
  assert.ok(flat(tree).some(node => node.type === "a" && node.props.href === "/recruitment" && text(node) === "返回候选人名单"));
  const panels = panelsNode(tree, h.Panels);
  assert.ok(panels);
  assert.equal(panels.props.entry.applicationId, "a2");
  assert.equal(panels.props.application, null);
});

for (const selectedRound of [1, 2]) {
  test(`HR 提醒直达第 ${selectedRound} 轮，禁止旧链接填写下一轮评分`, async t => {
    const env = environment();
    Object.assign(env.windowMock.location, { search: `?applicationId=a2&round=${selectedRound}`, hash: "#score" });
    const current = { roundNumber: 2, status: "pending", startsAt: "2020-06-01T09:00:00Z",
      ratings: { technical: { status: "pending", interviewFinished: true }, hr: { status: "pending", interviewFinished: true } } };
    const page = pageResult([makeEntry(2, { teamReview: true, rounds: [current] })], { total: 1 });
    const h = createHarness({ read: async () => page, access: async () => accessFor(page) });
    t.after(() => { h.unmount(); env.restore(); });
    const tree = await h.settle();
    assert.equal(h.calls.read[0].query.applicationId, "a2");
    assert.equal(h.calls.update.length, 0);
    if (selectedRound === 2) {
      const panel = panelsNode(tree, h.Panels);
      assert.equal(panel.props.entry.applicationId, "a2");
      assert.equal(panel.props.step, "score");
    } else {
      assert.match(text(tree), /此轮评分提醒已失效/);
      assert.equal(panelsNode(tree, h.Panels), undefined);
    }
  });
}

test("HR restores only an already-open authorized report after a route change", async t => {
  const env = environment();
  const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const memory = new Map();
  const key = "cp:roster:hr-1:enterprise-1";
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
    getItem: name => memory.get(name) ?? null, setItem: (name, data) => memory.set(name, data),
  } });
  const win = env.windowMock;
  win.location.href = "http://local/recruitment";
  win.scrollY = 0;
  win.scrollTo = (_x, y) => { win.scrollY = y; };
  const entry = makeEntry(3, { reviewed: true, version: 12 });
  const harness = (row, id = "enterprise-1") => {
    const page = pageResult([row], { total: 1 });
    return createHarness({
      workspace: { id, role: "hr" },
      read: async () => page, access: async () => accessFor(page),
      update: async () => ({
        page, entry: row,
        application: { id: row.applicationId, workflowVersion: row.version, report: { summary: "private snapshot" } },
      }),
    });
  };
  let h = harness(entry);
  t.after(() => {
    h.unmount();
    env.restore();
    if (original) Object.defineProperty(globalThis, "sessionStorage", original);
    else delete globalThis.sessionStorage;
  });
  const first = await h.settle();
  assert.equal(h.calls.update.length, 0);
  rosterButton(first, "候选人3").props.onClick();
  await h.settle();
  win.scrollY = 824;
  env.dispatch("window", "scroll");
  win.location.href = "http://local/notifications";
  win.scrollY = 0;
  env.dispatch("window", "scroll");
  h.unmount();
  const saved = memory.get(key);
  assert.doesNotMatch(saved, /private snapshot|候选人3/);
  assert.equal(JSON.parse(saved).tops.preview, 824);
  win.location.href = "http://local/recruitment";
  h = harness(entry);
  await h.settle();
  assert.equal(h.calls.update.length, 1);
  assert.equal(h.calls.update[0].action.kind, "view");
  assert.equal(win.scrollY, 824);
  h.unmount();
  win.location.hash = "#feedback";
  win.location.href = "http://local/recruitment#feedback";
  win.scrollY = 0;
  h = harness(entry);
  await h.settle();
  assert.equal(h.calls.update.length, 0, "the feedback panel must not request materials");
  assert.equal(win.scrollY, 0);
  win.scrollY = 302;
  env.dispatch("window", "scroll");
  h.unmount();
  assert.deepEqual(JSON.parse(memory.get(key)).tops, { preview: 824, feedback: 302 });
  const stored = memory.get(key);
  win.location.search = "?queue=all";
  win.location.hash = "#schedule";
  win.location.href = "http://local/recruitment?queue=all#schedule";
  h = harness({ ...entry, managedByAnotherHr: true, teamReview: true });
  const queue = flat(await h.settle()).find(el => el.props?.onClaimConflict);
  assert.ok(queue);
  assert.equal(queue.props.applicationId, undefined);
  assert.equal(h.calls.update.length, 0);
  h.unmount();
  assert.equal(memory.get(key), stored, "returning to the queue must preserve the roster tab");
  win.location.search = "";
  win.location.hash = "";
  win.location.href = "http://local/recruitment";
  h = harness(entry);
  await h.settle();
  assert.equal(h.calls.update.length, 1);
  assert.equal(win.scrollY, 824);
  for (const [row, org] of [[{ ...entry, reviewed: false }], [{ ...entry, version: 13 }], [entry, "other"]]) {
    h.unmount();
    memory.set(key, saved);
    h = harness(row, org);
    await h.settle();
    assert.equal(h.calls.update.length, 0);
    if (!org) assert.equal(JSON.parse(memory.get(key)).openedVersion, undefined, "discard stale restore metadata");
  }
});

const teamOnly = makeEntry(2, {
  name: "何**", candidateId: "", assignedHrName: "程以宁", managedByAnotherHr: true,
  teamReview: true, archived: true, stage: "archived",
});

test("从岗位进入团队进度按岗位查名单和权限，不读取材料", async t => {
  const env = environment();
  env.windowMock.location.search = "?jobId=job-1";
  const page = { ...pageResult([teamOnly], { total: 1 }), visibleMaterialCount: 0 };
  const h = createHarness({ read: async () => page, access: async () => accessFor(page) });
  t.after(() => { h.unmount(); env.restore(); });
  const tree = await h.settle();
  assert.deepEqual(h.calls.read[0].query, { page: 1, q: "", jobId: "job-1" });
  assert.deepEqual(h.calls.access[0].query, h.calls.read[0].query);
  assert.match(text(tree), /团队投递 1 份 · 我可查看的材料 0 份/);
  assert.match(text(tree), /仅查看进度/);
  assert.equal(h.calls.update.length, 0);
});

const completed = makeEntry(5, { archived: true, stage: "archived", teamReview: true,
  rounds: [{ roundNumber: 1, status: "submitted" }] });

test("候选人页按授权约面总数显示入口，跨页不漏计，访问轮询不重复读统计", async t => {
  const env = environment();
  env.windowMock.location.search = "?team=1";
  const page = { ...pageResult([completed], { total: 26 }), visibleMaterialCount: 8 };
  let pendingSchedule = 3;
  const h = createHarness({
    workspace: { id: "org", role: "hr" },
    read: async () => page, access: async () => accessFor(page),
    stats: async () => ({ total: 40, queued: 1, pendingSchedule }),
  });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.match(text(tree), /团队投递 26 份 · 我可查看的材料 8 份/);
  assert.ok(flat(tree).some(n => n.props?.href === "/recruitment?queue=all#schedule" && text(n) === "处理约面（3）"));
  h.watchers.at(-1).accept(accessFor(page));
  tree = await h.settle();
  assert.equal(h.calls.stats, 1);
  pendingSchedule = 0;
  button(tree, "刷新名单").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.stats, 2);
  assert.doesNotMatch(text(tree), /处理约面（|当前没有待处理事项/);
  assert.match(text(tree), /当前没有待处理的约面/);
});

test("零约面、待核对、读取失败分别显示，过期响应不得覆盖当前名单", async t => {
  const env = environment();
  const page = pageResult([completed, teamOnly], { total: 2 });
  const slow = deferred();
  let response = slow.promise;
  const h = createHarness({
    workspace: { id: "org", role: "hr" },
    read: async () => page, access: async () => accessFor(page),
    stats: async () => typeof response === "function" ? response() : response,
  });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.doesNotMatch(text(tree), /处理约面（|当前没有待处理|约面待办未能加载/);
  response = { pendingSchedule: 0, total: 1 };
  button(tree, "刷新名单").props.onClick();
  tree = await h.settle();
  slow.resolve({ pendingSchedule: 7 });
  tree = await h.settle();
  assert.match(text(tree), /当前没有待处理事项/);
  assert.doesNotMatch(text(tree), /处理约面（/);
  for (const result of [{ total: 1 }, { pendingSchedule: -1 }, () => { throw new Error("offline"); }]) {
    response = result;
    button(tree, "刷新名单").props.onClick();
    tree = await h.settle();
    assert.match(text(tree), /约面待办未能加载，请刷新名单/);
    assert.doesNotMatch(text(tree), /处理约面（|当前没有待处理/);
  }
  assert.equal(h.calls.update.length, 0);
});

test("未归档反馈可从名单认领，已归档交接只保留约面历史", async t => {
  const env = environment();
  env.windowMock.location.search = "?team=1";
  const row = { ...teamOnly, assignedHrName: "待认领", awaitingHrClaim: true };
  const page = pageResult([row, { ...row, applicationId: "a3", archived: false, stage: "feedback" }], { total: 2 });
  const h = createHarness({
    workspace: { id: "org", role: "hr" },
    read: async () => page, access: async () => accessFor(page),
  });
  t.after(() => { h.unmount(); env.restore(); });
  const tree = await h.settle();
  assert.deepEqual(flat(tree).filter(n => n.type === "a" && text(n) === "查看约面历史").map(n => n.props.href),
    ["/recruitment?applicationId=a2#schedule"]);
  assert.equal(flat(tree).filter(n => n.type === "button" && text(n) === "认领反馈").length, 1);
  assert.doesNotMatch(text(tree), /处理约面（|去约面待办认领/);
  assert.doesNotMatch(text(flat(tree).find(n => n.props?.["aria-label"] === "候选人名单")), /我负责/);
});

test("结果待办显示脱敏的待认领记录，防重提交，成功后再打开自己的详情", async t => {
  const env = environment();
  env.windowMock.location.hash = "#results";
  const row = { ...teamOnly, archived:false, stage:"feedback", assignedHrName:"待认领", awaitingHrClaim:true };
  const page = pageResult([row],{total:1});
  const claimed = makeEntry(2,{version:2,teamReview:true,stage:"feedback",reviewDecision:"closed_without_interview"});
  const pending = deferred();
  const h = createHarness({
    workspace: { id:"org", role:"hr" },
    read:async()=>page, access:async()=>accessFor(page), update:async()=>pending.promise,
  });
  t.after(()=>{ h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.match(text(tree), /待处理结果 1 份.*待认领反馈.*何\*\*/);
  assert.doesNotMatch(text(tree), /暂无待处理|查看约面历史|候选人2/);
  const claim = button(tree, "认领反馈");
  claim.props.onClick();
  claim.props.onClick();
  assert.equal(h.calls.update.length, 1);
  assert.deepEqual(h.calls.update[0].action, {kind:"claim-feedback"});
  assert.equal(h.calls.update[0].selected, row);
  pending.resolve({entry:claimed});
  tree = await h.settle();
  const details = flat(tree).find(n=>n.props?.entries);
  assert.deepEqual(details.props.entries, [claimed]);
  assert.equal(details.props.selectedId, claimed.applicationId);
  assert.doesNotMatch(text(tree), /认领反馈/);
});

test("反馈认领冲突明确显示最新负责人，名单越过该版本即清除旧提示", async t => {
  const env = environment();
  env.windowMock.location.hash = "#results";
  const row = {...teamOnly, archived:false,stage:"feedback",awaitingHrClaim:true,version:30};
  let page=pageResult([row],{total:1});
  const h=createHarness({
    workspace:{id:"org",role:"hr"},
    read:async()=>page, access:async()=>accessFor(page),
    update:async()=>{throw new h.ApiError("该候选人已由同事林晨认领，请刷新。",409);},
  });
  t.after(()=>{h.unmount();env.restore();});
  let tree=await h.settle();
  button(tree,"认领反馈").props.onClick();
  tree=await h.settle();
  assert.match(text(tree),/同事林晨认领/);
  for(const version of [31,32]){
    page=pageResult([{...row,version,awaitingHrClaim:false}],{total:1});
    h.watchers.at(-1).accept(accessFor(page));
    tree=await h.settle();
    assert.equal(text(tree).includes("同事林晨认领"),version===31);
    assert.equal(button(tree,"认领反馈"),undefined);
    assert.equal(h.calls.update.length,1);
  }
});

test("约面页、单人详情与无 HR 权限时不重复读取候选人页约面统计", async t => {
  const env = environment();
  t.after(env.restore);
  const page = pageResult([completed], { total: 1 });
  for (const [role, search, hash] of [["hr", "", "#schedule"], ["hr", "?applicationId=a5", "#preview"], ["reviewer", "", "#preview"]]) {
    Object.assign(env.windowMock.location, { search, hash });
    const h = createHarness({
      workspace: { id: "org", role },
      read: async () => page, access: async () => accessFor(page),
    });
    const tree = await h.settle();
    assert.doesNotMatch(text(tree), /处理约面（|当前没有待处理事项/);
    assert.equal(h.calls.stats, 0);
    h.unmount();
  }
});

for (const step of ["score", "results", "feedback"]) {
  test(`${step} 只列本人待办，主列表不展开归档和同事投递，历史只含本人记录`, async t => {
    const env = environment();
    env.windowMock.location.hash = "#" + step;
    const page = pageResult([teamOnly, completed], { total: 2 });
    const h = createHarness({ read: async () => page, access: async () => accessFor(page) });
    t.after(() => { h.unmount(); env.restore(); });
    let tree = await h.settle();
    assert.doesNotMatch(text(tree), /待评分 0 份|待处理结果 0 份/);
    if (step === "score") {
      assert.match(text(tree), /暂无待评分的面试/);
      assert.equal(select(tree), undefined);
      assert.equal(input(tree), undefined);
      assert.ok(flat(tree).some(n => n.props?.href === "/recruitment?team=1#preview" && text(n) === "查看团队进度"));
    } else {
      assert.equal(select(tree), undefined);
      assert.equal(input(tree), undefined);
    }
    assert.doesNotMatch(text(tree), /何\*\*|候选人5|请选择一位|2 份投递/);
    assert.equal(panelsNode(tree, h.Panels), undefined);
    assert.equal(flat(tree).some(n => n.props?.entries), false);
    const heading = flat(tree).find(n => n.type === "header");
    button(heading, "查看历史 1 份").props.onClick();
    tree = await h.settle();
    if (step === "score") {
      assert.ok(select(tree) && input(tree));
      assert.ok(flat(tree).some(n => n.props?.href === "/recruitment?applicationId=a5#results"));
    } else {
      assert.ok(select(tree) && input(tree));
      assert.deepEqual(flat(tree).find(n => n.props?.entries).props.entries, [completed]);
    }
    assert.doesNotMatch(text(tree), /何\*\*/);
    assert.equal(h.calls.update.length, 0);
  });
}

test("评分页只有同事投递时隐藏筛选，本人有待确认面试时恢复，输入期间任务消失仍可清除筛选", async t => {
  const env = environment();
  Object.assign(env.windowMock.location, { hash: "#score", search: "?team=1" });
  const round = { roundNumber: 1, status: "pending", startsAt: "2020-06-01T09:00:00Z" };
  const colleague = { ...teamOnly, archived: false, rounds: [round] };
  let page = pageResult([colleague], { total: 1 });
  const h = createHarness({ read: async () => page, access: async () => accessFor(page) });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.match(text(tree), /暂无待评分的面试/);
  assert.equal(select(tree), undefined);
  assert.equal(input(tree), undefined);

  page = pageResult([colleague, makeEntry(1, { teamReview: true, rounds: [round] })], { total: 2 });
  h.watchers.at(-1).accept(accessFor(page));
  tree = await h.settle();
  assert.match(text(tree), /待确认结束 1 份/);
  assert.ok(select(tree) && input(tree));
  input(tree).props.onChange({ target: { value: "不存在" } });
  page = pageResult([], { total: 0 });
  h.watchers.at(-1).accept(accessFor(page));
  tree = await h.settle();
  assert.equal(h.calls.read.at(-1).query.q, "");
  assert.equal(input(tree).props.value, "不存在");
  env.runTimers(300);
  tree = await h.settle();
  assert.match(text(tree), /当前筛选下暂无待评分的面试/);
  assert.ok(select(tree) && input(tree));
  button(tree, "清除筛选").props.onClick();
  tree = await h.settle();
  assert.equal(select(tree), undefined);
  assert.equal(input(tree), undefined);
  assert.equal(h.calls.update.length, 0);
});

test("评分页本页没有任务但还有其他页或已筛选岗位时保留筛选", async t => {
  const env = environment();
  env.windowMock.location.hash = "#score";
  const result = query => query.jobId ? pageResult([], { total: 0 })
    : pageResult(Array.from({ length: 25 }, (_, i) => makeEntry(i + 1)), { total: 26 });
  const h = createHarness({ read: async (_, q) => result(q), access: async (_, q) => accessFor(result(q)) });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.match(text(tree), /本页暂无待评分的面试/);
  assert.ok(select(tree) && input(tree) && button(tree, "下一页"));
  select(tree).props.onChange({ target: { value: "job-2" } });
  tree = await h.settle();
  assert.equal(select(tree).props.value, "job-2");
  assert.ok(input(tree) && button(tree, "清除筛选"));
  assert.equal(h.calls.update.length, 0);
});

test("待评分仅显示已到时间且本人未提交的面试，选中后再出现表单", async t => {
  const env = environment();
  env.windowMock.location.hash = "#score";
  const round = { roundNumber: 1, status: "pending", startsAt: "2020-06-01T09:00:00Z" };
  const rows = [
    makeEntry(1, { rounds: [round] }),
    { ...teamOnly, archived: false, rounds: [round] },
    makeEntry(3, { rounds: [{ ...round, startsAt: "2090-01-01T00:00:00Z" }] }),
    makeEntry(4, { rounds: [{ ...round, status: "draft", ratings: { hr: { status: "submitted" } } }] }),
    completed,
    makeEntry(6, { rounds: [{ ...round, status: "cancelled" }] }),
  ];
  const page = pageResult(rows, { total: rows.length });
  const h = createHarness({ read: async () => page, access: async () => accessFor(page) });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.match(text(tree), /待评分 1 份/);
  assert.ok(select(tree) && input(tree));
  assert.doesNotMatch(text(tree), /何\*\*|候选人[3456]|请选择一位/);
  assert.equal(panelsNode(tree, h.Panels), undefined);
  rosterButton(tree, "候选人1").props.onClick();
  tree = await h.settle();
  assert.equal(panelsNode(tree, h.Panels).props.entry.applicationId, "a1");
  assert.equal(h.calls.update.length, 0);
});

test("HR 双评待办先引导完成面试，交分后退出待办并显示等候提示", async t => {
  const env = environment();
  env.windowMock.location.hash = "#score";
  const round = { roundNumber: 1, status: "pending", startsAt: "2020-06-01T09:00:00Z",
    ratings: { technical: { status: "pending" }, hr: { status: "pending" } } };
  const page = () => pageResult([makeEntry(1, { teamReview: true, rounds: [round] })], { total: 1 });
  const h = createHarness({ read: async () => page(), access: async () => accessFor(page()) });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.match(text(tree), /待确认结束 1 份.*一面 · 待确认结束/);
  assert.doesNotMatch(text(tree), /待评分/);
  rosterButton(tree, "候选人1").props.onClick();
  tree = await h.settle();
  round.status = "draft";
  round.ratings.hr = { status: "submitted", interviewFinished: true };
  panelsNode(tree, h.Panels).props.onUpdated();
  tree = await h.settle();
  assert.match(text(tree), /HR 评分已提交。等待用人部门评分/);
  assert.doesNotMatch(text(tree), /暂无待评分/);
  assert.ok(flat(tree).some(node => node.props?.href === "/recruitment?team=1#preview" && text(node) === "查看团队进度"));
  assert.equal(rosterButton(tree, "候选人1"), undefined);
  assert.equal(panelsNode(tree, h.Panels), undefined);
  assert.doesNotMatch(text(tree), /等用人部门提交建议/);
  round.status = "submitted";
  round.ratings.technical = { status: "submitted", interviewFinished: true };
  tree = await h.settle();
  assert.match(text(tree), /已评分，等用人部门提交建议.*查看双方评分/);
  assert.doesNotMatch(text(tree), /暂无待评分/);
});

test("默认只读我负责，无任务时能切到团队认领，切回后名单和权限一起刷新", async t => {
  const env = environment();
  const claimable = { ...teamOnly, applicationId: "a4", archived: false, stage: "feedback", awaitingHrClaim: true };
  const scoped = query => query.mine ? pageResult([], { total: 0 }) : pageResult([teamOnly, claimable], { total: 2 });
  const h = createHarness({
    workspace: { id: "org", role: "hr" },
    read: async (_, query) => scoped(query), access: async (_, query) => accessFor(scoped(query)),
  });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.equal(h.calls.read[0].query.mine, true);
  assert.equal(button(tree, "我负责").props["aria-pressed"], true);
  assert.match(text(tree), /你还没有负责的投递/);
  assert.doesNotMatch(text(tree), /何\*\*|程以宁/);
  assert.doesNotMatch(text(tree), /待认领/);
  button(tree, "查看团队进度").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.read.at(-1).query.mine, false);
  assert.equal(button(tree, "团队进度").props["aria-pressed"], true);
  assert.match(text(tree), /团队投递 2 份.*程以宁.*认领反馈/);
  assert.equal(rosterButton(tree, "何**"), undefined);
  button(tree, "我负责").props.onClick();
  tree = await h.settle();
  assert.doesNotMatch(text(tree), /何\*\*|程以宁|认领反馈/);
  assert.deepEqual(h.calls.read.map(call => call.query.mine), [true, false, true]);
  assert.deepEqual(h.calls.read.map(call => call.query), h.calls.access.map(call => call.query));
  assert.equal(h.calls.update.length, 0);
});

test("归档查询在分页前限定本人已归档，搜索和清除筛选不带回其他状态", async t => {
  const env = environment();
  env.windowMock.location.hash = "#archive";
  const scoped = query => query.q ? pageResult([], { total: 0 }) : pageResult([completed], { total: 1 });
  const h = createHarness({
    workspace: { id: "org", role: "hr" },
    read: async (_, query) => scoped(query), access: async (_, query) => accessFor(scoped(query)),
  });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.match(text(tree), /已归档 1 份.*候选人5/);
  assert.doesNotMatch(text(rosterButton(tree, "候选人5")), /已归档/);
  assert.equal(button(tree, "清除筛选"), undefined);
  input(tree).props.onChange({ target: { value: "不存在" } });
  env.runTimers(300);
  tree = await h.settle();
  button(tree, "清除筛选").props.onClick();
  tree = await h.settle();
  assert.match(text(tree), /已归档 1 份.*候选人5/);
  assert.doesNotMatch(text(rosterButton(tree, "候选人5")), /已归档/);
  assert.deepEqual(h.calls.read.map(call => call.query.q), ["", "不存在", ""]);
  assert.ok(h.calls.read.every(call => call.query.mine && call.query.stage === "archived"));
  assert.deepEqual(h.calls.read.map(call => call.query), h.calls.access.map(call => call.query));
  assert.equal(h.calls.update.length, 0);
});

test("团队进度行不可点击，本人负责的候选人仍能正常打开", async t => {
  const env = environment();
  env.windowMock.location.search = "?team=1";
  const page = pageResult([teamOnly, makeEntry(1, { teamReview: true, archived: true }), makeEntry(3)], { total: 3 });
  const h = createHarness({
    workspace: { id: "org", role: "hr" },
    read: async () => page, access: async () => accessFor(page),
  });
  t.after(() => { h.unmount(); env.restore(); });
  const tree = await h.settle();
  const list = flat(tree).find(node => node.props?.["aria-label"] === "候选人名单");
  assert.match(text(list), /何\*\*仅查看进度研发工程师已归档.*程以宁/);
  assert.match(text(rosterButton(tree, "候选人1")), /已归档.*我负责/);
  assert.doesNotMatch(text(rosterButton(tree, "候选人3")), /我负责/);
  assert.equal(rosterButton(tree, "何**"), undefined);
  assert.ok(rosterButton(tree, "候选人1"));
  assert.equal(h.calls.update.length, 0);
});

for (const step of ["preview", "archive", "results", "feedback"]) {
  test(`本人负责的已归档投递在 ${step} 直链标明归属，不触发查看或导出`, async t => {
    const env = environment();
    env.windowMock.location.search = "?applicationId=a1";
    env.windowMock.location.hash = "#" + step;
    const page = pageResult([makeEntry(1, { archived: true, teamReview: true })], { total: 1 });
    const h = createHarness({
      workspace: { id: "org", role: "hr" },
      read: async () => page, access: async () => accessFor(page),
    });
    t.after(() => { h.unmount(); env.restore(); });
    const tree = await h.settle();
    assert.match(text(tree), /候选人1.*研发工程师.*我负责/);
    assert.equal(h.calls.update.length, 0);
  });
}

for (const step of Object.keys(desk.recruitmentSteps)) {
  test(`非负责人不能用 ${step} 直链查看已归档的投递详情`, async t => {
    const env = environment();
    env.windowMock.location.search = "?applicationId=a2";
    env.windowMock.location.hash = "#" + step;
    const page = pageResult([teamOnly], { total: 1 });
    const h = createHarness({
      workspace: { id: "org", role: "hr" },
      read: async () => page, access: async () => accessFor(page),
    });
    t.after(() => { h.unmount(); env.restore(); });
    const tree = await h.settle();
    assert.match(text(tree), /何\*\*.*研发工程师.*已归档.*程以宁/);
    assert.doesNotMatch(text(tree), /我负责/);
    assert.equal(panelsNode(tree, h.Panels), undefined);
    assert.ok(!flat(tree).some(node => node.props?.showScores || node.props?.entries || node.props?.onClaimConflict));
    assert.equal(h.calls.update.length, 0);
  });
}

test("待认领保留进度和约面队列，认领后才可访问详情", async t => {
  const env = environment();
  env.windowMock.location.search = "?team=1";
  const row = desk.displayEntry({ ...teamOnly, archived: false, assignedHrName: "待认领", awaitingHrClaim: true, stage: "arrange" });
  let page = pageResult([{ ...row, stage: "verify" }], { total: 1 });
  const harness = () => createHarness({
    workspace: { id: "org", role: "hr" },
    read: async () => page, access: async () => accessFor(page),
    stats: async () => ({ pendingSchedule: page.entries[0].stage === "arrange" ? 1 : 0 }),
  });
  let h = harness();
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.match(text(tree), /待用人部门发起约面/);
  assert.doesNotMatch(text(tree), /其他 HR 跟进|去约面待办认领/);
  assert.equal(button(tree, "团队进度").props["aria-pressed"], true);
  assert.equal(rosterButton(tree, "何**"), undefined);
  page = pageResult([{ ...row, version: 2 }], { total: 1 });
  h.watchers.at(-1).accept(accessFor(page));
  tree = await h.settle();
  assert.match(text(tree), /处理约面（1）.*何\*\*.*待认领/);
  assert.doesNotMatch(text(tree), /去约面待办认领/);
  assert.equal(rosterButton(tree, "何**"), undefined);
  h.unmount();
  env.windowMock.location.search = "?applicationId=a2";
  env.windowMock.location.hash = "#schedule";
  h = harness();
  tree = await h.settle();
  const queue = flat(tree).find(el => el.props?.onClaimConflict);
  assert.equal(queue?.props.applicationId, "a2");
  assert.doesNotMatch(text(tree), /其他 HR 跟进|查看所有约面/);
  assert.equal(h.calls.update.length, 0);
  h.unmount();
  env.windowMock.location.hash = "#preview";
  h = harness();
  tree = await h.settle();
  assert.ok(flat(tree).some(el => el.props?.href === "#schedule" && text(el) === "去约面待办认领"));
  assert.equal(panelsNode(tree, h.Panels), undefined);
  page = pageResult([makeEntry(2, { teamReview: true, version: 3 })], { total: 1 });
  h.watchers.at(-1).accept(accessFor(page));
  tree = await h.settle();
  assert.equal(panelsNode(tree, h.Panels)?.props.entry.candidateId, "c2");
  assert.equal(h.calls.update.length, 0);
});

test("抢单反馈只在名单重新授权、负责人和投递版本相符时保留", async t => {
  const env = environment();
  const row = makeEntry(1, { teamReview: true, version: 5 });
  const win = env.windowMock;
  win.location.search = "?" + new URLSearchParams({ applicationId: row.applicationId });
  win.location.hash = "#schedule";
  win.location.href = "http://local/recruitment" + win.location.search + win.location.hash;
  let page = pageResult([row], { total: 1 });
  const h = createHarness({
    workspace: { id: "org", role: "hr" },
    read: async () => page,
    access: async () => accessFor(page),
  });
  t.after(() => { h.unmount(); env.restore(); });
  const before = await h.settle();
  const queue = flat(before).find(el => el.props?.onClaimConflict);
  assert.ok(queue);
  const conflict = { enterpriseId: "org", applicationId: row.applicationId, version: 6,
    text: "该候选人已由 HR 方雨欣认领。请刷新待办。" };
  const update = async (version, managedByAnotherHr) => {
    page = pageResult([{ ...row, version, managedByAnotherHr }], { total: 1 });
    h.watchers.at(-1).accept(accessFor(page));
    return h.settle();
  };
  const changed = await update(6, true);
  assert.match(text(changed), /其他 HR 跟进/);
  assert.ok(!flat(changed).some(el => el.props?.onClaimConflict));
  queue.props.onClaimConflict(conflict);
  const refusal = await h.settle();
  assert.match(text(refusal), /方雨欣认领/);
  assert.ok(text(refusal).includes(row.name) && text(refusal).includes(row.jobTitle));
  const retry = flat(refusal).find(el => el.type === "a" && text(el) === "查看所有约面");
  assert.equal(retry?.props.href, "/recruitment?queue=all#schedule");
  assert.doesNotMatch(text(await update(7, true)), /方雨欣/);
  const released = await update(8, false);
  assert.ok(flat(released).some(el => el.props?.onClaimConflict));
  assert.doesNotMatch(text(released), /方雨欣|其他 HR 跟进|查看所有约面/);
});

test("HR 的面试确认和评分分开计数，尚无评分表时也要先确认结束", async t => {
  const env = environment();
  env.windowMock.location.hash = "#score";
  const round = { roundNumber: 1, status: "pending", startsAt: "2020-06-01T09:00:00Z" };
  const rows = [
    makeEntry(1, { teamReview: true, rounds: [{ ...round, ratings: null }] }),
    makeEntry(2, { teamReview: true, rounds: [{ ...round, ratings: {
      technical: { status: "pending", interviewFinished: false },
      hr: { status: "pending", interviewFinished: true },
    } }] }),
  ];
  const page = pageResult(rows, { total: 2 });
  const h = createHarness({ read: async () => page, access: async () => accessFor(page) });
  t.after(() => { h.unmount(); env.restore(); });
  const tree = await h.settle();
  assert.match(text(tree), /待确认结束 1 份 · 待评分 1 份/);
  assert.match(text(rosterButton(tree, "候选人1")), /一面 · 待确认结束/);
  assert.match(text(rosterButton(tree, "候选人2")), /一面 · 待评分/);
  assert.equal(h.calls.update.length, 0);
});

test("HR 空页只按真实可认领数提示，不把需改期、已认领或读取失败当成可领", async t => {
  const env = environment();
  let counts = { pendingSchedule: 4, queued: 2 };
  const empty = pageResult([], { total: 0 });
  const h = createHarness({
    workspace: { id: "org", role: "hr" },
    read: async () => empty, access: async () => accessFor(empty),
    stats: async () => { if (!counts) throw new Error("offline"); return counts; },
  });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.ok(button(tree, "查看团队进度（2 份约面待认领）"));
  for (counts of [{ pendingSchedule: 2, queued: 0 }, { pendingSchedule: 0, queued: 0 }, null]) {
    button(tree, "刷新名单").props.onClick();
    tree = await h.settle();
    assert.ok(button(tree, "查看团队进度"));
    assert.doesNotMatch(text(tree), /待认领/);
  }
  assert.equal(h.calls.update.length, 0);
});

test("约面名单按真实阶段计数，已安排的旧投递按时间排序，不计入待安排", async t => {
  const env = environment();
  env.windowMock.location.hash = "#schedule";
  const planned = (n, hour) => makeEntry(n, { stage: "interview", teamReview: false, rounds: [
    { roundNumber: 1, status: "pending", startsAt: `2099-01-02T${hour}:00:00Z`, scores: null },
  ] });
  const page = pageResult([planned(1, 16), makeEntry(2, { stage: "arrange" }), planned(3, 12),
    makeEntry(4, { stage: "arrange", teamReview: true }), makeEntry(5, { stage: "feedback" })], { total: 5 });
  const h = createHarness({ read: async () => page, access: async () => accessFor(page) });
  t.after(() => { h.unmount(); env.restore(); });
  const tree = await h.settle();
  assert.match(text(tree), /本页已安排 2 场 · 本页待安排 1 份/);
  const list = flat(tree).find(node => node.props?.["aria-label"] === "候选人名单");
  assert.match(text(list), /候选人3.*2099.*候选人1.*2099.*候选人2/);
  assert.doesNotMatch(text(list), /候选人4/);
});

test("日程只去掉同一投递同一轮，保留同人另一岗、其他轮、待安排和筛选", async t => {
  const env = environment();
  env.windowMock.location.hash = "#schedule";
  const planned = (n, roundNumber) => makeEntry(n, { candidateId: "s1", stage: "interview", teamReview: false,
    rounds: [{ roundNumber, status: "pending", startsAt: "2099-01-02T15:00:00Z", scores: null }] });
  const page = pageResult([planned(1, 1), planned(2, 1), planned(3, 2), makeEntry(4, { stage: "arrange" })], { total: 4 });
  const h = createHarness({ workspace: { id: "org", role: "hr" }, read: async () => page, access: async () => accessFor(page) });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  const report = flat(tree).find(node => node.props?.onScheduledRounds).props.onScheduledRounds;
  report(new Set(["a1:1", "a3:1"]));
  tree = await h.settle();
  assert.match(text(tree), /本页已安排 2 场 · 本页待安排 1 份/);
  assert.ok(select(tree) && input(tree));
  assert.ok(!rosterButton(tree, "候选人1") && rosterButton(tree, "候选人2") && rosterButton(tree, "候选人3"));
  assert.ok(rosterButton(tree, "候选人4"));
  report(new Set());
  tree = await h.settle();
  assert.ok(rosterButton(tree, "候选人1"));
  assert.equal(h.calls.update.length, 0);
});

test("只有当前轮双方交齐、尚未交建议时才提示等用人部门，并保留查看双方评分", async t => {
  const env = environment();
  env.windowMock.location.hash = "#score";
  env.windowMock.location.search = "?applicationId=a1";
  const round = { roundNumber: 1, status: "submitted", startsAt: "2020-06-01T09:00:00Z",
    ratings: { technical: { status: "submitted" }, hr: { status: "submitted" } } };
  let page = pageResult([makeEntry(1, { teamReview: true, rounds: [round] })], { total: 1 });
  const h = createHarness({ read: async () => page, access: async () => accessFor(page) });
  t.after(() => { h.unmount(); env.restore(); });
  const tree = await h.settle();
  assert.match(text(tree), /已评分，等用人部门提交建议.*查看双方评分/);
  assert.doesNotMatch(text(tree), /暂无待评分/);
  for (const [i, extra] of [{ reviewDecision: "passed" }, { archived: true },
    { finalResult: { kind: "passed", at: "2026-10-15" } }, { teamReview: false }].entries()) {
    page = pageResult([makeEntry(1, { teamReview: true, rounds: [round], version: i + 2, ...extra })], { total: 1 });
    h.watchers.at(-1).accept(accessFor(page));
    const after = await h.settle();
    assert.doesNotMatch(text(after), /等用人部门提交建议/);
  }
});
