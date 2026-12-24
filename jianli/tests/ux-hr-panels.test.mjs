// UX regression for HR results comparison, feedback/archive panels and HR scheduling.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";
import { transform } from "sucrase";
import * as identity from "../src/lib/demo-display-identity.js";
import * as interviewRounds from "../src/lib/interview-rounds.ts";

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
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(key => {
    assert.ok(Object.hasOwn(modules, key), "Unexpected component dependency: " + key);
    return modules[key];
  }, mod, mod.exports);
  return mod.exports;
}

const cssModule = new Proxy({}, { get: (_, key) => String(key) });
const cssDep = { __esModule: true, default: cssModule };

const desk = loadTs("lib/recruitment.ts", {
  "./demo-display-identity.js": identity,
  "./interview-rounds.ts": interviewRounds,
});
const labels = loadTs("lib/application-display.ts");
const review = loadTs("lib/recruitment-review.ts", { "./recruitment": desk });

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
      return {
        ...node,
        props: {
          ...node.props,
          children: expand(node.props.children, path + "/" + String(node.type) + key),
        },
      };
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
        try { effect.cleanup?.(); } catch { /* cleanup failures must not mask the test */ }
        const cleanup = effect.fn();
        if (effect.inst.hooks[effect.index]) effect.inst.hooks[effect.index].cleanup = cleanup;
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
              try { cell.cleanup(); } catch { /* ignore */ }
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

const baseEntry = {
  applicationId: "app-a", candidateId: "user-a", jobId: "job-a", version: 3,
  name: "甲", jobTitle: "后端工程师", reviewed: true, replyKind: null, replyText: null,
  finalResult: null, archived: false, rounds: [],
};
const at = "2026-12-20T08:00:00.000Z";
const legacyRound = (roundNumber = 1) => ({
  roundNumber, startsAt: "2026-12-19T02:00:00.000Z", location: "一号会议室",
  status: "submitted", scores: [0, 89, 90, 100],
});

function createResults(props) {
  const vm = makeVm();
  const RoundPicker = ({ rounds, value, onChange }) => runtime.jsx("fieldset", {
    children: rounds.map(number => runtime.jsx("button", {
      type: "button", "aria-pressed": value === number, onClick: () => onChange(number),
      children: `第 ${number} 轮`,
    }, number)),
  });
  const ComparisonStub = ({ entries, roundNumber }) => runtime.jsx("table", {
    "data-round": roundNumber,
    children: runtime.jsx("tbody", {
      children: entries.map(item => runtime.jsx("tr", {
        "data-id": item.applicationId,
        children: runtime.jsx("td", { children: `${item.name} ${item.jobTitle}` }),
      }, item.applicationId)),
    }),
  });
  const Results = compileTsx("components/RecruitmentDeskResults.tsx", {
    "react": vm.hooks,
    "react/jsx-runtime": runtime,
    "@/components/InterviewComparison": { __esModule: true, default: ComparisonStub },
    "@/lib/recruitment": desk,
    "./RecruitmentDeskPanels": { RoundPicker },
    "./RecruitmentDesk.module.css": cssDep,
    "./RecruitmentDeskUx.module.css": cssDep,
  }).default;
  return vm.mount(Results, props);
}

test("未面试的投递不显示虚构的一面，轮次切换只取当前选择的投递", async () => {
  const entries = [
    { ...baseEntry, applicationId: "new", name: "甲", rounds: [] },
    { ...baseEntry, applicationId: "other", name: "乙", rounds: [legacyRound(), { ...legacyRound(), roundNumber: 2 }] },
  ];
  const first = createResults({ entries, selectedId: "new", renderFollowup: () => "未面试结束" });
  const direct = text(await first.settle());
  assert.match(direct, /未面试结束/);
  assert.doesNotMatch(direct, /第 [12] 轮/);
  const interview = createResults({ entries, selectedId: "other" });
  assert.match(text(await interview.settle()), /第 1 轮.*第 2 轮/s);
});

test("面试结果默认只显示单人，需主动进入对比并手动选择其他人", async () => {
  const entries = [
    { ...baseEntry, applicationId: "app-a", name: "甲", jobTitle: "后端工程师", rounds: [legacyRound()] },
    { ...baseEntry, applicationId: "app-b", name: "乙", jobTitle: "前端工程师", rounds: [legacyRound()] },
    { ...baseEntry, applicationId: "app-c", name: "丙", jobTitle: "运营", rounds: [] },
  ];
  const h = createResults({ entries, selectedId: "app-b", renderFollowup: item => "处理反馈：" + item.name });
  let tree = await h.settle();
  let body = text(tree);
  assert.doesNotMatch(body, /选择对比投递|已选 1 份/);
  assert.equal(flat(tree).filter(node => node.type === "tr").length, 1);
  assert.match(body, /乙 前端工程师.*处理反馈：乙/);
  assert.doesNotMatch(body, /甲 后端工程师|丙 运营/);
  assert.equal(flat(tree).some(node => node.type === "input" && node.props.type === "checkbox"), false);
  assert.doesNotMatch(body, /全选当前名单/);

  buttonByText(tree, "对比其他投递").props.onClick();
  tree = await h.settle();
  assert.equal(flat(tree).filter(node => node.type === "tr").length, 0, "未选择其他人时不展示对比表");
  assert.match(text(tree), /请选择另一位候选人/);
  assert.doesNotMatch(text(tree), /勾选其他候选人后开始对比/);
  assert.doesNotMatch(text(tree), /处理反馈/);
  const boxes = flat(tree).filter(node => node.type === "input" && node.props.type === "checkbox");
  assert.equal(boxes.length, 2);
  assert.ok(boxes.every(node => node.props.checked === false), "进入对比后不自动勾选其他人");

  boxes[0].props.onChange();
  tree = await h.settle();
  const rows = flat(tree).filter(node => node.type === "tr").map(text);
  assert.doesNotMatch(text(tree), /请选择另一位候选人/);
  assert.equal(rows.length, 2);
  assert.ok(rows.some(row => /甲 后端工程师/.test(row)));
  assert.ok(rows.some(row => /乙 前端工程师/.test(row)));
  assert.ok(!rows.some(row => /丙 运营/.test(row)));
  assert.doesNotMatch(text(tree), /全选当前名单/);

  buttonByText(tree, "返回单人结果").props.onClick();
  tree = await h.settle();
  const singleRows = flat(tree).filter(node => node.type === "tr").map(text);
  assert.equal(singleRows.length, 1);
  assert.match(singleRows[0], /乙 前端工程师/);
  assert.match(text(tree), /处理反馈：乙/);
  h.unmount();
});

test("未指定选中人时默认取首位候选人，不自动全选当前页", async () => {
  const entries = [
    { ...baseEntry, applicationId: "app-a", name: "甲", jobTitle: "后端工程师", rounds: [legacyRound()] },
    { ...baseEntry, applicationId: "app-b", name: "乙", jobTitle: "前端工程师", rounds: [legacyRound()] },
  ];
  const h = createResults({ entries });
  const tree = await h.settle();
  assert.equal(flat(tree).filter(node => node.type === "tr").length, 1);
  assert.match(text(tree), /甲 后端工程师/);
  assert.doesNotMatch(text(tree), /乙 前端工程师/);
  assert.doesNotMatch(text(tree), /选择对比投递|已选 1 份/);
  h.unmount();
});

function createPanels(props) {
  const vm = makeVm();
  const ratingsStub = {
    __esModule: true,
    default: () => null,
    HrRatingFields: () => null,
    HrReviewResult: ({ review: value }) => runtime.jsx("div", { children: `HR 评价：${value.levels.join("/")}` }),
    RatingResults: () => runtime.jsx("div", { children: "双方评分" }),
    useMeetings: () => ({ rows: [], current: null, error: "", refresh() {} }),
  };
  const FinalResultModule = compileTsx("components/RecruitmentDeskFinalResult.tsx", {
    "react": vm.hooks,
    "react/jsx-runtime": runtime,
    "@/lib/recruitment": desk,
    "./RecruitmentDesk.module.css": cssDep,
  });
  const Panels = compileTsx("components/RecruitmentDeskPanels.tsx", {
    "react": vm.hooks,
    "react/jsx-runtime": runtime,
    "@/lib/scheduling": { listRequests: async () => [] },
    "@/lib/interview-rounds": interviewRounds,
    "@/lib/recruitment": desk,
    "@/lib/recruitment-review": review,
    "@/lib/application-display": labels,
    "./InterviewRatings": ratingsStub,
    "./TechnicalReview.module.css": {}, "./RoundReport": {__esModule:true,default:()=>null}, "./ResumePortrait": {}, "./ApplicationFixedReport": {
      __esModule: true,
      AuthorizedReportReader: () => null,
      CompleteFixedRequirements: () => null,
      FixedReportOverview: () => null,
      frozenReport: () => undefined,
    },
    "./ApplicationReply": { __esModule: true, default: () => runtime.jsx("div", { children: "已发送回复" }) },
    "./RecruitmentDeskFinalResult": {
      __esModule: true,
      default: FinalResultModule.default,
      FinalResultRecord: FinalResultModule.FinalResultRecord,
    },
    "./RecruitmentDesk.module.css": cssDep,
  }).default;
  return vm.mount(Panels, {
    entry: props.entry, step: props.step, application: null, resultShown: props.resultShown,
    busy: Boolean(props.busy), act: props.act ?? (async () => {}),
    buffer: [null, () => {}], onUpdated: () => {},
  });
}

test("单人结果下继续处理反馈，再独立核对归档，没有自动发送或归档", async () => {
  const actions = [];
  const h = createPanels({
    entry: { ...baseEntry, rounds: [legacyRound(1)], finalResult: { kind: "passed", at } },
    step: "feedback", resultShown: true, act: async action => actions.push(action),
  });
  const tree = await h.settle();
  assert.doesNotMatch(text(tree), /内部评估|查看各轮明细/);
  assert.match(text(tree), /给求职者的反馈.*最终结果 · 面试通过.*下一步 · 核对归档清单.*确认归档/);
  assert.equal(buttonByText(tree, "确认归档").props.disabled, true);
  assert.deepEqual(actions, []);
  h.unmount();
});

test("内部评分明细折叠，已发送的最终结果只放在求职者反馈区域", async () => {
  const entry = {
    ...baseEntry,
    rounds: [legacyRound(1), legacyRound(2)],
    finalResult: { kind: "passed", at },
  };
  const h = createPanels({ entry, step: "feedback" });
  const tree = await h.settle();
  const body = text(tree);
  assert.match(body, /内部评估 · 仅企业可见/);
  const publicPanel = flat(tree).find(node => node.props?.["aria-label"] === "给求职者的反馈");
  assert.ok(publicPanel);
  assert.match(text(publicPanel), /给求职者的反馈.*最终结果 · 面试通过.*已通知求职者/);
  assert.doesNotMatch(text(publicPanel), /内部评估|面试评分|评语/);
  const internal = flat(tree).find(node => node.props?.["aria-label"] === "内部评估");
  assert.ok(internal && !text(internal).includes("面试通过"));
  assert.ok(body.indexOf("已完成 2 轮") < body.indexOf("查看各轮明细（2 轮）"));
  assert.ok(body.indexOf("查看各轮明细（2 轮）") < body.indexOf("一面 · 已提交"));
  assert.match(body, /0 分/);
  const details = flat(tree).find(node => node.type === "details" && text(node).includes("查看各轮明细（2 轮）"));
  assert.ok(details);
  assert.notEqual(details.props.open, true);
  h.unmount();
});

test("给求职者的回复先提示一次性和归档后果，预览仅包含对外内容且风险持续可见", async t => {
  const original = globalThis.window;
  t.after(() => { if (original) globalThis.window = original; else delete globalThis.window; });
  const prompts = [], actions = [];
  globalThis.window = { confirm: text => prompts.push(text) === 2 };
  const entry = { ...baseEntry, reviewed: true, rounds: [legacyRound(1)] };
  const h = createPanels({ entry, step: "feedback", act: async action => actions.push(action) });
  let tree = await h.settle();
  let body = text(tree);
  assert.match(body, /每份投递只能回复一次/);
  assert.match(body, /归档后将无法补发最终结果/);
  assert.ok(flat(tree).some(node => node.type === "textarea" && node.props.name === "replyText"));

  const select = flat(tree).find(node => node.type === "select" && node.props.name === "replyKind");
  select.props.onChange({ target: { value: "continue" } });
  tree = await h.settle();
  flat(tree).find(node => node.type === "textarea" && node.props.name === "replyText")
    .props.onChange({ target: { value: "请补充项目材料" } });
  tree = await h.settle();
  buttonByText(tree, "预览回复").props.onClick();
  tree = await h.settle();
  body = text(tree);
  const preview = flat(tree).find(node => node.props?.["aria-label"] === "求职者可见回复预览");
  assert.ok(preview);
  assert.match(text(preview), /继续沟通/);
  assert.match(text(preview), /请补充项目材料/);
  assert.doesNotMatch(text(preview), /内部评估|评分|评语|面试通过/);
  assert.match(body, /每份投递只能回复一次/);
  assert.match(body, /归档后将无法补发最终结果/);
  assert.match(body, /确认发送站内回复/);
  buttonByText(tree, "确认发送站内回复").props.onClick();
  tree = await h.settle();
  assert.equal(actions.length, 0);
  assert.ok(prompts[0].includes(entry.name) && prompts[0].includes(entry.jobTitle));
  assert.match(prompts[0], /请补充项目材料/);
  assert.doesNotMatch(prompts[0], /内部评估|评分|评语/);
  buttonByText(tree, "确认发送站内回复").props.onClick();
  assert.deepEqual(actions, [{ kind: "reply", replyKind: "continue", text: "请补充项目材料" }]);
  h.unmount();
});

test("归档页先列核对清单，轮次与旧评分明细折叠且风险提示不折叠", async () => {
  const entry = {
    ...baseEntry, reviewed: true, replyKind: "continue", replyText: "已收到",
    rounds: [legacyRound(1)], finalResult: null,
  };
  const h = createPanels({ entry, step: "archive" });
  const tree = await h.settle();
  const body = text(tree);
  assert.match(body, /归档清单/);
  assert.match(body, /最终结果：尚未确认最终结果/);
  assert.match(body, /此前回复：继续沟通/);
  assert.match(body, /面试轮次：已完成 1 轮（共 1 轮安排）/);
  assert.match(body, /归档后无法再确认最终结果/);
  assert.ok(body.indexOf("归档清单") < body.indexOf("查看各轮明细（1 轮）"));
  assert.ok(body.indexOf("此前回复：继续沟通") < body.indexOf("查看各轮明细（1 轮）"));
  const details = flat(tree).find(node => node.type === "details" && text(node).includes("查看各轮明细（1 轮）"));
  assert.ok(details);
  assert.notEqual(details.props.open, true);
  assert.match(text(details), /0 分/);
  assert.doesNotMatch(text(details), /归档后无法/);
  assert.match(body, /确认不发送最终结果并归档，归档后无法补发/);
  assert.match(body, new RegExp(`${entry.name} · ${entry.jobTitle}`));
  h.unmount();
});

function browserEnvironment(t) {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const listeners = new Map();
  const location = {
    search: "", pathname: "/recruitment", hash: "",
    href: "http://127.0.0.1/recruitment",
  };
  globalThis.window = {
    location,
    history: {
      state: null,
      replaceState(_state, _title, url) {
        const parsed = new URL(url, "http://127.0.0.1");
        location.pathname = parsed.pathname;
        location.search = parsed.search;
        location.hash = parsed.hash;
        location.href = parsed.href;
      },
    },
    addEventListener(type, fn) {
      const set = listeners.get(type) ?? new Set();
      listeners.set(type, set);
      set.add(fn);
    },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    setTimeout() { return 1; },
    clearTimeout() {},
    setInterval() { return 1; },
    clearInterval() {},
  };
  globalThis.document = {
    visibilityState: "visible",
    addEventListener() {},
    removeEventListener() {},
    getElementById: () => null,
  };
  t.after(() => {
    globalThis.window = originalWindow;
    globalThis.document = originalDocument;
  });
}

test("HR 约面默认带入有效建议时间，可用原生控件修改且不会自动发送", async t => {
  browserEnvironment(t);
  const localTime = "2099-01-02T03:04";
  const queue = [{
    id: "req-1", applicationId: "app-1", jobId: "job-1", jobTitle: "研发工程师",
    version: 1, roundNumber: 1, status: "claimed", format: "video", durationMin: 45,
    startsAt: null, location: null, createdAt: "2026-12-19T01:00:00.000Z",
    candidateName: "王五", internalNote: "内部备注",
    preferredSlots: ["1999-01-02T12:30:00Z", "2099-02-30T10:30", localTime],
    focusLabels: [], urgent: false, overdue: false, assigneeHrId: "hr-1", assigneeName: "王HR",
  }];
  const calls = [];
  const vm = makeVm();
  const Queue = compileTsx("components/HrInterviewQueue.tsx", {
    "react": vm.hooks,
    "react/jsx-runtime": runtime,
    "@/lib/scheduling": {
      listRequests: async () => queue,
      requestStats: async () => null,
      staff: async () => [{ userId: "hr-1", displayName: "王HR", role: "hr" }],
      actRequest: async (...args) => { calls.push(args); return null; },
    },
    "@/lib/interview-rounds": interviewRounds,
    "./InterviewRatings": { __esModule: true, useStarted: () => true },
    "./HrInterviewQueue.module.css": cssDep,
  }).default;
  const h = vm.mount(Queue, {
    userId: "hr-1",
    workspace: { id: "ent-1", role: "hr", name: "星河", code: "C" },
  });
  t.after(() => h.unmount());
  let tree = await h.settle();
  assert.equal(calls.length, 0);
  assert.match(text(tree), /王五/);
  assert.doesNotMatch(text(tree), /打开第一条请求|选择一条约面/);
  const form = flat(tree).find(node => node.type === "form" && node.props?.["aria-label"] === "发送面试邀请");
  assert.ok(form);
  const input = flat(form).find(node => node.type === "input" && node.props.name === "startsAt");
  assert.equal(input.props.type, "datetime-local");
  assert.equal(input.props.value, localTime);
  const hint = flat(tree).find(node => node.props?.id === "hr-interview-time-hint");
  assert.ok(hint);
  assert.match(text(hint), /时间可改，确认发送后才会通知求职者/);
  assert.equal(calls.length, 0, "选择请求和预填建议时间不会发送邀请");

  input.props.onChange({ target: { value: "2099-02-03T04:05" } });
  tree = await h.settle();
  const edited = flat(tree).find(node => node.type === "input" && node.props.name === "startsAt");
  assert.equal(edited.props.value, "2099-02-03T04:05");
  assert.equal(calls.length, 0, "修改时间不会自动发送邀请");
  assert.equal(buttonByText(tree, "发送邀请").props.type, "submit");
});
