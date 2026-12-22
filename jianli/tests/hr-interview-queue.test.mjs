// V3 面试队列、岗位分工与共享 scheduling API 的本地行为回归。
// 旧版招聘台动作测试保留在 recruitment-paging / recruitment-v3，这里只覆盖新流程。
import test from "node:test";
import assert from "node:assert/strict";
import * as recruitment from "../src/lib/recruitment.ts";
import * as interviewRounds from "../src/lib/interview-rounds.ts";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import { transform } from "sucrase";

const require = createRequire(import.meta.url);
const runtime = require("react/jsx-runtime");

function loadTs(file, bindings = {}) {
  const src = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
  const { code } = transform(src, { transforms: ["typescript", "imports"] });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(key => {
    assert.ok(Object.hasOwn(bindings, key), "Unexpected dependency: " + key);
    return bindings[key];
  }, mod, mod.exports);
  return mod.exports;
}

function compileTsx(file, modules) {
  const src = readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
  const { code } = transform(src, {
    transforms: ["typescript", "jsx", "imports"],
    jsxRuntime: "automatic",
    production: true,
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(key => {
    assert.ok(Object.hasOwn(modules, key), "Unexpected component dependency: " + key);
    return modules[key];
  }, mod, mod.exports);
  return mod.exports;
}

const workspaceStore = loadTs("lib/workspace.ts");

// Minimal hook runtime with per-component-instance state so nested components
// (RequestDetail, RequestCard, ...) can be exercised directly in the VM.
function makeVm() {
  const instances = new Map();
  const effectQueue = [];
  let current = null;
  let rerender = false;
  let rootComponent = null;
  let rootProps = null;
  const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) &&
    a.length === b.length && a.every((value, index) => Object.is(value, b[index]));

  const hooks = {
    useState(initial) {
      const inst = current;
      const index = inst.cursor++;
      const cell = inst.hooks[index] ??= {
        value: typeof initial === "function" ? initial() : initial,
      };
      return [cell.value, next => {
        const value = typeof next === "function" ? next(cell.value) : next;
        if (!Object.is(cell.value, value)) {
          cell.value = value;
          rerender = true;
        }
      }];
    },
    useRef(initial) {
      const inst = current;
      const index = inst.cursor++;
      return inst.hooks[index] ??= { current: initial };
    },
    useCallback(fn, deps) {
      const inst = current;
      const index = inst.cursor++;
      const cell = inst.hooks[index];
      if (!cell || !sameDeps(cell.deps, deps)) inst.hooks[index] = { deps, value: fn };
      return inst.hooks[index].value;
    },
    useEffect(fn, deps) {
      const inst = current;
      const index = inst.cursor++;
      const cell = inst.hooks[index];
      if (!cell || !sameDeps(cell.deps, deps)) {
        inst.hooks[index] = { deps, cleanup: cell?.cleanup };
        effectQueue.push({ inst, index, fn, cleanup: cell?.cleanup });
      }
    },
    useId() {
      const inst = current;
      const index = inst.cursor++;
      const cell = inst.hooks[index] ??= { value: ":r0:" };
      return cell.value;
    },
  };

  function expand(node, path) {
    if (node === null || node === undefined || typeof node === "boolean") return node;
    if (typeof node === "string" || typeof node === "number") return node;
    if (Array.isArray(node)) {
      return node.map((child, index) => {
        const key = child && typeof child === "object" && child.key != null
          ? "k" + child.key : String(index);
        return expand(child, path + "/" + key);
      });
    }
    if (typeof node.type === "function") {
      const instPath = path + "/" + (node.type.name || "component") +
        (node.key != null ? ":" + node.key : "");
      let inst = instances.get(instPath);
      if (!inst) {
        inst = { hooks: [], cursor: 0 };
        instances.set(instPath, inst);
      }
      const saved = current;
      current = inst;
      inst.cursor = 0;
      const rendered = node.type(node.props ?? {});
      current = saved;
      return expand(rendered, instPath + "/out");
    }
    if (node.props && Object.hasOwn(node.props, "children")) {
      const key = node.key != null ? "k" + node.key : "";
      const children = expand(node.props.children, path + "/" + String(node.type) + key);
      return { ...node, props: { ...node.props, children } };
    }
    return node;
  }

  function renderTree() {
    effectQueue.length = 0;
    rerender = false;
    return expand(runtime.jsx(rootComponent, rootProps), "root");
  }

  async function settle() {
    let tree = null;
    for (let round = 0; round < 30; round++) {
      tree = renderTree();
      const pending = effectQueue.splice(0);
      for (const effect of pending) {
        try {
          effect.cleanup?.();
        } catch {
          // Cleanup failures must not mask the behavior under test.
        }
        const cleanup = effect.fn();
        if (effect.inst.hooks[effect.index]) {
          effect.inst.hooks[effect.index].cleanup = cleanup;
        }
      }
      await nextTurn();
      if (!rerender && effectQueue.length === 0) return tree;
    }
    return tree;
  }

  function mount(component, props) {
    rootComponent = component;
    rootProps = props;
    return {
      settle,
      unmount() {
        for (const inst of instances.values()) {
          for (const cell of inst.hooks) {
            if (cell && typeof cell.cleanup === "function") {
              try {
                cell.cleanup();
              } catch {
                // Ignore cleanup errors while tearing down the VM.
              }
              cell.cleanup = undefined;
            }
          }
        }
        effectQueue.length = 0;
      },
    };
  }

  return { hooks, mount };
}

const cssModule = new Proxy({}, { get: (_, key) => String(key) });
const flat = node => node == null || typeof node !== "object"
  ? []
  : Array.isArray(node)
    ? node.flatMap(flat)
    : [node, ...flat(node.props?.children)];
const text = node => typeof node === "string" || typeof node === "number"
  ? String(node)
  : Array.isArray(node)
    ? node.map(text).join("")
    : node && typeof node === "object"
      ? text(node.props?.children)
      : "";
const buttonByText = (tree, label) =>
  flat(tree).find(node => node.type === "button" && text(node) === label);
const requestButton = (tree, label) =>
  flat(tree).find(node => node.type === "button" &&
    typeof node.props?.["aria-pressed"] === "boolean" && text(node).includes(label));
const pressedButtons = tree =>
  flat(tree).filter(node => node.type === "button" && node.props?.["aria-pressed"] === true);
const nodesByRole = (tree, role) =>
  flat(tree).filter(node => node.props?.role === role);
const formByLabel = (tree, label) =>
  flat(tree).find(node => node.type === "form" && node.props?.["aria-label"] === label);
const inputByName = (scope, name) =>
  flat(scope).find(node => node.type === "input" && node.props?.name === name);
const selectBySuffix = (tree, suffix) =>
  flat(tree).find(node => node.type === "select" &&
    typeof node.props?.id === "string" && node.props.id.endsWith(suffix));
const formForSelect = (tree, suffix) =>
  flat(tree).find(node => node.type === "form" && flat(node).some(child =>
    child.type === "select" && typeof child.props?.id === "string" &&
    child.props.id.endsWith(suffix)));
const optionsOf = select => flat(select)
  .filter(node => node.type === "option")
  .map(node => ({ value: node.props?.value, text: text(node) }));

function environment({ search = "", confirm = () => true } = {}) {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const listeners = { window: new Map(), document: new Map() };
  const confirmCalls = [];
  const add = (map, type, fn) => {
    const set = map.get(type) ?? new Set();
    map.set(type, set);
    set.add(fn);
  };
  const remove = (map, type, fn) => { map.get(type)?.delete(fn); };
  const timeouts = new Map();
  const intervals = new Map();
  let nextTimeout = 1;
  let nextInterval = 1;
  const historyCalls = [];
  const location = {
    search,
    pathname: "/recruitment",
    hash: "",
    href: "http://127.0.0.1/recruitment" + search,
  };
  const windowMock = {
    location,
    confirm(message) {
      confirmCalls.push(String(message));
      return confirm(message);
    },
    history: {
      state: null,
      replaceState(state, title, url) {
        historyCalls.push([state, title, url]);
        const parsed = new URL(url, "http://127.0.0.1");
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
        location.href = parsed.href;
      },
    },
    addEventListener: (type, fn) => add(listeners.window, type, fn),
    removeEventListener: (type, fn) => remove(listeners.window, type, fn),
    setTimeout: (fn, ms) => {
      const id = nextTimeout++;
      timeouts.set(id, { fn, ms });
      return id;
    },
    clearTimeout: id => { timeouts.delete(id); },
    setInterval: (fn, ms) => {
      const id = nextInterval++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval: id => { intervals.delete(id); },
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
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { onLine: true },
    });
  } catch {
    // Node's navigator may already satisfy the onLine check.
  }
  return {
    historyCalls,
    confirmCalls,
    intervals,
    restore() {
      globalThis.window = originalWindow;
      globalThis.document = originalDocument;
      try {
        if (navigatorDescriptor) {
          Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
        } else {
          delete globalThis.navigator;
        }
      } catch {
        // Ignore non-configurable host navigator.
      }
    },
  };
}

function withSessionStorage(t) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const values = new Map();
  const storage = {
    getItem: key => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); },
    clear: () => { values.clear(); },
  };
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    value: storage,
  });
  t.after(() => {
    if (descriptor) Object.defineProperty(globalThis, "sessionStorage", descriptor);
    else delete globalThis.sessionStorage;
  });
  return storage;
}

function createQueueHarness(props, handlers = {}) {
  const calls = { listRequests: [], requestStats: 0, staff: [], actRequest: [] };
  const scheduling = {
    listRequests: (...args) => {
      calls.listRequests.push(args);
      return handlers.listRequests ? handlers.listRequests(...args) : Promise.resolve([]);
    },
    requestStats: () => {
      calls.requestStats++;
      return handlers.requestStats ? handlers.requestStats() : Promise.resolve(null);
    },
    staff: (...args) => {
      calls.staff.push(args);
      return handlers.staff ? handlers.staff(...args) : Promise.resolve([]);
    },
    actRequest: (...args) => {
      calls.actRequest.push(args);
      return handlers.actRequest ? handlers.actRequest(...args) : Promise.resolve(null);
    },
  };
  const vm = makeVm();
  const component = compileTsx("components/HrInterviewQueue.tsx", {
    "react": vm.hooks,
    "react/jsx-runtime": runtime,
    "@/lib/scheduling": scheduling,
    "@/lib/interview-rounds": interviewRounds,
    "./InterviewRatings": compileTsx("components/InterviewRatings.tsx", {
      "react": vm.hooks, "react/jsx-runtime": runtime,
      "@/lib/scheduling": scheduling, "@/lib/interview-rounds": interviewRounds,
      "@/lib/recruitment": recruitment,
      "./InterviewRatings.module.css": { __esModule: true, default: cssModule },
    }),
    "./HrInterviewQueue.module.css": { __esModule: true, default: cssModule },
  }).default;
  return { calls, ...vm.mount(component, props) };
}

test("负责的岗位只列出该岗可处理记录，零投递和分工变化分别提示", async t => {
  const env = environment();
  const vm = makeVm();
  const job = { jobId: "chosen", enterpriseId: "company", departmentName: "研发部", title: "数据开发", status: "published" };
  let jobs = [job];
  const tickets = [{ applicationId: "outside", jobId: "other", state: "mine", candidateName: "其他岗位" }];
  const component = compileTsx("components/ReviewQueue.tsx", {
    "next/link": { __esModule: true, default: "a" },
    "react": vm.hooks, "react/jsx-runtime": runtime, "@/lib/interview-rounds": interviewRounds,
    "./ReviewQueue.module.css": { __esModule: true, default: cssModule },
    "@/lib/departments": { reviewTickets: async (...args) => {
      assert.deepEqual(args, [], "岗位个人名册不含未认领投递，必须从授权队列筛选");
      return tickets;
    } },
    "@/lib/scheduling": { workspaceJobs: async () => jobs, staff: async () => [], listRequests: async () => [] },
  }).default;
  const h = vm.mount(component, { userId: "reviewer", workspace: { id: "company", role: "reviewer" }, jobId: job.jobId });
  t.after(() => { h.unmount(); env.restore(); });
  const refresh = () => { for (const timer of env.intervals.values()) timer.fn(); return h.settle(); };
  let tree = await h.settle();
  assert.match(text(tree), /数据开发.*已发布.*当前可处理 0 条投递.*暂无待处理投递/);
  assert.match(text(tree), /部门待办 0.*我负责的 0.*待评分 0.*已归档记录不在这里显示/);
  assert.ok(flat(tree).some(node => node.props?.href === "/jobs/mine"));
  assert.doesNotMatch(text(tree), /去我负责的|其他岗位/);
  tickets.push({ ...job, jobTitle: job.title, applicationId: "a", state: "available", candidateName: "未认领姓名" },
    { ...job, jobTitle: job.title, applicationId: "b", state: "mine", candidateName: "本人投递" });
  tree = await refresh();
  assert.match(text(tree), /当前可处理 2 条投递.*部门待办 1.*我负责的 1.*认领后显示姓名/);
  assert.doesNotMatch(text(tree), /未认领姓名|其他岗位/);
  jobs = [{ ...job, enterpriseId: "different" }];
  tree = await refresh();
  assert.match(text(tree), /当前分工中没有这个岗位/);
  assert.doesNotMatch(text(tree), /数据开发|认领并继续|暂无待处理投递/);
});

test("同岗位待办逐行展示，面试进度按本人的投递和岗位匹配，撤权后清空", async t => {
  const env = environment();
  const vm = makeVm();
  const submittedAt = "2026-12-20T02:45:03Z";
  const tickets = Array.from({ length: 4 }, (_, index) => ({
    applicationId: "a0000000-1234-4321-abcd-00000000000" + index,
    jobId: "job", jobTitle: "后端实习生", submittedAt, departmentName: "技术部", version: index + 1,
    state: index < 2 ? "available" : "mine", candidateName: "不应出现在待办",
  }));
  let revoked = false;
  const reads = [];
  const component = compileTsx("components/ReviewQueue.tsx", {
    "next/link": { __esModule: true, default: "a" },
    "react": vm.hooks, "react/jsx-runtime": runtime, "@/lib/interview-rounds": interviewRounds,
    "./ReviewQueue.module.css": { __esModule: true, default: cssModule },
    "@/lib/departments": { reviewTickets: async () => tickets },
    "@/lib/scheduling": {
      staff: async () => [
        { userId: "team", role: "reviewer", departmentId: "dev", displayName: "本部门同事" },
        { userId: "other", role: "reviewer", departmentId: "other", displayName: "其他部门" },
      ],
      listRequests: async (...args) => {
        reads.push(args);
        if (revoked) throw Object.assign(new Error("revoked"), { status: 403 });
        return [
          { ...tickets[2], roundNumber: 1, status: "completed" },
          { ...tickets[3], roundNumber: 1, status: "needs_update" },
          { ...tickets[2], roundNumber: 2, status: "invited", startsAt: "2020-01-01T08:00:00Z" },
          { ...tickets[2], jobId: "other-job", roundNumber: 3, status: "completed" },
        ];
      },
    },
  }).default;
  const h = vm.mount(component, { userId: "reviewer", workspace: { id: "enterprise", name: "云栈科技", role: "reviewer", departmentId: "dev", departmentName: "研发部" } });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  const rows = view => flat(view).filter(node => node.type === "tbody");
  const pageTitle = view => text(flat(view).find(node => node.type === "h1"));
  assert.equal(pageTitle(tree), "核验工作区");
  assert.match(text(tree), /云栈科技 · 研发部 · 当前可处理 4 条投递/);
  assert.equal(flat(tree).filter(node => node.type === "button" && text(node) === "刷新待办").length, 1);
  assert.doesNotMatch(text(tree), /核验队列/);
  assert.equal(flat(tree).filter(node => node.type === "table").length, 1);
  assert.equal(rows(tree).length, 2);
  assert.notEqual(text(rows(tree)[0]), text(rows(tree)[1]), "同岗同秒的匿名投递也能按行区分");
  assert.match(text(rows(tree)[0]), /认领后显示姓名|姓名未提供/);
  assert.equal(flat(tree).filter(node => node.type === "button" && text(node) === "认领并继续").length, 2);
  assert.doesNotMatch(text(tree), /上一项|下一项|不应出现|a0000000-1234/);
  assert.deepEqual(reads, [[]]);
  assert.match(text(tree), /部门待办 2.*我负责的 2.*待评分 1/);
  buttonByText(tree, "我负责的 2").props.onClick();
  tree = await h.settle();
  assert.equal(pageTitle(tree), "核验工作区");
  assert.equal(flat(tree).filter(node => node.props?.role === "tab").length, 3);
  assert.equal(flat(tree).find(node => node.props?.role === "tabpanel").props["aria-labelledby"], "review-queue-tab-mine");
  assert.equal(flat(tree).filter(node => node.props?.role === "tab" && node.props["aria-selected"]).length, 1);
  assert.deepEqual(reads, [[]], "多行进度只读一次");
  const [first, second] = rows(tree);
  assert.match(text(first), /二面 · 待评分.*已完成 1 轮.*填写评分/);
  assert.doesNotMatch(text(first), /三面|补充可约时间/);
  assert.match(text(second), /一面 · 待补充时间.*补充可约时间/);
  assert.ok(flat(first).find(node => node.type === "a").props.href.includes(tickets[2].applicationId));
  buttonByText(second, "转交同事").props.onClick();
  tree = await h.settle();
  assert.doesNotMatch(text(rows(tree)[0]), /本部门同事/);
  assert.match(text(rows(tree)[1]), /本部门同事/);
  assert.doesNotMatch(text(tree), /其他部门/);
  revoked = true;
  for (const timer of env.intervals.values()) timer.fn();
  tree = await h.settle();
  assert.match(text(tree), /当前授权已失效/);
  assert.equal(rows(tree).length, 0);
});

function createAssignmentHarness({ user }, handlers = {}) {
  const calls = { departments: [], workspaceJobs: 0, assignJob: [] };
  const departmentsApi = {
    departments: (...args) => {
      calls.departments.push(args);
      return handlers.departments ? handlers.departments(...args) : Promise.resolve([]);
    },
  };
  const scheduling = {
    workspaceJobs: () => {
      calls.workspaceJobs++;
      return handlers.workspaceJobs ? handlers.workspaceJobs() : Promise.resolve([]);
    },
    assignJob: (...args) => {
      calls.assignJob.push(args);
      return handlers.assignJob ? handlers.assignJob(...args) : Promise.resolve(null);
    },
  };
  const vm = makeVm();
  const component = compileTsx("components/JobAssignments.tsx", {
    "react": vm.hooks,
    "react/jsx-runtime": runtime,
    "@/lib/workspace": workspaceStore,
    "@/lib/departments": departmentsApi,
    "@/lib/scheduling": scheduling,
    "./AuthProvider": { useAuth: () => ({ user }) },
    "./JobAssignments.module.css": { __esModule: true, default: cssModule },
  }).default;
  return { calls, ...vm.mount(component, {}) };
}

test("scheduling API uses flat contract paths, JSON bodies and allows a null action result", async () => {
  const calls = [];
  const responses = [
    [{ id: "r1" }],
    [{ id: "r2" }],
    { id: "created", version: 1 },
    null,
    [{ userId: "hr-1", displayName: "王HR", role: "hr" }],
    [{ jobId: "j1", enterpriseId: "e1", title: "研发", status: "published", departmentId: null, hrId: null, version: 1 }],
    { jobId: "j1", enterpriseId: "e1", title: "研发", status: "published", departmentId: "dep-1", hrId: "hr-1", version: 2 },
    { total: 1, queued: 1, overdue: 0, medianClaimMinutes: null, medianInviteMinutes: null, confirmed: 0, firstPass: 0 },
  ];
  const client = {
    request: async (path, init) => {
      calls.push([path, init]);
      return responses.shift();
    },
  };
  const api = loadTs("lib/scheduling.ts", { "@/lib/api/client": client });
  const form = {
    version: 3, roundNumber: 1, hrId: null, format: "video", durationMin: 45,
    preferredSlots: ["2026-12-25T10:00:00.000Z"], focusEvidenceIds: ["e1"],
    internalNote: "内部备注", urgent: false,
  };
  const action = { version: 3, action: "claim" };

  assert.deepEqual(await api.listRequests(), [{ id: "r1" }]);
  assert.equal(calls[0][0], "/interview-requests");
  assert.equal(calls[0][1], undefined);
  assert.deepEqual(await api.listRequests("app 1/2"), [{ id: "r2" }]);
  assert.equal(calls[1][0], "/interview-requests?applicationId=app%201%2F2");

  assert.deepEqual(await api.createRequest("app 1", form), { id: "created", version: 1 });
  assert.equal(calls[2][0], "/applications/app%201/interview-requests");
  assert.equal(calls[2][1].method, "POST");
  assert.equal(calls[2][1].headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(calls[2][1].body), form);

  assert.equal(await api.actRequest("req/1", action), null);
  assert.equal(calls[3][0], "/interview-requests/req%2F1/actions");
  assert.equal(calls[3][1].method, "POST");
  assert.deepEqual(JSON.parse(calls[3][1].body), action);

  assert.deepEqual(await api.staff("ent 1"), [{ userId: "hr-1", displayName: "王HR", role: "hr" }]);
  assert.equal(calls[4][0], "/enterprises/ent%201/staff");
  assert.equal(calls[4][1], undefined);

  assert.equal((await api.workspaceJobs())[0].jobId, "j1");
  assert.equal(calls[5][0], "/workspace/jobs");
  assert.equal(calls[5][1], undefined);

  const assignment = { version: 1, departmentId: "dep-1", hrId: "hr-1" };
  assert.equal((await api.assignJob("job/1", assignment)).version, 2);
  assert.equal(calls[6][0], "/workspace/jobs/job%2F1");
  assert.equal(calls[6][1].method, "PUT");
  assert.deepEqual(JSON.parse(calls[6][1].body), assignment);

  assert.equal((await api.requestStats()).total, 1);
  assert.equal(calls[7][0], "/interview-requests/stats");
  assert.equal(calls[7][1], undefined);
});

test("HR queue is inactive outside an HR workspace", async t => {
  const env = environment();
  const h = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "reviewer", name: "星河", code: "C" },
  });
  t.after(() => { h.unmount(); env.restore(); });
  assert.equal(await h.settle(), null);
  assert.equal(h.calls.listRequests.length, 0);
  assert.equal(h.calls.requestStats, 0);
  assert.equal(h.calls.staff.length, 0);
});

test("HR 从个人详情打开约面只读取该投递，直接选中最近一轮", async t => {
  const env = environment();
  const h = createQueueHarness({
    userId: "hr-1", applicationId: "app-2",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: async id => [{
      id: "req-7", applicationId: id, jobId: "job-2", jobTitle: "前端开发", candidateName: "丁宁",
      version: 1, roundNumber: 1, status: "completed", format: "video", durationMin: 45,
      assigneeHrId: "hr-1", preferredSlots: [], focusLabels: [], startsAt: "2026-12-19T01:00:00Z",
    }],
  });
  t.after(() => { h.unmount(); env.restore(); });
  const tree = await h.settle();
  assert.deepEqual(h.calls.listRequests, [["app-2"]]);
  assert.equal(h.calls.requestStats, 0);
  assert.match(text(tree), /丁宁/);
  assert.match(text(tree), /约面历史.*已评分/);
  assert.equal(buttonByText(tree, "返回待办").props["aria-pressed"], true);
  assert.doesNotMatch(text(tree), /暂无待约面/);
  assert.deepEqual(flat(tree).filter(node => node.type === "a").map(node => [text(node), node.props.href]),
    [["查看结果", "/recruitment?applicationId=app-2#results"]]);
  assert.doesNotMatch(text(tree), /打开第一条请求|选择一条约面|查看最终结果|查看面试结果/);
});

const pastRequest = {
  id: "finished", applicationId: "app-77", jobId: "job-77", jobTitle: "开发工程师",
  candidateName: "丁宁", version: 2, roundNumber: 1, status: "completed", format: "video",
  assigneeHrId: "hr-1", internalNote: "不显示历史备注", startsAt: "2026-12-19T01:00:00Z",
};

test("HR 只看到自己负责的历史，默认收起，已取消不显示结果入口", async t => {
  const env = environment();
  const h = createQueueHarness({
    userId: "hr-1", workspace: { id: "ent-1", role: "hr" },
    renderHeader: actions => runtime.jsx("header", { "data-toolbar": true, children: actions }),
  }, {
    requestStats: async () => ({ total: 2, queued: 0, pendingSchedule: 0, medianClaimMinutes: 7 }),
    listRequests: async () => [
      pastRequest,
      { ...pastRequest, id: "cancel", status: "cancelled", applicationId: "cancelled-app" },
      { ...pastRequest, id: "revoked", status: "revoked", candidateName: "已撤权" },
      { ...pastRequest, id: "another", assigneeHrId: "hr-2", candidateName: "同事的人选" },
      { ...pastRequest, id: "unassigned", assigneeHrId: null, candidateName: "无人负责的历史" },
    ],
  });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  const heading = flat(tree).find(node => node.props?.["data-toolbar"]);
  assert.match(text(heading), /查看历史 2 条刷新约面/);
  assert.match(text(tree), /暂无待约面.*查看候选人名单/);
  assert.doesNotMatch(text(tree), /处理统计|丁宁|已取消|查看结果/);
  buttonByText(heading, "查看历史 2 条").props.onClick();
  tree = await h.settle();
  assert.match(text(tree), /返回待办.*约面历史.*已评分.*已取消/);
  assert.doesNotMatch(text(tree), /暂无待约面|处理统计/);
  assert.doesNotMatch(text(tree), /已撤权|同事的人选|无人负责|打开第一条请求|选一位候选人|历史备注/);
  assert.deepEqual(flat(tree).filter(node => node.type === "a").map(node => node.props.href),
    ["/recruitment?applicationId=app-77#results"]);
  buttonByText(tree, "返回待办").props.onClick();
  tree = await h.settle();
  assert.match(text(tree), /暂无待约面/);
  assert.doesNotMatch(text(tree), /丁宁|处理统计/);
  assert.equal(h.calls.listRequests.length, 1);
  assert.equal(h.calls.actRequest.length, 0);
});

test("已评分后待交接的记录只在历史内认领，成功后才可查看结果", async t => {
  const env = environment();
  let request = { ...pastRequest, status: "queued", historyClaim: true, teamReview: true,
    assigneeHrId: null, candidateName: "丁**", startsAt: null };
  const h = createQueueHarness({ userId: "hr-1", workspace: { id: "ent-1", role: "hr" } }, {
    listRequests: async () => [request],
    requestStats: async () => ({ total: 1, pendingSchedule: 0 }),
    actRequest: async () => { request = pastRequest; return request; },
  });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.match(text(tree), /查看历史 1 条.*暂无待约面/);
  assert.doesNotMatch(text(tree), /处理统计|待认领|打开第一条请求|丁宁|接手历史记录/);
  buttonByText(tree, "查看历史 1 条").props.onClick();
  tree = await h.settle();
  assert.match(text(tree), /丁\*\*.*接手后可查看结果/);
  assert.doesNotMatch(text(tree), /丁宁|历史备注|发送邀请/);
  assert.equal(flat(tree).some(node => node.type === "a"), false);
  buttonByText(tree, "接手历史记录").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest, [["finished", { action: "claim", version: 2 }]]);
  assert.match(text(tree), /已接手历史记录.*丁宁.*查看结果/);
  assert.equal(flat(tree).find(node => node.type === "a").props.href, "/recruitment?applicationId=app-77#results");
});

test("等待补充和已邀请可查看，不催办、不显示空统计或同事负责的约面", async t => {
  const env = environment();
  const h = createQueueHarness({ userId: "hr-1", workspace: { id: "ent-1", role: "hr" } }, {
    listRequests: async () => [
      { ...pastRequest, status: "needs_update" },
      { ...pastRequest, id: "inv", status: "invited", candidateName: "方梅" },
      { ...pastRequest, id: "other", status: "claimed", assigneeHrId: "hr-2", candidateName: "同事人选" },
    ],
    requestStats: async () => ({ total: 2, pendingSchedule: 0 }),
  });
  t.after(() => { h.unmount(); env.restore(); });
  const tree = await h.settle();
  assert.match(text(tree), /丁宁.*待用人部门补充.*方梅.*已邀请/);
  assert.doesNotMatch(text(tree), /同事人选|选一位候选人|处理统计|待约面|查看历史/);
  assert.equal(h.calls.actRequest.length, 0);
});

test("HR 历史深链精确定位，打开首条请求只选择进行中的记录", async t => {
  const env = environment({ search: "?requestId=finished" });
  const h = createQueueHarness({ userId: "hr-1", workspace: { id: "ent-1", role: "hr" } }, {
    listRequests: async () => [
      { ...pastRequest, id: "cancel", status: "cancelled", candidateName: "另一人" },
      pastRequest,
      { ...pastRequest, id: "pending", applicationId: "app-b", candidateName: "唐启", status: "claimed", startsAt: null },
    ],
  });
  t.after(() => { h.unmount(); env.restore(); });
  let tree = await h.settle();
  assert.equal(buttonByText(tree, "返回待办").props["aria-pressed"], true);
  assert.match(text(flat(tree).find(node => node.props?.["aria-current"])), /丁宁.*查看结果/);
  assert.doesNotMatch(text(tree), /暂无待约面/);
  assert.equal(requestButton(tree, "丁宁"), undefined);
  assert.equal(buttonByText(tree, "打开第一条请求"), undefined);
  buttonByText(tree, "返回待办").props.onClick();
  tree = await h.settle();
  assert.deepEqual(env.historyCalls.at(-1), [null, "", "/recruitment"]);
  assert.doesNotMatch(text(tree), /丁宁|查看结果/);
  buttonByText(tree, "打开第一条请求").props.onClick();
  tree = await h.settle();
  assert.equal(requestButton(tree, "唐启").props["aria-pressed"], true);
  assert.ok(formByLabel(tree, "发送面试邀请"));
  inputByName(formByLabel(tree, "发送面试邀请"), "location").props.onChange({ target: { value: "三楼" } });
  buttonByText(tree, "查看历史 2 条").props.onClick();
  tree = await h.settle();
  assert.ok(flat(tree).some(node => node.props?.hidden && formByLabel(node, "发送面试邀请")));
  buttonByText(tree, "返回待办").props.onClick();
  tree = await h.settle();
  assert.equal(inputByName(formByLabel(tree, "发送面试邀请"), "location").props.value, "三楼");
  assert.deepEqual(env.historyCalls.at(-1), [null, "", "/recruitment?requestId=pending"]);
  assert.equal(h.calls.actRequest.length, 0);
});

test("统计样本为空时保留待认领和超时任务，隐藏空统计", async t => {
  const env = environment();
  const h = createQueueHarness({
    userId: "hr-1", workspace: { id: "ent-1", role: "hr" },
  }, {
    requestStats: async () => ({ total: 0, queued: 0, overdue: 0, firstPass: 0,
      medianClaimMinutes: null, medianInviteMinutes: null, confirmed: 0 }),
    listRequests: async () => [{
      id: "req-a", status: "queued", jobTitle: "研发工程师", version: 2, roundNumber: 1,
      preferredSlots: [], focusLabels: [], overdue: true,
    }],
    staff: async () => [],
  });
  t.after(() => { h.unmount(); env.restore(); });
  const body = text(await h.settle());
  assert.doesNotMatch(body, /处理统计|中位时长/);
  assert.match(body, /待认领候选人.*超时 24 小时/);
  assert.equal(h.calls.actRequest.length, 0);
});

test("HR queue hides unclaimed candidate fields, claims with current version and clears on revocation", async t => {
  const env = environment();
  let listError = null;
  let queue = [
    {
      id: "req-1", applicationId: "app-1", jobId: "job-1", jobTitle: "研发工程师",
      version: 3, roundNumber: 1, status: "queued", format: "video", durationMin: 45,
      startsAt: null, location: null, createdAt: "2026-12-19T01:00:00.000Z",
      candidateName: "未认领前姓名", internalNote: "未认领前备注",
      preferredSlots: ["未认领前时段"], focusEvidenceIds: ["e1"], focusLabels: ["未认领前重点"],
      urgent: true, overdue: true, assigneeHrId: null, assigneeName: null,
    },
    {
      id: "req-2", applicationId: "app-2", jobId: "job-1", jobTitle: "设计实习生",
      version: 7, roundNumber: 2, status: "claimed", format: "onsite", durationMin: 60,
      startsAt: null, location: null, createdAt: "2026-12-19T02:00:00.000Z",
      candidateName: "李四", internalNote: "另一条内部备注",
      preferredSlots: ["2026-12-25T10:00:00.000Z"], focusEvidenceIds: ["e2"], focusLabels: ["作品集"],
      urgent: false, overdue: false, assigneeHrId: "hr-1", assigneeName: "王HR",
    },
  ];
  const staffRows = [
    { userId: "hr-1", displayName: "王HR", role: "hr" },
    { userId: "hr-2", displayName: "赵HR", role: "hr" },
    { userId: "rev-1", displayName: "用人部门", role: "reviewer" },
  ];
  const h = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => (listError ? Promise.reject(listError) : Promise.resolve(queue)),
    requestStats: () => Promise.resolve({
      total: 2, queued: 1, overdue: 1, medianClaimMinutes: 12.5,
      medianInviteMinutes: null, confirmed: 0, firstPass: 0,
    }),
    staff: () => Promise.resolve(staffRows),
    actRequest: async (id, payload) => {
      if (id === "req-1" && payload.action === "claim") {
        queue = [
          {
            ...queue[0], version: 4, status: "claimed", assigneeHrId: "hr-1", assigneeName: "王HR",
            candidateName: "候选人已认领", internalNote: "认领后可见备注",
            preferredSlots: ["2026-12-25T10:00:00.000Z"], focusLabels: ["项目证据"],
          },
          queue[1],
        ];
        return queue[0];
      }
      return null;
    },
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.listRequests.length, 1);
  assert.deepEqual(h.calls.listRequests[0], []);
  assert.equal(h.calls.requestStats, 1);
  assert.deepEqual(h.calls.staff[0], ["ent-1"]);
  assert.deepEqual([...env.intervals.values()].map(item => item.ms), [15_000]);
  assert.equal(h.calls.actRequest.length, 0, "loading the queue never performs an action");
  assert.equal(pressedButtons(tree).length, 0, "no request card is pressed before selection");
  const initialText = text(tree);
  assert.match(initialText, /待约面/);
  assert.match(initialText, /待认领候选人/);
  assert.match(initialText, /研发工程师 · 一面/);
  assert.doesNotMatch(initialText, /候选人信息待认领|认领后可查看候选人信息、时间偏好和内部备注。未认领前不展示候选人材料。/);
  assert.match(initialText, /12\.5 分钟/);
  assert.match(initialText, /邀请中位时长—/);
  assert.doesNotMatch(initialText, /未认领前姓名|未认领前备注|未认领前时段|未认领前重点/);
  assert.equal(buttonByText(tree, "认领"), undefined, "claim is absent until a request is selected");
  assert.equal(requestButton(tree, "待认领候选人").props["aria-pressed"], false);
  assert.equal(requestButton(tree, "李四").props["aria-pressed"], false);

  requestButton(tree, "待认领候选人").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0, "clicking a request only selects it");
  assert.equal(env.historyCalls.length, 1);
  assert.deepEqual(env.historyCalls[0], [null, "", "/recruitment?requestId=req-1"]);
  assert.equal(requestButton(tree, "待认领候选人").props["aria-pressed"], true);
  assert.equal(requestButton(tree, "李四").props["aria-pressed"], false);
  const queuedText = text(tree);
  assert.match(queuedText, /候选人信息待认领/);
  assert.match(queuedText, /研发工程师 · 一面/);
  assert.match(queuedText, /认领后可查看候选人信息、时间偏好和内部备注。未认领前不展示候选人材料。/);
  assert.doesNotMatch(queuedText, /未认领前姓名|未认领前备注|未认领前时段|未认领前重点/);
  assert.equal(buttonByText(tree, "认领").props.disabled, false);

  buttonByText(tree, "认领").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest[0], ["req-1", { action: "claim", version: 3 }]);
  assert.equal(h.calls.listRequests.length, 2);
  const claimedText = text(tree);
  assert.match(claimedText, /已认领面试请求。/);
  assert.match(claimedText, /候选人已认领/);
  assert.match(claimedText, /认领后可见备注/);
  assert.match(claimedText, /项目证据/);
  assert.ok(formByLabel(tree, "发送面试邀请"));

  listError = Object.assign(new Error("revoked"), { status: 403 });
  buttonByText(tree, "刷新约面").props.onClick();
  tree = await h.settle();
  const alertText = nodesByRole(tree, "alert").map(text).join("");
  assert.match(alertText, /当前授权已失效，无法读取面试请求。/);
  assert.ok(buttonByText(tree, "重新加载"));
  assert.doesNotMatch(text(tree), /候选人已认领|李四|待认领候选人/);
});

test("HR queue validates and sends invitations, then supports reschedule resend", async t => {
  const env = environment();
  const localTime = "2099-01-02T03:04";
  const startsAt = new Date(localTime).toISOString();
  let queue = [{
    id: "req-inv", applicationId: "app-1", jobId: "job-1", jobTitle: "研发工程师",
    version: 7, roundNumber: 1, status: "claimed", format: "phone", durationMin: 30,
    startsAt: null, location: null, createdAt: "2026-12-19T01:00:00.000Z",
    candidateName: "王五", internalNote: "内部备注",
    preferredSlots: ["1999-01-02T12:30:00Z", "2099-02-30T10:30", "2100-12-25", "周二下午", startsAt, "2099-03-01 16:00"], focusEvidenceIds: ["e1"], focusLabels: ["成果"],
    urgent: false, overdue: false, assigneeHrId: "hr-1", assigneeName: "王HR",
  }];
  const h = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve(queue),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([
      { userId: "hr-1", displayName: "王HR", role: "hr" },
      { userId: "hr-2", displayName: "赵HR", role: "hr" },
    ]),
    actRequest: async (id, payload) => {
      if (id === "req-inv" && payload.action === "invite") {
        queue = [{
          ...queue[0], version: 8, status: "invited",
          startsAt: payload.startsAt, location: payload.location,
          candidateMessage: payload.candidateMessage,
        }];
        return queue[0];
      }
      return null;
    },
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0);
  assert.equal(pressedButtons(tree).length, 0);
  assert.equal(formByLabel(tree, "发送面试邀请"), undefined, "no request detail opens by default");
  requestButton(tree, "王五").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0, "selecting a request does not send an invite");
  let form = formByLabel(tree, "发送面试邀请");
  assert.ok(form);
  assert.equal(inputByName(form, "startsAt").props.value, localTime, "默认选中第一条完整、有效且未过期的建议时间");
  const times = flat(tree).filter(node => node.type === "button" && text(node).includes("2099"));
  assert.equal(times.length, 2, "已过期、无效日期或含糊描述不可直接填入");
  assert.equal(times[0].props["aria-pressed"], true);
  assert.equal(times[1].props.type, "button");
  times[1].props.onClick();
  tree = await h.settle();
  form = formByLabel(tree, "发送面试邀请");
  assert.equal(inputByName(form, "startsAt").props.value, "2099-03-01T16:00");
  assert.equal(h.calls.actRequest.length, 0, "切换时段不会发送邀请");
  inputByName(form, "startsAt").props.onChange({ target: { value: "" } });
  tree = await h.settle();
  form = formByLabel(tree, "发送面试邀请");
  form.props.onSubmit({ preventDefault() {} });
  tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0);
  assert.match(nodesByRole(tree, "alert").map(text).join(""), /请选择面试时间。/);

  form = formByLabel(tree, "发送面试邀请");
  inputByName(form, "startsAt").props.onChange({ target: { value: localTime } });
  inputByName(form, "location").props.onChange({ target: { value: "A 会议室" } });
  inputByName(form, "candidateMessage").props.onChange({ target: { value: "请提前十分钟到" } });
  tree = await h.settle();
  for (const timer of env.intervals.values()) timer.fn();
  tree = await h.settle();
  form = formByLabel(tree, "发送面试邀请");
  assert.equal(inputByName(form, "startsAt").props.value, localTime, "自动刷新不覆盖 HR 手动修改");
  form.props.onSubmit({ preventDefault() {} });
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest[0], ["req-inv", {
    action: "invite", startsAt, location: "A 会议室",
    candidateMessage: "请提前十分钟到", version: 7,
  }]);
  assert.equal(env.confirmCalls.length, 1);
  assert.match(env.confirmCalls[0], /\n/);
  assert.match(env.confirmCalls[0], /确认发送面试邀请？/);
  assert.match(env.confirmCalls[0], /候选人：王五/);
  assert.match(env.confirmCalls[0], /岗位：研发工程师/);
  assert.match(env.confirmCalls[0], /轮次：一面/);
  assert.match(env.confirmCalls[0], /时间：2099/);
  assert.match(env.confirmCalls[0], /时长：30 分钟/);
  assert.match(env.confirmCalls[0], /地点：A 会议室/);
  assert.match(env.confirmCalls[0], /给候选人的留言：请提前十分钟到/);
  assert.doesNotMatch(env.confirmCalls[0], /内部备注/);
  assert.match(text(tree), /面试邀请已发送。/);
  assert.match(text(tree), /已通知求职者/);

  // A reschedule request reuses the existing schedule for a resend.
  h.unmount();
  const rescheduleLocal = "2099-02-03T12:05";
  const rescheduleStartsAt = new Date(rescheduleLocal).toISOString();
  let rescheduleQueue = [{
    id: "req-res", applicationId: "app-2", jobId: "job-1", jobTitle: "前端工程师",
    version: 11, roundNumber: 2, status: "reschedule", format: "video", durationMin: 45,
    startsAt: rescheduleStartsAt, location: "线上会议", createdAt: "2026-12-19T03:00:00.000Z",
    candidateName: "赵六", internalNote: "改期备注",
    preferredSlots: ["2099-12-26T09:00:00.000Z"], focusEvidenceIds: ["e2"], focusLabels: ["交互"],
    urgent: false, overdue: false, assigneeHrId: "hr-1", assigneeName: "王HR",
  }];
  const rescheduleHarness = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve(rescheduleQueue),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([{ userId: "hr-1", displayName: "王HR", role: "hr" }]),
    actRequest: async (id, payload) => {
      if (id === "req-res" && payload.action === "invite") {
        rescheduleQueue = [{ ...rescheduleQueue[0], version: 12, status: "invited" }];
        return rescheduleQueue[0];
      }
      return null;
    },
  });
  t.after(() => { rescheduleHarness.unmount(); });
  tree = await rescheduleHarness.settle();
  assert.equal(rescheduleHarness.calls.actRequest.length, 0);
  assert.equal(pressedButtons(tree).length, 0);
  assert.equal(formByLabel(tree, "重新发送面试邀请"), undefined);
  requestButton(tree, "赵六").props.onClick();
  tree = await rescheduleHarness.settle();
  assert.equal(rescheduleHarness.calls.actRequest.length, 0, "selecting the reschedule request does not resend");
  assert.match(text(tree), /收到改期申请，请确认新时间后重新发送邀请。/);
  const rescheduleForm = formByLabel(tree, "重新发送面试邀请");
  assert.ok(rescheduleForm);
  assert.equal(inputByName(rescheduleForm, "startsAt").props.value, rescheduleLocal);
  assert.equal(inputByName(rescheduleForm, "location").props.value, "线上会议");
  assert.equal(buttonByText(rescheduleForm, "重新发送邀请").props.type, "submit");
  rescheduleForm.props.onSubmit({ preventDefault() {} });
  tree = await rescheduleHarness.settle();
  assert.deepEqual(rescheduleHarness.calls.actRequest[0], ["req-res", {
    action: "invite", startsAt: rescheduleStartsAt, location: "线上会议", version: 11,
  }]);
  assert.equal(env.confirmCalls.length, 2);
  assert.match(env.confirmCalls[1], /确认重新发送面试邀请？/);
  assert.match(env.confirmCalls[1], /候选人：赵六/);
  assert.match(env.confirmCalls[1], /岗位：前端工程师/);
  assert.match(env.confirmCalls[1], /轮次：二面/);
  assert.match(env.confirmCalls[1], /时间：2099/);
  assert.match(env.confirmCalls[1], /时长：45 分钟/);
  assert.match(env.confirmCalls[1], /地点：线上会议/);
  assert.doesNotMatch(env.confirmCalls[1], /改期备注|给候选人的留言/);
  assert.match(text(tree), /已重新发送面试邀请。/);
});

test("HR 确认弹窗取消后不发送且保留草稿，确认后才发送，取消面试同样只弹一次确认", async t => {
  let allow = false;
  const env = environment({ confirm: () => allow });
  const localTime = "2099-01-02T03:04";
  const startsAt = new Date(localTime).toISOString();
  let queue = [{
    id: "req-confirm", applicationId: "app-1", jobId: "job-1", jobTitle: "研发工程师",
    version: 2, roundNumber: 1, status: "claimed", format: "video", durationMin: 45,
    startsAt: null, location: null, createdAt: "2026-12-19T01:00:00.000Z",
    candidateName: "王五", internalNote: "仅内部可见备注",
    preferredSlots: [startsAt], focusEvidenceIds: ["e1"], focusLabels: ["项目证据"],
    urgent: false, overdue: false, assigneeHrId: "hr-1", assigneeName: "王HR",
  }];
  const h = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve(queue),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([{ userId: "hr-1", displayName: "王HR", role: "hr" }]),
    actRequest: async (id, payload) => {
      if (id !== "req-confirm") return null;
      if (payload.action === "invite") {
        queue = [{
          ...queue[0], version: 3, status: "invited", invitedAt: "2026-12-19T04:00:00.000Z",
          startsAt: payload.startsAt, location: payload.location, candidateMessage: payload.candidateMessage,
        }];
        return queue[0];
      }
      if (payload.action === "cancel") {
        queue = [{ ...queue[0], version: 4, status: "cancelled" }];
        return queue[0];
      }
      return null;
    },
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  requestButton(tree, "王五").props.onClick();
  tree = await h.settle();
  let form = formByLabel(tree, "发送面试邀请");
  inputByName(form, "startsAt").props.onChange({ target: { value: localTime } });
  inputByName(form, "location").props.onChange({ target: { value: "A 会议室" } });
  inputByName(form, "candidateMessage").props.onChange({ target: { value: "请提前十分钟到" } });
  tree = await h.settle();
  form = formByLabel(tree, "发送面试邀请");
  form.props.onSubmit({ preventDefault() {} });
  tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0, "取消确认弹窗不会发送邀请");
  assert.equal(env.confirmCalls.length, 1);
  assert.match(env.confirmCalls[0], /\n/);
  assert.match(env.confirmCalls[0], /确认发送面试邀请？/);
  assert.match(env.confirmCalls[0], /候选人：王五/);
  assert.match(env.confirmCalls[0], /岗位：研发工程师/);
  assert.match(env.confirmCalls[0], /轮次：一面/);
  assert.match(env.confirmCalls[0], /时间：2099/);
  assert.match(env.confirmCalls[0], /时长：45 分钟/);
  assert.match(env.confirmCalls[0], /地点：A 会议室/);
  assert.match(env.confirmCalls[0], /给候选人的留言：请提前十分钟到/);
  assert.doesNotMatch(env.confirmCalls[0], /内部备注/);
  form = formByLabel(tree, "发送面试邀请");
  assert.equal(inputByName(form, "startsAt").props.value, localTime);
  assert.equal(inputByName(form, "location").props.value, "A 会议室");
  assert.equal(inputByName(form, "candidateMessage").props.value, "请提前十分钟到");
  assert.equal(nodesByRole(tree, "group").some(node => node.props?.["aria-label"] === "确认取消面试"), false);

  buttonByText(tree, "取消面试").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0, "取消取消面试也不写入");
  assert.equal(env.confirmCalls.length, 2);
  assert.match(env.confirmCalls[1], /确认取消这次面试安排？/);
  assert.match(env.confirmCalls[1], /候选人：王五/);
  assert.match(env.confirmCalls[1], /岗位：研发工程师/);
  assert.match(env.confirmCalls[1], /轮次：一面/);
  assert.match(env.confirmCalls[1], /还未发送邀请，求职者不会收到通知。/);

  allow = true;
  form = formByLabel(tree, "发送面试邀请");
  form.props.onSubmit({ preventDefault() {} });
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest[0], ["req-confirm", {
    action: "invite", startsAt, location: "A 会议室",
    candidateMessage: "请提前十分钟到", version: 2,
  }]);
  assert.equal(env.confirmCalls.length, 3);
  assert.match(text(tree), /面试邀请已发送。/);

  buttonByText(tree, "取消面试").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest[1], ["req-confirm", { action: "cancel", version: 3 }]);
  assert.equal(env.confirmCalls.length, 4);
  assert.match(env.confirmCalls[3], /求职者会收到取消通知。/);
  assert.match(text(tree), /约面历史.*面试请求已取消。.*已取消/);
  assert.ok(buttonByText(tree, "返回待办"));
  assert.doesNotMatch(text(tree), /暂无待约面|处理统计/);
  assert.doesNotMatch(text(tree), /查看结果|打开第一条请求/);
});

test("HR 操作冲突 409 显示服务端原文并刷新，其他错误保留通用提示", async t => {
  const env = environment();
  let queue = [
    {
      id: "req-conflict", applicationId: "app-1", jobId: "job-1", jobTitle: "研发工程师",
      version: 3, roundNumber: 1, status: "queued", format: "video", durationMin: 45,
      startsAt: null, location: null, createdAt: "2026-12-19T01:00:00.000Z",
      candidateName: "未认领前姓名", internalNote: "未认领前备注",
      preferredSlots: [], focusEvidenceIds: [], focusLabels: [],
      urgent: false, overdue: false, assigneeHrId: null, assigneeName: null,
    },
    {
      id: "req-error", applicationId: "app-2", jobId: "job-1", jobTitle: "研发工程师",
      version: 3, roundNumber: 1, status: "queued", format: "video", durationMin: 45,
      startsAt: null, location: null, createdAt: "2026-12-19T01:10:00.000Z",
      candidateName: "未认领前姓名", internalNote: "未认领前备注",
      preferredSlots: [], focusEvidenceIds: [], focusLabels: [],
      urgent: false, overdue: false, assigneeHrId: null, assigneeName: null,
    },
  ];
  const conflicts = [];
  const h = createQueueHarness({
    onClaimConflict: conflict => conflicts.push(conflict),
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve(queue),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([
      { userId: "hr-1", displayName: "王HR", role: "hr" },
      { userId: "hr-2", displayName: "赵HR", role: "hr" },
    ]),
    actRequest: async (id, payload) => {
      if (id === "req-conflict" && payload.action === "claim") {
        queue = [
          { ...queue[0], version: 4, status: "claimed", assigneeHrId: "hr-2", assigneeName: "赵HR", candidateName: "候选人甲" },
          queue[1],
        ];
        throw Object.assign(new Error("该候选人已由 HR 赵HR 认领。请刷新待办。"), { status: 409 });
      }
      if (id === "req-error" && payload.action === "claim") {
        throw Object.assign(new Error("数据库内部错误"), { status: 500 });
      }
      return null;
    },
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.listRequests.length, 1);
  requestButton(tree, "待认领候选人").props.onClick();
  tree = await h.settle();
  buttonByText(tree, "认领").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest[0], ["req-conflict", { action: "claim", version: 3 }]);
  assert.equal(h.calls.listRequests.length, 2, "409 后刷新队列");
  const conflictAlert = nodesByRole(tree, "alert").map(text).join("");
  assert.deepEqual(conflicts, [{
    enterpriseId: "ent-1", applicationId: "app-1", version: 4,
    text: "该候选人已由 HR 赵HR 认领。请刷新待办。",
  }]);
  assert.match(conflictAlert, /该候选人已由 HR 赵HR 认领。请刷新待办。/);
  assert.doesNotMatch(conflictAlert, /未能确认操作结果|记录已更新，请刷新后核对。/);
  assert.equal(buttonByText(tree, "认领"), undefined, "刷新后不再显示认领");

  requestButton(tree, "待认领候选人").props.onClick();
  tree = await h.settle();
  buttonByText(tree, "认领").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest[1], ["req-error", { action: "claim", version: 3 }]);
  assert.equal(h.calls.listRequests.length, 2);
  const genericAlert = nodesByRole(tree, "alert").map(text).join("");
  assert.match(genericAlert, /未能确认操作结果，请刷新核对后再继续。/);
  assert.doesNotMatch(genericAlert, /数据库内部错误/);
});

test("HR 面试队列空状态给出一个直接入口且不触发写入", async t => {
  const env = environment();
  const queueHarness = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve([]),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([{ userId: "hr-1", displayName: "王HR", role: "hr" }]),
  });
  t.after(() => { queueHarness.unmount(); env.restore(); });
  let tree = await queueHarness.settle();
  assert.equal(queueHarness.calls.actRequest.length, 0);
  const emptyText = text(tree);
  assert.match(emptyText, /暂无待约面/);
  assert.doesNotMatch(emptyText, /查看历史|选一位候选人|打开第一条请求/);
  assert.doesNotMatch(emptyText, /暂无可处理的面试请求。/);
  const emptyLinks = flat(tree).filter(node => node.type === "a" && text(node) === "查看候选人名单");
  assert.equal(emptyLinks.length, 1);
  assert.equal(emptyLinks[0].props.href, "/recruitment");
  queueHarness.unmount();

  const detailHarness = createQueueHarness({
    userId: "hr-1", applicationId: "app-empty",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve([]),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([{ userId: "hr-1", displayName: "王HR", role: "hr" }]),
  });
  t.after(() => { detailHarness.unmount(); });
  tree = await detailHarness.settle();
  assert.equal(detailHarness.calls.actRequest.length, 0);
  assert.deepEqual(detailHarness.calls.listRequests, [["app-empty"]]);
  assert.match(text(tree), /用人部门还没有发起约面。/);
  const backLinks = flat(tree).filter(node => node.type === "a" && text(node) === "返回候选人名单");
  assert.equal(backLinks.length, 1);
  assert.equal(backLinks[0].props.href, "/recruitment");
});

test("HR queue asks the reviewer for updates and reassigns to another HR with versioned actions", async t => {
  const env = environment();
  let queue = [{
    id: "req-act", applicationId: "app-1", jobId: "job-1", jobTitle: "研发工程师",
    version: 5, roundNumber: 1, status: "claimed", format: "video", durationMin: 45,
    startsAt: null, location: null, createdAt: "2026-12-19T01:00:00.000Z",
    candidateName: "王五", internalNote: "内部备注",
    preferredSlots: ["2026-12-25T10:00:00.000Z"], focusEvidenceIds: ["e1"], focusLabels: ["项目证据"],
    urgent: false, overdue: false, assigneeHrId: "hr-1", assigneeName: "王HR",
  }];
  const h = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve(queue),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([
      { userId: "hr-1", displayName: "王HR", role: "hr" },
      { userId: "hr-2", displayName: "赵HR", role: "hr" },
    ]),
    actRequest: async (id, payload) => {
      if (id !== "req-act") return null;
      if (payload.action === "ask_update") {
        queue = [{ ...queue[0], version: 6, status: "needs_update", feedback: payload.feedback }];
        return queue[0];
      }
      if (payload.action === "reassign") {
        queue = [{
          ...queue[0], version: 7, status: "claimed",
          assigneeHrId: payload.hrId, assigneeName: "赵HR",
        }];
        return queue[0];
      }
      return null;
    },
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0);
  assert.equal(pressedButtons(tree).length, 0);
  assert.equal(formByLabel(tree, "请部门补充时间"), undefined);
  requestButton(tree, "王五").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0, "selecting a request does not ask for an update");
  const askForm = formByLabel(tree, "请部门补充时间");
  assert.ok(askForm);
  askForm.props.onSubmit({ preventDefault() {} });
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest[0], ["req-act", {
    action: "ask_update", feedback: "请补充候选人可面试时间。", version: 5,
  }]);
  assert.match(text(tree), /已请用人部门补充时间，更新后会回到这里。/);
  assert.match(text(tree), /已请用人部门补充时间，等待用人部门更新后返回。/);

  buttonByText(tree, "转交").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest[1], ["req-act", {
    action: "reassign", hrId: "hr-2", version: 6,
  }]);
  assert.match(text(tree), /已转交给 赵HR。/);
  assert.equal(buttonByText(tree, "转交"), undefined);
});

test("HR queue releases a claimed request back to queued with its version and hides material", async t => {
  const env = environment();
  let queue = [{
    id: "req-release", applicationId: "app-1", jobId: "job-1", jobTitle: "研发工程师",
    version: 9, roundNumber: 1, status: "claimed", format: "video", durationMin: 45,
    startsAt: null, location: null, createdAt: "2026-12-19T01:00:00.000Z",
    candidateName: "王五", internalNote: "认领后可见备注",
    preferredSlots: ["2026-12-25T10:00:00.000Z"], focusEvidenceIds: ["e1"], focusLabels: ["项目证据"],
    urgent: false, overdue: false, assigneeHrId: "hr-1", assigneeName: "王HR",
  }];
  const h = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve(queue),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([
      { userId: "hr-1", displayName: "王HR", role: "hr" },
      { userId: "hr-2", displayName: "赵HR", role: "hr" },
    ]),
    actRequest: async (id, payload) => {
      if (id === "req-release" && payload.action === "release") {
        queue = [{ ...queue[0], version: 10, status: "queued", assigneeHrId: null }];
        return queue[0];
      }
      return null;
    },
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0);
  assert.equal(buttonByText(tree, "释放回队列"), undefined);
  requestButton(tree, "王五").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0);
  assert.match(text(tree), /认领后可见备注/);
  assert.ok(buttonByText(tree, "释放回队列"));

  buttonByText(tree, "释放回队列").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.calls.actRequest[0], ["req-release", { action: "release", version: 9 }]);
  assert.equal(h.calls.listRequests.length, 2);
  const releasedText = text(tree);
  assert.match(releasedText, /已释放回待认领队列。/);
  assert.match(releasedText, /候选人信息待认领/);
  assert.doesNotMatch(releasedText, /王五|认领后可见备注|项目证据/);
  assert.ok(buttonByText(tree, "认领"));
});

test("HR queue selects only the requestId deep-linked request until another is clicked", async t => {
  const env = environment({ search: "?requestId=req-2" });
  const queue = [
    {
      id: "req-1", applicationId: "app-1", jobId: "job-1", jobTitle: "研发工程师",
      version: 3, roundNumber: 1, status: "queued", format: "video", durationMin: 45,
      startsAt: null, location: null, createdAt: "2026-12-19T01:00:00.000Z",
      candidateName: "未认领前姓名", internalNote: "未认领前备注",
      preferredSlots: ["未认领前时段"], focusEvidenceIds: ["e1"], focusLabels: ["未认领前重点"],
      urgent: true, overdue: true, assigneeHrId: null, assigneeName: null,
    },
    {
      id: "req-2", applicationId: "app-2", jobId: "job-1", jobTitle: "设计实习生",
      version: 7, roundNumber: 2, status: "claimed", format: "onsite", durationMin: 60,
      startsAt: null, location: null, createdAt: "2026-12-19T02:00:00.000Z",
      candidateName: "李四", internalNote: "另一条内部备注",
      preferredSlots: ["2026-12-25T10:00:00.000Z"], focusEvidenceIds: ["e2"], focusLabels: ["作品集"],
      urgent: false, overdue: false, assigneeHrId: "hr-1", assigneeName: "王HR",
    },
  ];
  const h = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve(queue),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([
      { userId: "hr-1", displayName: "王HR", role: "hr" },
      { userId: "hr-2", displayName: "赵HR", role: "hr" },
    ]),
    actRequest: async () => null,
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0);
  assert.equal(env.historyCalls.length, 0, "the deep link is read without rewriting history");
  assert.equal(requestButton(tree, "待认领候选人").props["aria-pressed"], false);
  assert.equal(requestButton(tree, "李四").props["aria-pressed"], true);
  assert.match(text(tree), /另一条内部备注/);
  assert.doesNotMatch(text(tree), /未认领前姓名|未认领前备注|未认领前时段|未认领前重点/);
  assert.ok(formByLabel(tree, "发送面试邀请"));
  assert.equal(buttonByText(tree, "认领"), undefined);

  requestButton(tree, "待认领候选人").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0, "clicking a request only changes selection");
  assert.equal(requestButton(tree, "待认领候选人").props["aria-pressed"], true);
  assert.equal(requestButton(tree, "李四").props["aria-pressed"], false);
  assert.match(text(tree), /候选人信息待认领/);
  assert.doesNotMatch(text(tree), /另一条内部备注/);
  assert.deepEqual(env.historyCalls.at(-1), [null, "", "/recruitment?requestId=req-1"]);
});

test("HR queue shows a missing requestId hint without selecting a request", async t => {
  const env = environment({ search: "?requestId=missing" });
  const queue = [{
    id: "req-1", applicationId: "app-1", jobId: "job-1", jobTitle: "研发工程师",
    version: 3, roundNumber: 1, status: "queued", format: "video", durationMin: 45,
    startsAt: null, location: null, createdAt: "2026-12-19T01:00:00.000Z",
    candidateName: "未认领前姓名", internalNote: "未认领前备注",
    preferredSlots: ["未认领前时段"], focusEvidenceIds: ["e1"], focusLabels: ["未认领前重点"],
    urgent: false, overdue: false, assigneeHrId: null, assigneeName: null,
  }];
  const h = createQueueHarness({
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  }, {
    listRequests: () => Promise.resolve(queue),
    requestStats: () => Promise.resolve(null),
    staff: () => Promise.resolve([{ userId: "hr-1", displayName: "王HR", role: "hr" }]),
    actRequest: async () => null,
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0);
  assert.match(text(tree), /链接中的面试请求不在当前列表内，已显示可用请求。/);
  assert.equal(pressedButtons(tree).length, 0);
  assert.equal(buttonByText(tree, "认领"), undefined);
  assert.equal(requestButton(tree, "待认领候选人").props["aria-pressed"], false);
  assert.doesNotMatch(text(tree), /未认领前姓名|未认领前备注|未认领前时段|未认领前重点/);
  assert.ok(buttonByText(tree, "打开第一条请求"));
  buttonByText(tree, "打开第一条请求").props.onClick();
  tree = await h.settle();
  assert.equal(h.calls.actRequest.length, 0, "空详情入口只选择请求");
  assert.equal(requestButton(tree, "待认领候选人").props["aria-pressed"], true);
  assert.deepEqual(env.historyCalls.at(-1), [null, "", "/recruitment?requestId=req-1"]);
});

test("job assignments stay hidden without an owner or HR workspace", async t => {
  const env = environment();
  withSessionStorage(t);
  workspaceStore.saveWorkspace("u-owner", {
    id: "ent-1", name: "星河科技", role: "owner", code: "C-1",
  });
  workspaceStore.saveWorkspace("u-reviewer", {
    id: "ent-1", name: "星河", role: "reviewer", code: "C",
  });
  const h = createAssignmentHarness({
    user: { id: "u-reviewer", role: "enterprise", displayName: "评审" },
  });
  t.after(() => { h.unmount(); env.restore(); });
  assert.equal(await h.settle(), null);
  assert.equal(h.calls.workspaceJobs, 0);
  assert.equal(h.calls.departments.length, 0);
});

test("job assignments load enterprise jobs, assign only departments and save versioned payloads", async t => {
  const env = environment();
  withSessionStorage(t);
  workspaceStore.saveWorkspace("u-owner", {
    id: "ent-1", name: "星河科技", role: "owner", code: "C-1",
  });
  const departmentRows = [
    { id: "dep-1", name: "研发部" },
    { id: "dep-2", name: "产品部" },
    { id: "dep-3", name: "设计部" },
  ];
  let jobs = [
    { jobId: "job-1", enterpriseId: "ent-1", title: "后端工程师", status: "published", departmentId: "dep-1", departmentName: "研发部", hrId: "hr-1", version: 2 },
    { jobId: "job-2", enterpriseId: "ent-1", title: "前端工程师", status: "draft", departmentId: null, departmentName: null, hrId: "hr-2", version: 4 },
    { jobId: "job-other", enterpriseId: "ent-2", title: "别家企业岗位", status: "published", departmentId: "dep-1", departmentName: "研发部", hrId: null, version: 1 },
  ];
  const h = createAssignmentHarness({
    user: { id: "u-owner", role: "enterprise", displayName: "管理员" },
  }, {
    departments: () => Promise.resolve(departmentRows),
    workspaceJobs: () => Promise.resolve(jobs),
    assignJob: async (jobId, payload) => {
      const current = jobs.find(job => job.jobId === jobId);
      const updated = {
        ...current,
        departmentId: payload.departmentId,
        departmentName: departmentRows.find(row => row.id === payload.departmentId)?.name ?? null,
        version: payload.version + 1,
      };
      jobs = jobs.map(job => (job.jobId === jobId ? updated : job));
      return updated;
    },
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  assert.deepEqual(h.calls.departments, [[]]);
  assert.equal(h.calls.workspaceJobs, 1);
  const loadedText = text(tree);
  assert.match(loadedText, /管理员维护团队，HR 管理岗位/);
  assert.match(loadedText, /后端工程师/);
  assert.match(loadedText, /前端工程师/);
  assert.doesNotMatch(loadedText, /别家企业岗位/);
  assert.equal(selectBySuffix(tree, "-job-other-department"), undefined);
  assert.equal(selectBySuffix(tree, "-job-1-reviewer"), undefined);
  assert.equal(selectBySuffix(tree, "-job-1-hr"), undefined);

  const job1Department = selectBySuffix(tree, "-job-1-department");
  const job2Department = selectBySuffix(tree, "-job-2-department");
  assert.equal(job1Department.props.value, "dep-1");
  assert.equal(job2Department.props.value, "");
  const departmentOptions = [
    { value: "", text: "未分配部门" },
    { value: "dep-1", text: "研发部" },
    { value: "dep-2", text: "产品部" },
    { value: "dep-3", text: "设计部" },
  ];
  assert.deepEqual(optionsOf(job1Department), departmentOptions);
  assert.deepEqual(optionsOf(job2Department), departmentOptions);
  assert.equal(formForSelect(tree, "-job-1-department").props["data-dirty"], undefined);
  assert.equal(buttonByText(formForSelect(tree, "-job-1-department"), "保存分工").props.disabled, true);
  assert.doesNotMatch(text(tree), /失去查看权限/);
  assert.match(text(formForSelect(tree, "-job-1-department")), /已分配/);

  selectBySuffix(tree, "-job-1-department").props.onChange({ target: { value: "dep-2" } });
  tree = await h.settle();
  assert.equal(formForSelect(tree, "-job-1-department").props["data-dirty"], "true");
  assert.match(text(formForSelect(tree, "-job-1-department")), /尚未保存/);
  assert.match(text(tree), /保存后原部门将失去查看权限，这个岗位的投递需要重新认领。/);
  assert.equal(buttonByText(formForSelect(tree, "-job-1-department"), "保存分工").props.disabled, false);
  formForSelect(tree, "-job-1-department").props.onSubmit({ preventDefault() {} });
  tree = await h.settle();
  assert.deepEqual(h.calls.assignJob[0], ["job-1", {
    version: 2, departmentId: "dep-2", hrId: "hr-1",
  }]);
  assert.match(text(tree), /已保存「后端工程师」的分工。/);
  assert.equal(formForSelect(tree, "-job-1-department").props["data-dirty"], undefined);
  assert.equal(selectBySuffix(tree, "-job-1-department").props.value, "dep-2");
  assert.doesNotMatch(text(tree), /失去查看权限/);

  selectBySuffix(tree, "-job-2-department").props.onChange({ target: { value: "dep-3" } });
  tree = await h.settle();
  assert.equal(formForSelect(tree, "-job-2-department").props["data-dirty"], "true");
  assert.doesNotMatch(text(tree), /失去查看权限/);
  formForSelect(tree, "-job-2-department").props.onSubmit({ preventDefault() {} });
  tree = await h.settle();
  assert.deepEqual(h.calls.assignJob[1], ["job-2", {
    version: 4, departmentId: "dep-3", hrId: "hr-2",
  }]);
  assert.match(text(tree), /已保存「前端工程师」的分工。/);
  assert.equal(selectBySuffix(tree, "-job-2-department").props.value, "dep-3");

  selectBySuffix(tree, "-job-1-department").props.onChange({ target: { value: "" } });
  tree = await h.settle();
  assert.match(text(tree), /保存后原部门将失去查看权限，这个岗位的投递需要重新认领。/);
  formForSelect(tree, "-job-1-department").props.onSubmit({ preventDefault() {} });
  tree = await h.settle();
  assert.deepEqual(h.calls.assignJob[2], ["job-1", {
    version: 3, departmentId: null, hrId: "hr-1",
  }]);
  assert.equal(selectBySuffix(tree, "-job-1-department").props.value, "");
  assert.equal(formForSelect(tree, "-job-1-department").props["data-dirty"], undefined);
});

test("job assignment conflict reloads latest assignments and keeps the error visible", async t => {
  const env = environment();
  withSessionStorage(t);
  workspaceStore.saveWorkspace("u-hr", {
    id: "ent-1", name: "星河科技", role: "hr", code: "C-1",
  });
  let jobs = [
    { jobId: "job-1", enterpriseId: "ent-1", title: "后端工程师", status: "published", departmentId: "dep-1", departmentName: "研发部", hrId: "hr-1", version: 1 },
  ];
  const h = createAssignmentHarness({
    user: { id: "u-hr", role: "enterprise", displayName: "王HR" },
  }, {
    departments: () => Promise.resolve([
      { id: "dep-1", name: "研发部" },
      { id: "dep-2", name: "产品部" },
    ]),
    workspaceJobs: () => Promise.resolve(jobs),
    assignJob: async (jobId) => {
      jobs = jobs.map(job => (job.jobId === jobId
        ? { ...job, departmentId: "dep-2", departmentName: "产品部", version: 2 } : job));
      throw Object.assign(new Error("岗位分工版本已变化"), { status: 409 });
    },
  });
  t.after(() => { h.unmount(); env.restore(); });

  let tree = await h.settle();
  selectBySuffix(tree, "-job-1-department").props.onChange({ target: { value: "dep-2" } });
  tree = await h.settle();
  formForSelect(tree, "-job-1-department").props.onSubmit({ preventDefault() {} });
  tree = await h.settle();
  assert.deepEqual(h.calls.assignJob[0], ["job-1", {
    version: 1, departmentId: "dep-2", hrId: "hr-1",
  }]);
  assert.equal(h.calls.departments.length, 2);
  assert.equal(h.calls.workspaceJobs, 2);
  assert.match(nodesByRole(tree, "alert").map(text).join(""),
    /岗位分工或成员状态已更新，已重新读取最新分工，请核对后再保存。/);
  assert.equal(selectBySuffix(tree, "-job-1-department").props.value, "dep-2");
  assert.equal(formForSelect(tree, "-job-1-department").props["data-dirty"], undefined);
});
