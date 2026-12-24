import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";

const require = createRequire(import.meta.url);
const React = require("react");
const { transform } = require("sucrase");

const componentCode = transform(
  readFileSync(new URL("../src/components/ReviewInterview.tsx", import.meta.url), "utf8"),
  { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true },
).code;
const schedulingCode = transform(
  readFileSync(new URL("../src/lib/scheduling.ts", import.meta.url), "utf8"),
  { transforms: ["typescript", "imports"] },
).code;
const interviewRoundsCode = transform(
  readFileSync(new URL("../src/lib/interview-rounds.ts", import.meta.url), "utf8"),
  { transforms: ["typescript", "imports"] },
).code;
const interviewRounds = { exports: {} };
new Function("require", "module", "exports", interviewRoundsCode)(id => {
  throw new Error(`unexpected require ${id}`);
}, interviewRounds, interviewRounds.exports);

const restores = [];
afterEach(() => {
  while (restores.length) restores.pop()();
});

const walk = node => !node || typeof node !== "object"
  ? []
  : [node, ...React.Children.toArray(node.props?.children).flatMap(walk)];
const text = node => typeof node === "string" || typeof node === "number"
  ? String(node)
  : React.Children.toArray(node?.props?.children).map(text).join("");
const sameDeps = (previous, next) =>
  Array.isArray(previous) && Array.isArray(next) &&
  previous.length === next.length && previous.every((value, index) => Object.is(value, next[index]));

function baseApplication(overrides = {}) {
  return {
    id: "app-a",
    jobId: "job-a",
    jobTitle: "数据工程师",
    candidateId: "cand-a",
    candidateName: "候选人a",
    status: "viewed",
    workflowVersion: 1,
    canTransfer: true,
    transferredToHr: false,
    reportId: "report-a",
    report: {
      id: "report-a",
      jobId: "job-a",
      createdAt: "2026-12-19T00:00:00.000Z",
      items: [
        { requirementId: "r1", requirementTitle: "Python要求", skill: "Python", verdict: "supported", evidenceList: [] },
        { requirementId: "r2", requirementTitle: "SQL要求", skill: "SQL", verdict: "supported", evidenceList: [] },
      ],
      materials: [],
    },
    ...overrides,
  };
}

function sampleRequest(overrides = {}) {
  return {
    id: "req-a",
    applicationId: "app-a",
    jobId: "job-a",
    jobTitle: "数据工程师",
    version: 1,
    roundNumber: 2,
    status: "invited",
    format: "video",
    durationMin: 45,
    startsAt: null,
    location: null,
    createdAt: "2026-12-19T02:00:00.000Z",
    invitedAt: null,
    confirmedAt: null,
    candidateName: "候选人a",
    interviewerId: "rv1",
    interviewerName: "审核人甲",
    assigneeHrId: "hr1",
    assigneeName: "HR 一",
    preferredSlots: [],
    focusEvidenceIds: [],
    focusLabels: [],
    internalNote: "",
    urgent: false,
    feedback: "",
    claimedAt: null,
    overdue: false,
    scores: null,
    ...overrides,
  };
}

function fixture(options = {}) {
  const application = options.application ?? baseApplication();
  const cells = [];
  let cursor = 0;
  let pendingEffects = [];
  let tree = null;
  const state = { version: 0 };
  const calls = [];
  const refreshCalls = [];
  const activeCalls = [];
  let timerId = 0;
  const intervals = new Map();
  const handler = options.request ?? (async () => undefined);
  const win = {
    setInterval(fn, ms) {
      const id = ++timerId;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
  };
  const doc = {
    visibilityState: "visible",
    activeElement: null,
    body: null,
    addEventListener() {},
    removeEventListener() {},
  };
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  globalThis.window = win;
  globalThis.document = doc;

  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!cells[index]) {
        cells[index] = { value: typeof initial === "function" ? initial() : initial };
      }
      const cell = cells[index];
      const setValue = update => {
        const next = typeof update === "function" ? update(cell.value) : update;
        if (!Object.is(next, cell.value)) {
          cell.value = next;
          state.version++;
        }
      };
      return [cell.value, setValue];
    },
    useRef(initial) {
      const index = cursor++;
      if (!cells[index]) cells[index] = { current: initial };
      return cells[index];
    },
    useEffect(effect, deps) {
      const index = cursor++;
      const cell = cells[index] ??= {};
      if (!deps || !sameDeps(cell.deps, deps)) {
        pendingEffects.push({
          cleanup: cell.cleanup,
          run() {
            cell.cleanup = effect();
          },
        });
        cell.deps = deps;
      }
    },
    useMemo(factory, deps) {
      const index = cursor++;
      const cell = cells[index];
      if (!cell || !sameDeps(cell.deps, deps)) {
        cells[index] = { deps, value: factory() };
      }
      return cells[index].value;
    },
    useCallback(fn, deps) {
      return hooks.useMemo(() => fn, deps);
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;

  const modules = {
    react: hooks,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "react-dom": { createPortal: node => node, flushSync: fn => fn() },
    "./ReviewInterview.module.css": {
      __esModule: true,
      default: new Proxy({}, { get: (_, key) => String(key) }),
    },
    "@/lib/api/client": {
      errorMessage: error => typeof error?.message === "string" ? error.message : "",
      request: (path, init = {}) => {
        const entry = {
          path,
          method: init.method ?? "GET",
          body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
        };
        calls.push(entry);
        try {
          return Promise.resolve(handler(path, init, entry, calls));
        } catch (error) {
          return Promise.reject(error);
        }
      },
    },
  };

  function unmount() {
    for (const cell of cells) {
      if (typeof cell?.cleanup === "function") {
        const cleanup = cell.cleanup;
        cell.cleanup = undefined;
        cleanup();
      }
    }
  }
  restores.push(() => {
    unmount();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
  });

  const scheduling = { exports: {} };
  new Function("require", "module", "exports", schedulingCode)(id => {
    assert.equal(id, "@/lib/api/client");
    return modules[id];
  }, scheduling, scheduling.exports);
  modules["@/lib/scheduling"] = scheduling.exports;
  modules["@/lib/interview-rounds"] = interviewRounds.exports;

  const review = { exports: {} };
  new Function("require", "module", "exports", componentCode)(id => {
    assert.ok(id in modules, id);
    return modules[id];
  }, review, review.exports);
  const {
    default: ReviewInterview,
    defaultRoundNumber,
    createReviewInterviewStore,
    INTERVIEW_STATUS_LABELS: labels,
  } = review.exports;

  const props = {
    application,
    disabled: options.disabled ?? false,
    onRefreshSelected: () => {
      refreshCalls.push(1);
      return options.onRefreshSelected?.();
    },
    onActiveChange: value => {
      activeCalls.push(value);
      options.onActiveChange?.(value);
    },
    stateStore: options.stateStore,
  };

  function render() {
    cursor = 0;
    pendingEffects = [];
    tree = ReviewInterview(props);
    const queued = pendingEffects;
    pendingEffects = [];
    for (const effect of queued) {
      if (typeof effect.cleanup === "function") effect.cleanup();
      effect.run();
    }
    return tree;
  }

  async function settle() {
    for (let round = 0; round < 60; round++) {
      const before = state.version;
      render();
      for (let index = 0; index < 12; index++) await Promise.resolve();
      if (state.version === before) return tree;
    }
    throw new Error("ReviewInterview fixture did not settle.");
  }

  const nodes = (root = tree) => walk(root);
  const bodyText = (root = tree) => text(root);
  const button = (label, root = tree) => {
    const found = walk(root).find(node => node.type === "button" && text(node) === label);
    assert.ok(found, `button not found: ${label}\n${text(root)}`);
    return found;
  };
  const byLabel = (label, root = tree) => walk(root).find(node => node.props?.["aria-label"] === label);
  const field = (label, root = tree) => {
    const labelNode = walk(root).find(node => node.type === "label" && text(node).trim().startsWith(label));
    assert.ok(labelNode, `field not found: ${label}`);
    const control = walk(labelNode).find(node => ["input", "select", "textarea"].includes(node.type));
    assert.ok(control, `field control not found: ${label}`);
    return control;
  };
  const click = (label, clickOptions = {}) => {
    const node = button(label);
    const target = clickOptions.target ?? { focus() {} };
    node.props.onClick?.({ currentTarget: target, preventDefault() {}, stopPropagation() {} });
    return node;
  };

  return {
    application,
    defaultRoundNumber,
    createReviewInterviewStore,
    labels,
    calls,
    refreshCalls,
    activeCalls,
    intervals,
    doc,
    state,
    props,
    get tree() {
      return tree;
    },
    render,
    settle,
    unmount,
    nodes,
    text: bodyText,
    button,
    byLabel,
    field,
    click,
  };
}

test("defaultRoundNumber follows appointment history and latest request outcome", () => {
  const application = baseApplication();
  assert.equal(application.id, "app-a");
  const probe = fixture({ application });
  assert.equal(probe.defaultRoundNumber(
    baseApplication({ appointments: [{ roundNumber: 1 }, { roundNumber: 3 }] }),
    [],
  ), 4);
  assert.equal(probe.defaultRoundNumber(baseApplication({ appointments: [] }), []), 1);

  const cancelledLatest = probe.defaultRoundNumber(baseApplication({ appointments: [{ roundNumber: 1, status: "submitted" }, { roundNumber: 2, status: "cancelled" }] }), [
    sampleRequest({ id: "r1", applicationId: "app-a", roundNumber: 1, status: "completed", createdAt: "2026-01-01T00:00:00.000Z" }),
    sampleRequest({ id: "r2", applicationId: "app-a", roundNumber: 2, status: "cancelled", createdAt: "2026-01-02T00:00:00.000Z" }),
    sampleRequest({ id: "r3", applicationId: "app-other", roundNumber: 5, status: "completed", createdAt: "2026-01-03T00:00:00.000Z" }),
  ]);
  assert.equal(cancelledLatest, 2);

  const completedLatest = probe.defaultRoundNumber(baseApplication({ appointments: [] }), [
    sampleRequest({ id: "r1", applicationId: "app-a", roundNumber: 2, status: "cancelled", createdAt: "2026-01-01T00:00:00.000Z" }),
    sampleRequest({ id: "r2", applicationId: "app-a", roundNumber: 2, status: "completed", createdAt: "2026-01-03T00:00:00.000Z" }),
  ]);
  assert.equal(completedLatest, 3);
  probe.unmount();
});

test("loads only this application's requests, shows review facts and polls only while visible", async () => {
  const active = sampleRequest({
    id: "req-a",
    applicationId: "app-a",
    status: "invited",
    startsAt: "2099-01-02T02:30:00.000Z",
    location: "线上会议",
    preferredSlots: ["2099-01-02T02:30:00.000Z"],
    focusEvidenceIds: ["r1"],
    focusLabels: ["Python要求"],
    internalNote: "内部备注",
    feedback: "反馈说明",
    candidateMessage: "候选人说明",
    urgent: true,
    overdue: true,
  });
  const other = sampleRequest({
    id: "req-other",
    applicationId: "app-b",
    candidateName: "另一位候选人不显示",
  });
  const h = fixture({
    application: baseApplication({ id: "app-a" }),
    request: async path => {
      if (path === "/interview-requests?applicationId=app-a") return [active, other];
      throw new Error(`unexpected request ${path}`);
    },
  });
  const tree = await h.settle();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].path, "/interview-requests?applicationId=app-a");
  assert.equal(h.calls[0].method, "GET");
  const progress = h.byLabel("约面进度", tree);
  assert.ok(progress);
  const summary = h.text(progress);
  assert.match(summary, /邀请已发出/);
  assert.doesNotMatch(summary, /待确认|等待.*确认|求职者已确认/);
  assert.doesNotMatch(summary, /已面试|已完成 0 轮/);
  assert.match(summary, /二面/);
  assert.match(summary, /二面/);
  assert.match(summary, /HR 一/);
  assert.match(summary, /视频面试 · 45 分钟/);
  assert.match(summary, /审核人甲/);
  assert.match(summary, /约定时间/);
  assert.match(summary, /线上会议/);
  assert.match(summary, /内部备注/);
  assert.match(summary, /候选人说明/);
  assert.match(summary, /反馈说明/);
  assert.match(summary, /Python要求/);
  assert.match(summary, /加急/);
  assert.match(summary, /已超时/);
  assert.doesNotMatch(summary, /另一位候选人不显示/);
  assert.equal(h.nodes(tree).some(node => node.type === "button" && text(node) === "通知 HR 约一面"), false);
  assert.equal(h.nodes(tree).some(node => node.props?.["aria-label"] === "约面阶段"), false);
  assert.ok(h.nodes(tree).some(node => node.type === "summary" && text(node) === "背景详情"));
  assert.ok(h.nodes(tree).some(node => node.type === "summary" && text(node) === "改期 / 取消约面"));
  const history = h.byLabel("轮次历史", tree);
  assert.ok(history);
  assert.equal(walk(history).filter(node => node.type === "li").length, 1);
  assert.match(text(history), /二面/);
  assert.deepEqual(h.activeCalls, [false, true]);

  assert.equal(h.intervals.size, 1);
  const [poll] = [...h.intervals.values()];
  assert.equal(poll.ms, 15000);
  h.doc.visibilityState = "hidden";
  poll.fn();
  await h.settle();
  assert.equal(h.calls.length, 1);
  h.doc.visibilityState = "visible";
  poll.fn();
  await h.settle();
  assert.equal(h.calls.length, 2);
  h.unmount();
  assert.equal(h.intervals.size, 0);
});

test("list loading errors can be retried and authorization loss clears the request view", async () => {
  let attempts = 0;
  const retry = fixture({
    application: baseApplication({ id: "app-retry" }),
    request: async path => {
      assert.equal(path, "/interview-requests?applicationId=app-retry");
      attempts++;
      if (attempts === 1) throw new Error("暂时断开");
      return [];
    },
  });
  let tree = await retry.settle();
  assert.ok(retry.nodes(tree).some(node => node.props?.role === "alert" && text(node).includes("暂时断开")));
  retry.click("重试读取约面进度");
  tree = await retry.settle();
  assert.equal(retry.calls.length, 2);
  assert.ok(retry.button("通知 HR 约一面", tree));
  assert.equal(retry.nodes(tree).some(node => node.props?.role === "alert" && text(node).includes("暂时断开")), false);
  retry.unmount();

  const denied = fixture({
    application: baseApplication({ id: "app-denied" }),
    request: async () => {
      throw Object.assign(new Error("无权读取"), { status: 403 });
    },
  });
  tree = await denied.settle();
  assert.equal(denied.calls.length, 1);
  assert.ok(denied.nodes(tree).some(node =>
    node.props?.role === "alert" && text(node).includes("当前投递授权已变化，无法继续读取约面信息。")));
  assert.equal(denied.nodes(tree).some(node => node.type === "button" && text(node) === "通知 HR 约一面"), false);
  assert.equal(denied.byLabel("约面进度", tree), undefined);
  denied.unmount();
});

test("dialog reads assignment and staff roles, shows no HR selector, and refuses creation without an HR", async () => {
  const job = {
    jobId: "job-a",
    enterpriseId: "ent-a",
    title: "数据工程师",
    status: "published",
    reviewerId: "rv",
    hrId: null,
    version: 1,
  };
  const h = fixture({
    application: baseApplication({ id: "app-empty-hr" }),
    request: async path => {
      if (path === "/interview-requests?applicationId=app-empty-hr") return [];
      if (path === "/workspace/jobs") return [job];
      if (path === "/enterprises/ent-a/staff") {
        return [
          { userId: "owner-1", displayName: "管理员", role: "owner" },
          { userId: "reviewer-1", displayName: "审核人", role: "reviewer" },
        ];
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  await h.settle();
  h.click("通知 HR 约一面");
  let tree = await h.settle();
  assert.ok(h.nodes(tree).some(node => node.props?.role === "dialog"));
  const dialogText = h.text(tree);
  assert.match(dialogText, /请 HR 约面/);
  assert.match(dialogText, /请联系管理员先让 HR 加入企业。/);
  assert.equal(h.nodes(tree).some(node => node.type === "label" && h.text(node).includes("指定 HR")), false);
  assert.equal(h.nodes(tree).filter(node => node.type === "select").length, 1);
  assert.equal(h.button("通知 HR 约面", tree).props.disabled, true);
  h.button("通知 HR 约面", tree).props.onClick();
  tree = await h.settle();
  assert.ok(h.nodes(tree).some(node =>
    node.props?.role === "alert" && text(node).includes("本企业暂未配置可用的 HR，请先配置 HR 后再约面。")));
  assert.equal(h.calls.some(call => call.path === "/applications/app-empty-hr/interview-requests"), false);
  assert.equal(h.calls.filter(call => call.path === "/workspace/jobs").length, 1);
  h.unmount();
});

test("staff lookup errors are shown in the dialog and the lookup can be retried", async () => {
  let staffAttempts = 0;
  const job = {
    jobId: "job-a",
    enterpriseId: "ent-a",
    title: "数据工程师",
    status: "published",
    reviewerId: "rv",
    hrId: null,
    version: 1,
  };
  const h = fixture({
    application: baseApplication({ id: "app-staff-retry" }),
    request: async path => {
      if (path === "/interview-requests?applicationId=app-staff-retry") return [];
      if (path === "/workspace/jobs") return [job];
      if (path === "/enterprises/ent-a/staff") {
        staffAttempts++;
        if (staffAttempts === 1) throw new Error("HR 名单暂时不可用");
        return [{ userId: "hr1", displayName: "HR 一", role: "hr" }];
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  await h.settle();
  h.click("通知 HR 约一面");
  let tree = await h.settle();
  assert.ok(h.nodes(tree).some(node =>
    node.props?.role === "alert" && text(node).includes("HR 名单暂时不可用")));
  assert.equal(h.button("通知 HR 约面", tree).props.disabled, true);
  h.click("重试读取 HR");
  tree = await h.settle();
  assert.equal(staffAttempts, 2);
  assert.match(h.text(tree), /交给 HR · HR 一，由对方联系求职者。/);
  assert.equal(h.nodes(tree).some(node => node.type === "label" && h.text(node).includes("指定 HR")), false);
  assert.equal(h.nodes(tree).filter(node => node.type === "select").length, 1);
  assert.equal(h.button("通知 HR 约面", tree).props.disabled, false);
  h.unmount();
});

test("multiple active HRs share the queue without silently selecting the first member", async () => {
  const job = {
    jobId: "job-a",
    enterpriseId: "ent-a",
    title: "数据工程师",
    status: "published",
    reviewerId: "rv",
    hrId: null,
    version: 1,
  };
  const h = fixture({
    application: baseApplication({ id: "app-multi-hr", workflowVersion: 2 }),
    request: async path => {
      if (path === "/interview-requests?applicationId=app-multi-hr") return [];
      if (path === "/workspace/jobs") return [job];
      if (path === "/enterprises/ent-a/staff") {
        return [
          { userId: "hr1", displayName: "HR 一", role: "hr" },
          { userId: "hr2", displayName: "HR 二", role: "hr" },
          { userId: "owner-1", displayName: "管理员", role: "owner" },
        ];
      }
      if (path === "/applications/app-multi-hr/interview-requests") {
        return sampleRequest({ id: "req-multi", applicationId: "app-multi-hr", status: "queued" });
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  await h.settle();
  h.click("通知 HR 约一面");
  let tree = await h.settle();
  assert.ok(h.nodes(tree).some(node => node.props?.role === "dialog"));
  assert.match(h.text(tree), /未指定时由一名 HR 认领/);
  assert.equal(h.nodes(tree).filter(node => node.type === "select").length, 1);
  h.click("通知 HR 约面");
  tree = await h.settle();
  const created = h.calls.filter(call => call.path === "/applications/app-multi-hr/interview-requests");
  assert.equal(created.length, 1);
  assert.equal(created[0].body.hrId, null);
  assert.equal(h.nodes(tree).some(node => node.props?.role === "dialog"), false);
  h.unmount();
});

test("creates an interview request with versioned form data and reloads the board", async () => {
  const application = baseApplication({
    id: "app-create",
    workflowVersion: 7,
    reportId: "report-a",
  });
  const job = {
    jobId: "job-a",
    enterpriseId: "ent-a",
    title: "数据工程师",
    status: "published",
    reviewerId: "rv",
    hrId: "hr-stale",
    version: 1,
  };
  const h = fixture({
    application,
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-create") return [];
      if (path === "/workspace/jobs") return [job];
      if (path === "/enterprises/ent-a/staff") {
        return [
          { userId: "hr1", displayName: "HR 一", role: "hr" },
          { userId: "owner-1", displayName: "管理员", role: "owner" },
          { userId: "rv", displayName: "审核人", role: "reviewer" },
        ];
      }
      if (path === "/applications/app-create/interview-requests") {
        return sampleRequest({ id: "req-created", applicationId: "app-create" });
      }
      throw new Error(`unexpected ${path} ${init.method}`);
    },
  });
  await h.settle();
  h.click("通知 HR 约一面");
  let tree = await h.settle();
  assert.match(h.text(tree), /交给 HR · HR 一，由对方联系求职者。/);
  assert.equal(h.nodes(tree).some(node => node.type === "label" && h.text(node).includes("指定 HR")), false);
  assert.equal(h.nodes(tree).filter(node => node.type === "select").length, 1);

  const setField = (label, value) => {
    h.field(label).props.onChange({ target: { value } });
    h.render();
  };
  const setChecked = (label, checked) => {
    h.field(label).props.onChange({ target: { checked } });
    h.render();
  };

  assert.match(h.text(tree), /请 HR 约面 · 一面/);
  setField("面试时长（分钟）", "10");
  h.button("通知 HR 约面").props.onClick();
  tree = await h.settle();
  assert.ok(h.nodes(tree).some(node =>
    node.props?.role === "alert" && text(node).includes("面试时长需为 15–180 分钟的整数。")));
  assert.equal(h.calls.some(call => call.path === "/applications/app-create/interview-requests"), false);

  setField("面试时长（分钟）", "60");
  setField("面试形式", "onsite");
  setField("添加可约时间", "2099-03-04T10:30");
  h.click("添加时间");
  h.render();
  setField("添加可约时间", "2099-03-05T09:00");
  h.click("添加时间");
  h.render();
  assert.equal(h.nodes(h.byLabel("已添加的可约时间")).filter(node => node.type === "li").length, 2);

  setChecked("SQL要求", true);
  setChecked("加急，请 HR 优先处理", true);
  setField("内部备注", "请重点了解订单并发");
  assert.equal(h.field("SQL要求").props.checked, true);
  assert.equal(h.field("加急，请 HR 优先处理").props.checked, true);
  assert.equal(h.field("内部备注").props.value, "请重点了解订单并发");

  h.click("通知 HR 约面");
  tree = await h.settle();
  const creates = h.calls.filter(call => call.path === "/applications/app-create/interview-requests");
  assert.equal(creates.length, 1);
  assert.equal(creates[0].method, "POST");
  const firstSlot = new Date("2099-03-04T10:30").toISOString();
  const secondSlot = new Date("2099-03-05T09:00").toISOString();
  assert.deepEqual(creates[0].body, {
    version: 7,
    roundNumber: 1,
    hrId: "hr1",
    format: "onsite",
    durationMin: 60,
    preferredSlots: [firstSlot, secondSlot].sort(),
    focusEvidenceIds: ["r2"],
    internalNote: "请重点了解订单并发",
    urgent: true,
  });
  assert.match(h.text(tree), /已通知 HR。正式邀请将由 HR 发送。/);
  assert.equal(h.nodes(tree).some(node => node.props?.role === "dialog"), false);
  assert.equal(h.refreshCalls.length, 1);
  assert.equal(h.calls.filter(call => call.path === "/interview-requests?applicationId=app-create").length, 2);
  h.unmount();
});

test("time update and reschedule actions validate new slots and send the current version", async () => {
  const existing = "2099-04-01T02:00:00.000Z";
  let current = sampleRequest({
    id: "req-update",
    applicationId: "app-update",
    status: "needs_update",
    preferredSlots: [existing],
  });
  const h = fixture({
    application: baseApplication({ id: "app-update", workflowVersion: 11 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-update") return [current];
      if (path === "/interview-requests/req-update/actions") {
        const body = JSON.parse(init.body);
        if (body.action === "update") current = { ...current, status: "claimed", preferredSlots: body.preferredSlots };
        return current;
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  let tree = await h.settle();
  assert.doesNotMatch(h.text(tree), /已面试|已完成 0 轮/);
  assert.ok(h.nodes(tree).some(node => node.type === "summary" && text(node) === "背景详情"));
  assert.ok(h.nodes(tree).some(node => node.type === "summary" && text(node) === "补充时间 / 取消约面"));
  h.click("补充可约时间");
  tree = await h.settle();
  assert.ok(h.byLabel("补充可约时间", tree));
  assert.match(h.text(tree), /原可约时间/);
  h.click("提交补充时间");
  tree = await h.settle();
  assert.ok(h.nodes(tree).some(node =>
    node.props?.role === "alert" && text(node).includes("请至少添加一个新的可约时间。")));
  assert.equal(h.calls.some(call => call.path === "/interview-requests/req-update/actions"), false);

  const newSlotInput = "2099-04-02T11:00";
  h.field("添加可约时间").props.onChange({ target: { value: newSlotInput } });
  h.render();
  h.click("添加时间");
  h.render();
  h.click("提交补充时间");
  tree = await h.settle();
  const updateAction = h.calls.find(call => call.path === "/interview-requests/req-update/actions");
  assert.deepEqual(updateAction.body, {
    version: 11,
    action: "update",
    preferredSlots: [existing, new Date(newSlotInput).toISOString()].sort(),
  });
  assert.match(h.text(tree), /已补充可约时间并通知 HR 继续安排。/);
  h.unmount();

  const reschedule = fixture({
    application: baseApplication({ id: "app-reschedule", workflowVersion: 3 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-reschedule") {
        return [sampleRequest({
          id: "req-reschedule",
          applicationId: "app-reschedule",
          status: "invited",
          startsAt: "2099-05-01T02:00:00.000Z",
          preferredSlots: [],
        })];
      }
      if (path === "/interview-requests/req-reschedule/actions") {
        const body = JSON.parse(init.body);
        return sampleRequest({ id: "req-reschedule", applicationId: "app-reschedule", status: "reschedule", ...body });
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  await reschedule.settle();
  reschedule.click("申请改期");
  await reschedule.settle();
  assert.ok(reschedule.byLabel("申请改期"));
  reschedule.click("提交改期申请");
  tree = await reschedule.settle();
  assert.ok(reschedule.nodes(tree).some(node =>
    node.props?.role === "alert" && text(node).includes("请先添加至少一个可约时间。")));
  assert.equal(reschedule.calls.some(call => call.path === "/interview-requests/req-reschedule/actions"), false);
  const slotInput = "2099-05-02T09:00";
  reschedule.field("添加可约时间").props.onChange({ target: { value: slotInput } });
  reschedule.render();
  reschedule.click("添加时间");
  reschedule.render();
  reschedule.click("提交改期申请");
  tree = await reschedule.settle();
  const rescheduleAction = reschedule.calls.find(call => call.path === "/interview-requests/req-reschedule/actions");
  assert.deepEqual(rescheduleAction.body, {
    version: 3,
    action: "reschedule",
    preferredSlots: [new Date(slotInput).toISOString()],
  });
  assert.match(reschedule.text(tree), /已提交改期时间，等待 HR 重新发出邀请。/);
  reschedule.unmount();
});

test("cancel requires confirmation and sends a versioned cancel action", async () => {
  let current = sampleRequest({ id: "req-cancel", applicationId: "app-cancel", status: "claimed" });
  const h = fixture({
    application: baseApplication({ id: "app-cancel", workflowVersion: 4 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-cancel") return [current];
      if (path === "/interview-requests/req-cancel/actions") {
        const body = JSON.parse(init.body);
        if (body.action === "cancel") current = { ...current, status: "cancelled" };
        return current;
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  let tree = await h.settle();
  h.click("取消约面");
  tree = await h.settle();
  assert.ok(h.byLabel("确认取消约面", tree));
  assert.equal(h.calls.some(call => call.path === "/interview-requests/req-cancel/actions"), false);
  h.click("暂不取消");
  tree = await h.settle();
  assert.equal(h.byLabel("确认取消约面", tree), undefined);
  h.click("取消约面");
  await h.settle();
  h.click("确认取消约面");
  tree = await h.settle();
  const action = h.calls.find(call => call.path === "/interview-requests/req-cancel/actions");
  assert.deepEqual(action.body, { version: 4, action: "cancel" });
  assert.match(h.text(tree), /本轮约面已取消。/);
  assert.match(h.text(tree), /已取消/);
  assert.doesNotMatch(h.text(tree), /已面试|已完成 0 轮/);
  assert.ok(h.button("通知 HR 约二面", tree));
  h.unmount();
});

test("双人评分从旧面试详情进入专属评分页，不能在旧四项表单提前打分或取消", async () => {
  const h = fixture({
    application: baseApplication({ id: "app-team", workflowVersion: 5 }),
    request: async path => {
      if (path === "/interview-requests?applicationId=app-team") {
        return [sampleRequest({
          id: "req-team", applicationId: "app-team", status: "confirmed", startsAt: "2020-01-01T00:00:00.000Z",
          ratings: { technical: { status: "draft" }, hr: { status: "pending", interviewFinished: true } },
        })];
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  const tree = await h.settle();
  assert.match(h.text(tree), /填写技术评分/);
  assert.ok(h.nodes(tree).some(node => node.type === "a" && node.props.href.endsWith("?applicationId=app-team#technical-score")));
  assert.doesNotMatch(h.text(tree), /改期 \/ 取消约面|保存草稿|提交评分/);
  assert.ok(!h.nodes(tree).some(node => node.type === "input" && node.props.type === "number"));
  h.unmount();
});

test("scoring waits for the start time and validates four metrics before draft or submit", async () => {
  const future = fixture({
    application: baseApplication({ id: "app-future", workflowVersion: 5 }),
    request: async path => {
      if (path === "/interview-requests?applicationId=app-future") {
        return [sampleRequest({
          id: "req-future",
          applicationId: "app-future",
          status: "invited",
          startsAt: "2099-06-01T02:00:00.000Z",
        })];
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  let tree = await future.settle();
  assert.match(future.text(tree), /面试尚未开始。面试结束后再打分。/);
  assert.equal(future.nodes(tree).some(node => node.type === "input" && node.props.type === "number"), false);
  assert.equal(future.nodes(tree).some(node => node.type === "button" && text(node) === "提交评分"), false);
  assert.equal(future.calls.some(call => call.path.includes("/actions")), false);
  future.unmount();

  let lastAction = null;
  const started = fixture({
    application: baseApplication({ id: "app-score", workflowVersion: 5 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-score") {
        return [sampleRequest({
          id: "req-score",
          applicationId: "app-score",
          status: "confirmed",
          startsAt: "2020-01-01T00:00:00.000Z",
          scores: [80, null, null, null],
        })];
      }
      if (path === "/interview-requests/req-score/actions") {
        lastAction = JSON.parse(init.body);
        return null;
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  await started.settle();
  const scoreInputs = () => {
    const root = started.render();
    const section = started.byLabel("面试评分", root);
    assert.ok(section);
    return walk(section).filter(node => node.type === "input" && node.props.type === "number");
  };
  assert.deepEqual(scoreInputs().map(node => node.props.value), ["80", "", "", ""]);
  started.click("提交评分");
  tree = await started.settle();
  assert.ok(started.nodes(tree).some(node =>
    node.props?.role === "alert" && text(node).includes("请填写「心理成熟度与稳定性」评分。")));
  assert.equal(lastAction, null);

  const setScore = (index, value) => {
    const inputs = scoreInputs();
    inputs[index].props.onChange({ target: { value } });
    started.render();
  };
  setScore(1, "101");
  started.click("保存草稿");
  tree = await started.settle();
  assert.ok(started.nodes(tree).some(node =>
    node.props?.role === "alert" && text(node).includes("「心理成熟度与稳定性」需在 0–100 之间。")));
  assert.equal(lastAction, null);

  setScore(1, "85");
  setScore(2, "90");
  setScore(3, "95");
  started.click("保存草稿");
  tree = await started.settle();
  assert.deepEqual(lastAction, { version: 5, action: "score", scores: [80, 85, 90, 95], submit: false });
  assert.match(started.text(tree), /评分草稿已保存，尚未提交。/);

  setScore(0, "88");
  started.click("提交评分");
  tree = await started.settle();
  assert.deepEqual(lastAction, { version: 5, action: "score", scores: [88, 85, 90, 95], submit: true });
  assert.match(started.text(tree), /评分已提交，本轮面试已完成。/);
  started.unmount();
});

test("completed requests show retained scores without edit controls", async () => {
  const withScores = fixture({
    application: baseApplication({ id: "app-done", workflowVersion: 2 }),
    request: async path => {
      if (path === "/interview-requests?applicationId=app-done") {
        return [sampleRequest({
          id: "req-done",
          applicationId: "app-done",
          status: "completed",
          startsAt: "2020-01-01T00:00:00.000Z",
          scores: [70, 80, 90, 100],
        })];
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  let tree = await withScores.settle();
  const box = withScores.byLabel("已提交评分", tree);
  assert.ok(box);
  const scoresText = text(box);
  assert.match(scoresText, /底层软素质：70/);
  assert.match(scoresText, /心理成熟度与稳定性：80/);
  assert.match(scoresText, /学习与适应潜力：90/);
  assert.match(scoresText, /成果与价值契合：100/);
  assert.equal(withScores.nodes(tree).some(node => node.type === "input" && node.props.type === "number"), false);
  assert.equal(withScores.nodes(tree).some(node =>
    node.type === "button" && ["保存草稿", "提交评分"].includes(text(node))), false);
  assert.match(withScores.text(tree), /已完成 1 轮/);
  assert.match(withScores.text(tree), /已完成/);
  assert.match(withScores.text(tree), /二面/);
  assert.doesNotMatch(withScores.text(tree), /已提交 · 已完成/);
  withScores.unmount();

  const empty = fixture({
    application: baseApplication({ id: "app-done-empty", workflowVersion: 2 }),
    request: async path => {
      if (path === "/interview-requests?applicationId=app-done-empty") {
        return [sampleRequest({
          id: "req-done-empty",
          applicationId: "app-done-empty",
          status: "completed",
          scores: null,
        })];
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  tree = await empty.settle();
  assert.match(empty.text(tree), /本轮已完成，暂无评分记录。/);
  assert.match(empty.text(empty.byLabel("已完成轮数", tree)), /已完成 1 轮/);
  assert.equal(empty.byLabel("已提交评分", tree), undefined);
  empty.unmount();
});

test("authorization loss during an action clears local scores and refreshes through the board", async () => {
  const store = fixture({ application: baseApplication() }).createReviewInterviewStore();
  let listCalls = 0;
  const h = fixture({
    stateStore: store,
    application: baseApplication({ id: "app-auth", workflowVersion: 6 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-auth") {
        listCalls++;
        if (listCalls === 1) {
          return [sampleRequest({
            id: "req-auth",
            applicationId: "app-auth",
            status: "confirmed",
            startsAt: "2020-01-01T00:00:00.000Z",
          })];
        }
        throw Object.assign(new Error("无权访问"), { status: 403 });
      }
      if (path === "/interview-requests/req-auth/actions") {
        assert.equal(init.method, "POST");
        throw Object.assign(new Error("已撤回"), { status: 403 });
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  let tree = await h.settle();
  h.field("底层软素质").props.onChange({ target: { value: "88" } });
  h.render();
  assert.equal(store.scoreDrafts["req-auth"][0], "88");
  h.click("取消约面");
  await h.settle();
  h.click("确认取消约面");
  tree = await h.settle();
  assert.equal(h.refreshCalls.length, 1);
  assert.equal(listCalls, 2);
  assert.ok(h.nodes(tree).some(node =>
    node.props?.role === "alert" && text(node).includes("当前投递授权已变化，无法继续读取约面信息。")));
  assert.deepEqual(store.scoreDrafts, {});
  assert.deepEqual(store.scoreTouched, {});
  assert.equal(store.error, "当前投递授权已变化，已清除约面信息。");
  assert.equal(h.byLabel("面试评分", tree), undefined);
  assert.equal(h.nodes(tree).some(node => node.type === "button" && text(node) === "通知 HR 约一面"), false);
  h.unmount();
});

test("conflicting actions refresh and report the conflict without retrying", async () => {
  let actionCalls = 0;
  const h = fixture({
    application: baseApplication({ id: "app-conflict", workflowVersion: 8 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-conflict") {
        return [sampleRequest({ id: "req-conflict", applicationId: "app-conflict", status: "claimed" })];
      }
      if (path === "/interview-requests/req-conflict/actions") {
        assert.equal(init.method, "POST");
        actionCalls++;
        throw Object.assign(new Error("版本冲突"), { status: 409 });
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  await h.settle();
  h.click("取消约面");
  await h.settle();
  h.click("确认取消约面");
  const tree = await h.settle();
  assert.equal(actionCalls, 1);
  assert.equal(h.refreshCalls.length, 1);
  assert.ok(h.nodes(tree).some(node =>
    node.props?.role === "alert" &&
    text(node).includes("约面记录或投递状态已更新，正在刷新当前候选人，请核对后再操作。")));
  h.unmount();
});

test("create conflict keeps the dialog and entered draft for review", async () => {
  const job = {
    jobId: "job-a",
    enterpriseId: "ent-a",
    title: "数据工程师",
    status: "published",
    reviewerId: "rv",
    hrId: "hr1",
    version: 1,
  };
  let createCalls = 0;
  const h = fixture({
    application: baseApplication({ id: "app-create-conflict", workflowVersion: 2 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-create-conflict") return [];
      if (path === "/workspace/jobs") return [job];
      if (path === "/enterprises/ent-a/staff") return [{ userId: "hr1", displayName: "HR 一", role: "hr" }];
      if (path === "/applications/app-create-conflict/interview-requests") {
        assert.equal(init.method, "POST");
        createCalls++;
        throw Object.assign(new Error("版本冲突"), { status: 409 });
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  await h.settle();
  h.click("通知 HR 约一面");
  await h.settle();
  h.field("内部备注").props.onChange({ target: { value: "保留这份备注" } });
  h.render();
  h.click("通知 HR 约面");
  const tree = await h.settle();
  assert.equal(createCalls, 1);
  assert.equal(h.refreshCalls.length, 1);
  assert.ok(h.nodes(tree).some(node => node.props?.role === "dialog"));
  assert.ok(h.nodes(tree).some(node =>
    node.props?.role === "alert" &&
    text(node).includes("约面记录或投递状态已更新，正在刷新当前候选人，请核对后再操作。")));
  assert.equal(h.field("内部备注", tree).props.value, "保留这份备注");
  h.unmount();
});

test("withdrawn applications do not load requests and report inactive", async () => {
  const h = fixture({
    application: baseApplication({ status: "withdrawn" }),
    request: async () => {
      throw new Error("should not request");
    },
  });
  const tree = await h.settle();
  assert.equal(tree, null);
  assert.equal(h.calls.length, 0);
  assert.ok(h.activeCalls.length > 0);
  assert.ok(h.activeCalls.every(value => value === false));
  h.unmount();
});

test("stored review state resets when the fixed application report changes", async () => {
  const draft = {
    roundNumber: "9",
    hrId: "hr9",
    format: "phone",
    durationMin: "30",
    slots: ["2099-01-01T00:00:00.000Z"],
    slotInput: "",
    focusIds: ["r-old"],
    internalNote: "旧备注",
    urgent: true,
  };
  const store = {
    key: "old:old",
    dialogOpen: true,
    dialogDraft: draft,
    dialogError: "旧错误",
    scoreDrafts: { old: ["1"] },
    scoreTouched: { old: true },
    notice: "旧通知",
    error: "旧错误提示",
  };
  const h = fixture({
    stateStore: store,
    application: baseApplication({
      id: "app-new",
      reportId: "report-new",
      report: {
        id: "report-new",
        jobId: "job-a",
        createdAt: "2026-12-19T00:00:00.000Z",
        items: [],
        materials: [],
      },
    }),
    request: async path => {
      if (path === "/interview-requests?applicationId=app-new") return [];
      throw new Error(`unexpected request ${path}`);
    },
  });
  const tree = await h.settle();
  assert.equal(store.key, "app-new:report-new");
  assert.equal(store.dialogOpen, false);
  assert.equal(store.dialogDraft, null);
  assert.equal(store.dialogError, "");
  assert.deepEqual(store.scoreDrafts, {});
  assert.deepEqual(store.scoreTouched, {});
  assert.equal(store.notice, "");
  assert.equal(store.error, "");
  assert.doesNotMatch(h.text(tree), /旧通知|旧错误提示/);
  assert.equal(h.nodes(tree).some(node => node.props?.role === "dialog"), false);
  h.unmount();
});

test("invited requests can be scored after the agreed start without confirmation, zero scores are valid, and only submitted scores count", async () => {
  let current = sampleRequest({
    id: "req-invited",
    applicationId: "app-invited",
    roundNumber: 1,
    status: "invited",
    startsAt: "2020-01-01T00:00:00.000Z",
    confirmedAt: null,
    scores: null,
  });
  const h = fixture({
    application: baseApplication({ id: "app-invited", workflowVersion: 9 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-invited") return [current];
      if (path === "/interview-requests/req-invited/actions") {
        assert.equal(init.method, "POST");
        const body = JSON.parse(init.body);
        assert.equal(body.action, "score");
        current = {
          ...current,
          status: body.submit ? "completed" : "invited",
          scores: body.scores,
        };
        return current;
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  let tree = await h.settle();
  const progressText = h.text(h.byLabel("约面进度", tree));
  assert.match(progressText, /邀请已发出/);
  assert.doesNotMatch(progressText, /待确认|等待.*确认|求职者已确认/);
  assert.doesNotMatch(progressText, /已面试|已完成 0 轮/);
  assert.match(progressText, /一面/);

  const scoreInputs = () => {
    const root = h.render();
    const section = h.byLabel("面试评分", root);
    assert.ok(section);
    return walk(section).filter(node => node.type === "input" && node.props.type === "number");
  };
  assert.equal(scoreInputs().length, 4);
  const setScore = (index, value) => {
    const inputs = scoreInputs();
    inputs[index].props.onChange({ target: { value } });
    h.render();
  };
  for (const index of [0, 1, 2, 3]) setScore(index, "0");

  h.click("保存草稿");
  tree = await h.settle();
  let actions = h.calls.filter(call => call.path === "/interview-requests/req-invited/actions");
  assert.equal(actions.length, 1);
  assert.deepEqual(actions[0].body, {
    version: 9,
    action: "score",
    scores: [0, 0, 0, 0],
    submit: false,
  });
  assert.doesNotMatch(h.text(tree), /已面试|已完成 0 轮/);
  assert.ok(h.button("提交评分", tree));

  h.click("提交评分");
  tree = await h.settle();
  actions = h.calls.filter(call => call.path === "/interview-requests/req-invited/actions");
  assert.equal(actions.length, 2);
  assert.deepEqual(actions[1].body, {
    version: 9,
    action: "score",
    scores: [0, 0, 0, 0],
    submit: true,
  });
  assert.match(h.text(h.byLabel("已完成轮数", tree)), /已完成 1 轮/);
  const saved = h.text(h.byLabel("已提交评分", tree));
  assert.match(saved, /底层软素质：0/);
  assert.match(saved, /心理成熟度与稳定性：0/);
  assert.match(saved, /学习与适应潜力：0/);
  assert.match(saved, /成果与价值契合：0/);
  assert.equal(h.nodes(tree).some(node => node.type === "button" && text(node) === "提交评分"), false);
  h.unmount();
});

test("completed first round directly notifies HR for the second round with the next round number", async () => {
  const job = {
    jobId: "job-a",
    enterpriseId: "ent-a",
    title: "数据工程师",
    status: "published",
    reviewerId: "rv",
    hrId: "hr1",
    version: 1,
  };
  let currentRequests = [sampleRequest({
    id: "req-r1",
    applicationId: "app-next",
    roundNumber: 1,
    status: "completed",
    startsAt: "2020-01-01T00:00:00.000Z",
    scores: [0, 80, 90, 100],
  })];
  const createdBodies = [];
  const h = fixture({
    application: baseApplication({ id: "app-next", workflowVersion: 12 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-next") return currentRequests;
      if (path === "/workspace/jobs") return [job];
      if (path === "/enterprises/ent-a/staff") {
        return [{ userId: "hr1", displayName: "HR 一", role: "hr" }];
      }
      if (path === "/applications/app-next/interview-requests") {
        assert.equal(init.method, "POST");
        const body = JSON.parse(init.body);
        createdBodies.push(body);
        const created = sampleRequest({
          id: "req-r2",
          applicationId: "app-next",
          roundNumber: body.roundNumber,
          status: "queued",
          startsAt: null,
        });
        currentRequests = [...currentRequests, created];
        return created;
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  let tree = await h.settle();
  assert.match(h.text(h.byLabel("已完成轮数", tree)), /已完成 1 轮/);
  const historyText = h.text(h.byLabel("轮次历史", tree));
  assert.match(historyText, /一面/);
  assert.match(historyText, /已完成/);
  assert.equal(h.button("通知 HR 约二面", tree).props.disabled, false);

  h.click("通知 HR 约二面");
  tree = await h.settle();
  assert.ok(h.nodes(tree).some(node => node.props?.role === "dialog"));
  assert.match(h.text(tree), /请 HR 约面 · 二面/);
  h.click("通知 HR 约面");
  tree = await h.settle();
  assert.equal(createdBodies.length, 1);
  assert.deepEqual(createdBodies[0], {
    version: 12,
    roundNumber: 2,
    hrId: "hr1",
    format: "video",
    durationMin: 45,
    preferredSlots: [],
    focusEvidenceIds: [],
    internalNote: "",
    urgent: false,
  });
  assert.match(h.text(tree), /已通知 HR。正式邀请将由 HR 发送。/);
  h.unmount();
});

test("a cancelled round can be rebooked with the same round number and history keeps completed rounds separate", async () => {
  const job = {
    jobId: "job-a",
    enterpriseId: "ent-a",
    title: "数据工程师",
    status: "published",
    reviewerId: "rv",
    hrId: "hr1",
    version: 1,
  };
  const requests = [
    sampleRequest({
      id: "req-r1-done",
      applicationId: "app-rebook",
      roundNumber: 1,
      status: "completed",
      startsAt: "2020-01-01T00:00:00.000Z",
      createdAt: "2026-12-19T00:00:00.000Z",
      scores: [70, 80, 90, 100],
    }),
    sampleRequest({
      id: "req-r2-cancelled",
      applicationId: "app-rebook",
      roundNumber: 2,
      status: "cancelled",
      createdAt: "2026-12-19T03:00:00.000Z",
    }),
  ];
  const createdBodies = [];
  const h = fixture({
    application: baseApplication({ id: "app-rebook", workflowVersion: 4 }),
    request: async (path, init) => {
      if (path === "/interview-requests?applicationId=app-rebook") return requests;
      if (path === "/workspace/jobs") return [job];
      if (path === "/enterprises/ent-a/staff") {
        return [{ userId: "hr1", displayName: "HR 一", role: "hr" }];
      }
      if (path === "/applications/app-rebook/interview-requests") {
        const body = JSON.parse(init.body);
        createdBodies.push(body);
        return sampleRequest({
          id: "req-r2-new",
          applicationId: "app-rebook",
          roundNumber: body.roundNumber,
          status: "queued",
        });
      }
      throw new Error(`unexpected request ${path}`);
    },
  });
  let tree = await h.settle();
  assert.match(h.text(h.byLabel("已完成轮数", tree)), /已完成 1 轮/);
  const historyText = h.text(h.byLabel("轮次历史", tree));
  assert.match(historyText, /一面/);
  assert.match(historyText, /二面/);
  assert.match(historyText, /已完成/);
  assert.match(historyText, /已取消/);
  assert.ok(h.button("通知 HR 约二面", tree));

  h.click("通知 HR 约二面");
  tree = await h.settle();
  assert.match(h.text(tree), /请 HR 约面 · 二面/);
  h.click("通知 HR 约面");
  tree = await h.settle();
  assert.equal(createdBodies.length, 1);
  assert.equal(createdBodies[0].roundNumber, 2);
  assert.equal(createdBodies[0].version, 4);
  h.unmount();
});
