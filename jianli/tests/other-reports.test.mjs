// 「其他报告」折叠专项：示例页与真实企业端共用同一套原生 details/summary 结构。
// 企业端沿用 application-board-visibility 的做法——用确定性 hooks 与 API 替身执行真实
// Workspace 的真实事件处理函数；这是组件行为测试，不是真实浏览器可见性。
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as evidenceCounts from "../src/lib/application-evidence-counts.ts";
import * as demoIdentity from "../src/lib/demo-display-identity.js";
import { comparableApplicationGroup, comparableRadarAxes } from "../src/lib/application-comparison.ts";
import { createApplicationBoardSession, initialApplicationBoardState } from "../src/lib/application-board-session.ts";
import { createApplicationAnchorRevealer } from "../src/lib/application-anchor.ts";
import * as boardHistory from "../src/lib/application-board-history.ts";
import { createRefreshGate } from "../src/lib/refresh-gate.ts";
import { trackReadRetryFocus } from "../src/lib/read-retry-focus.ts";
import * as radar from "../src/lib/skill-radar.ts";
import * as verificationDraft from "../src/lib/verification-reply-draft.ts";
import { APPLICATION_STATUS_LABELS, EVIDENCE_FILTERS } from "../src/lib/verdict-display.js";

const require = createRequire(import.meta.url), React = require("react"), { transform } = require("sucrase");
const { renderToStaticMarkup } = require("react-dom/server");
const compile = source => transform(source, {
  transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
}).code;
const evaluate = (code, modules) => {
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, id);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
};
const stripTags = html => html.replace(/<[^>]+>/g, "");
const occurrences = (value, part) => value.split(part).length - 1;

// ---------- 示例页 ----------
const scenario = compile(readFileSync(new URL("../src/app/demo/enterprise-scenario/page.tsx", import.meta.url), "utf8"));
function sample(reshape = value => value) {
  let pair, grouping;
  const mod = evaluate(scenario, {
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: props => React.createElement("a", props) },
    "@/components/ApplicationBoard.module.css": { __esModule: true, default: { board: "board" } },
    "@/components/CandidatePairComparison": { __esModule: true, default: ({ candidates, workbench }) => {
      assert.equal(workbench, true);
      pair = candidates;
      return null;
    } },
    "@/lib/application-comparison": { comparableApplicationGroup: items => {
      grouping = reshape(comparableApplicationGroup(items), items);
      return grouping;
    } },
  });
  const html = renderToStaticMarkup(React.createElement(mod.default));
  const section = /<section[^>]*class="enterprise-uncomparable-list panel"[^>]*>([\s\S]*?)<\/section>/.exec(html);
  return { html, pair, grouping, section };
}
const summaryOf = body => /<summary([^>]*)>([^<]*)<\/summary>/.exec(body);
const sampleClasses = ["enterprise-uncomparable-list", "panel", "disclosure", "space-y-3", "text-sm", "text-slate-600",
  "divide-y", "divide-brand-line", "border-y", "border-brand-line", "py-3", "font-semibold"];

test("sample keeps the HR pair and folds the other reports into one native row", () => {
  const { html, pair, grouping, section } = sample();
  assert.deepEqual(pair.map(({ id, candidateName }) => [id, candidateName]), [["a", "林晓"], ["b", "周宁"]]);
  assert.equal(grouping.excluded.length, 3);
  assert.match(html, /<h1[^>]*>企业审阅示例<\/h1>/);
  assert.ok(section, "the other reports stay on the page");
  const [, attributes, label] = summaryOf(section[1]);
  assert.equal(label, "另有 3 份报告需单独核对");
  assert.match(attributes, /class="disclosure"/);
  assert.match(attributes, /id="scenario-other-reports"/);
  assert.match(section[0], /aria-labelledby="scenario-other-reports"/);
  assert.doesNotMatch(section[1], /<details open/, "collapsed while the pair is shown");
  assert.doesNotMatch(section[1], /<button|role=|tabindex|aria-expanded|onclick/, "no custom toggle: native summary only");
  for (const [, names] of section[1].matchAll(/class="([^"]+)"/g)) for (const name of names.split(/\s+/)) assert.ok(sampleClasses.includes(name), name);
  assert.equal(occurrences(section[1], "<li"), 3);
  for (const line of ["陈舟 · 比较依据不同", "许言 · 投递时的要求不完整", "沈禾 · 岗位要求或权重不同"]) {
    assert.equal(occurrences(stripTags(html), line), 1, line);
  }
  assert.doesNotMatch(html, /岗位要求：|检查输入数据格式（权重2）/, "the full requirement text is not repeated");
  assert.doesNotMatch(html, /其他报告 · 逐份核对/);
  assert.equal(occurrences(html, "固定材料：清洗脚本 · 第 1 版"), 1);
  assert.ok(html.indexOf("固定材料：清洗脚本 · 第 1 版") > html.indexOf(label), "the material line sits inside the row");
});

test("sample hides the row when no other report is left", () => {
  const { html, pair, section } = sample(grouping => ({ ...grouping, excluded: [] }));
  assert.equal(pair.length, 2);
  assert.equal(section, null);
  assert.doesNotMatch(html, /enterprise-uncomparable-list|另有 \d+ 份报告|需单独核对/);
});

test("sample leaves the only entrance open without a pair or with a single person", () => {
  const lone = { id: "only", candidateName: "独审", fixedRequirementBasisComplete: true, comparisonBasis: "other-basis", dimensions: [] };
  const extra = { ...lone, id: "second", candidateName: "二审", fixedRequirementBasisComplete: false };
  for (const [excluded, names] of [[[lone], ["独审"]], [[lone, extra], ["独审", "二审"]]]) {
    const { html, pair, section } = sample(() => ({ comparable: [], excluded }));
    assert.equal(pair, undefined);
    assert.match(html, /暂无可对照的候选人/);
    const [, , label] = summaryOf(section[1]);
    assert.equal(label, `另有 ${excluded.length} 份报告需单独核对`);
    assert.match(section[1], /^<details open=""><summary/);
    const shown = stripTags(html);
    for (const name of names) assert.ok(shown.includes(name), name);
  }
});

// ---------- 真实企业端 ----------
const boardCode = compile(readFileSync(new URL("../src/components/ApplicationBoard.tsx", import.meta.url), "utf8"));
class ApiError extends Error {
  constructor(status) { super(`HTTP ${status}`); this.status = status; }
}
const originals = new Map(["window", "document", "location", "requestAnimationFrame", "cancelAnimationFrame"]
  .map(key => [key, globalThis[key]]));
const cleanups = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
  for (const [key, value] of originals) {
    if (value === undefined) delete globalThis[key];
    else globalThis[key] = value;
  }
});
const walk = node => !node || typeof node !== "object" ? []
  : [node, ...React.Children.toArray(node.props?.children).flatMap(walk)];
const text = node => typeof node === "string" || typeof node === "number" ? String(node)
  : node?.type?.testName === "identity" ? demoIdentity.identityLabel(node.props.name, node.props.identityId)
  : React.Children.toArray(node?.props?.children).map(text).join("");

function enterprise({ count = 3, editRow = value => value, openedReport, workspaceQueryAll = () => [] } = {}) {
  const cells = [], effects = [], frames = new Map(), opened = [];
  let cursor = 0, frame = 0;
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const memo = (factory, deps) => {
    const index = cursor++;
    if (!cells[index] || !same(cells[index].deps, deps)) cells[index] = { deps, value: factory() };
    return cells[index].value;
  };
  const hooks = {
    useState(initial) {
      const index = cursor++;
      if (!(index in cells)) cells[index] = initial;
      return [cells[index], value => { cells[index] = typeof value === "function" ? value(cells[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; cells[index] ??= { current: initial }; return cells[index]; },
    useMemo: memo,
    useCallback: (fn, deps) => memo(() => fn, deps),
    useEffect(effect, deps) {
      const index = cursor++;
      if (!cells[index] || !same(cells[index].deps, deps)) {
        const old = cells[index]?.cleanup;
        cells[index] = { deps };
        effects.push(() => { old?.(); cells[index].cleanup = effect(); });
      }
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const jobId = "job-a", ownerId = "enterprise-a";
  const win = new EventTarget(), doc = Object.assign(new EventTarget(), { visibilityState: "visible", getElementById: () => null });
  win.location = { pathname: `/jobs/${jobId}/applications`, hash: "", href: `http://localhost/jobs/${jobId}/applications` };
  win.scrollY = 0; win.scrollTo = (_x, y) => { win.scrollY = y; }; win.print = () => {};
  win.history = { state: null, replaceState(state) { this.state = state; } };
  globalThis.window = win; globalThis.document = doc; globalThis.location = win.location;
  globalThis.requestAnimationFrame = fn => { frames.set(++frame, fn); return frame; };
  globalThis.cancelAnimationFrame = id => frames.delete(id);
  const row = id => editRow({
    id, jobId, candidateId: `user-${id}`, reportId: `report-${id}`, candidateName: `候选人${id}`, status: "viewed",
    createdAt: "2026-10-27T00:00:00Z", replyKind: null, replyText: null, replyReferences: [], overallScore: 10, events: [],
    fixedRequirementBasisComplete: true, comparisonBasis: "same",
    dimensions: [{ requirementId: "r1", title: "Python要求", skill: "Python", score: 10, verdict: "claimed_only", weight: 1 }],
  });
  const rows = Array.from({ length: count }, (_, index) => row(String.fromCharCode(97 + index)));
  const frozen = { id: "report-a", summary: "合成固定报告", createdAt: "2026-10-27T00:00:00Z", items: [], materials: [], aiFallbackUsed: false };
  const buckets = () => Object.fromEntries([...evidenceCounts.primaryEvidenceBuckets, ...evidenceCounts.otherEvidenceBuckets]
    .map(bucket => [bucket, []]));
  const api = {
    getJob: async () => ({ id: jobId, title: "测试岗位" }),
    jobApplications: async () => ({ items: rows.map(value => ({ ...value })), total: rows.length, page: 1, pageSize: 20 }),
    jobApplicationEvidenceCounts: async () => {
      const requirements = new Map();
      for (const app of rows) for (const dimension of app.dimensions) {
        const key = app.fixedRequirementBasisComplete === false ? `${app.id}:${dimension.requirementId}` : `${dimension.requirementId}:${dimension.title}`;
        if (!requirements.has(key)) requirements.set(key, {
          key, requirementId: dimension.requirementId, title: dimension.title,
          basis: app.fixedRequirementBasisComplete === false ? "unconfirmed" : "current", buckets: buckets(),
        });
        requirements.get(key).buckets.claimed.push(app.id);
      }
      return { people: rows, requirements: [...requirements.values()], unplaced: [] };
    },
    applicationDetail: async id => rows.find(value => value.id === id),
    openApplication: async id => {
      opened.push(id);
      const saved = rows.find(value => value.id === id);
      return openedReport ? openedReport(saved) : { ...saved, report: { ...frozen, id: saved.reportId, jobId, items: [] } };
    },
    replyApplication: async () => { throw new Error("test must not send"); },
    downloadApplicationResume: async () => { throw new Error("test must not download"); },
  };
  const stub = name => Object.assign(() => null, { testName: name });
  // 总览替身只暴露「加入对照」复选框，走真实的 onToggleCandidate 契约。
  const overview = Object.assign(({ evidence, onToggleCandidate }) => (evidence?.people ?? []).map(person =>
    React.createElement("input", { key: person.id, type: "checkbox", "aria-label": `加入对照：${person.candidateName}`, onChange: () => onToggleCandidate(person.id) })), { testName: "overview" });
  const board = evaluate(boardCode, {
    "@/lib/demo-display-identity.js": demoIdentity,
    "./IdentityName": { __esModule: true, default: Object.assign(({ name }) => name, { testName: "identity" }) },
    "./ApplicationReply": { __esModule: true, default: stub("reply") },
    "./ApplicationFixedReport": { __esModule: true, default: stub("fixed-report"), CompleteFixedRequirements: stub("complete"),
      SelectedRequirementEvidence: stub("selected-evidence"), frozenReport: () => undefined },
    react: hooks, "react/jsx-runtime": require("react/jsx-runtime"),
    "react-dom": { createPortal: element => element, flushSync: fn => fn() },
    "next/dynamic": { default: () => stub("radar"), __esModule: true },
    "next/link": { default: stub("link"), __esModule: true },
    "./ListPagination": { __esModule: true, default: stub("pagination") },
    "./CandidatePairComparison": { __esModule: true, default: stub("pair") },
    "./CandidateOverview": { __esModule: true, default: overview, SingleReadingSwitch: stub("single-reading-switch") },
    "@/lib/application-evidence-counts": evidenceCounts,
    "@/lib/api/client": { api, ApiError, errorMessage: error => error.message },
    "@/lib/notification-session": { applicationAnchorId: () => null, clearApplicationAnchor: () => {}, includeApplicationTarget: async items => items },
    "@/lib/application-anchor": { createApplicationAnchorRevealer },
    "./AccessGate": { __esModule: true, default: stub("gate") },
    "./AuthProvider": { useAuth: () => ({ user: { id: ownerId } }) },
    "@/lib/application-comparison": { comparableApplicationGroup, comparableRadarAxes },
    "@/lib/application-board-session": { createApplicationBoardSession, initialApplicationBoardState },
    "@/lib/refresh-gate": { createRefreshGate },
    "@/lib/read-retry-focus": { trackReadRetryFocus },
    "@/lib/application-board-history": boardHistory,
    "./ApplicationVerification": { __esModule: true, default: stub("verification") },
    "./VerificationPrintPreview": { __esModule: true, default: stub("print-preview") },
    "./VerificationPrintSheet": { __esModule: true, default: stub("print-sheet") },
    "@/lib/verification-reply-draft": verificationDraft,
    "@/lib/skill-radar": radar,
    "@/lib/verdict-display.js": { APPLICATION_STATUS_LABELS, EVIDENCE_FILTERS },
  });
  let latest;
  const render = () => {
    cursor = 0;
    const outer = board.default({ jobId });
    const tree = outer.props.children.type(outer.props.children.props);
    latest = tree;
    tree.props.ref.current = { getBoundingClientRect: () => ({ height: 2400 }), querySelector: () => null, querySelectorAll: selector => workspaceQueryAll(selector, latest) };
    return tree;
  };
  const settle = async () => {
    for (let round = 0; round < 25; round++) {
      render();
      while (effects.length) effects.shift()();
      await Promise.resolve();
    }
    for (const [id, fn] of frames) { frames.delete(id); fn(); }
    return render();
  };
  cleanups.push(() => cells.forEach(cell => cell?.cleanup?.()));
  const sectionOf = tree => walk(tree).find(node => node.props?.className === "enterprise-uncomparable-list");
  return {
    render, settle, opened, nodes: walk, section: sectionOf,
    disclosure(tree) {
      const section = sectionOf(tree);
      const details = section && walk(section).find(node => node.type === "details");
      return { section, details, summary: details && walk(details).find(node => node.type === "summary") };
    },
    button(root, label) {
      const found = walk(root).find(node => node.type === "button" && text(node) === label);
      assert.ok(found, label);
      return found;
    },
    choose(tree, id) {
      const roster = walk(tree).find(node => node.type?.testName === "overview");
      const check = React.Children.toArray(roster.type(roster.props)).find(node => node.type === "input" && node.props["aria-label"] === `加入对照：候选人${id}`);
      assert.ok(check, id);
      check.props.onChange();
    },
  };
}

const other = value => ({ ...value, comparisonBasis: "other" });
const unconfirmed = value => ({ ...value, fixedRequirementBasisComplete: false });
async function enterPair(h, ids = ["a", "b"]) {
  let tree = await h.settle();
  for (const id of ids) { h.choose(tree, id); tree = await h.settle(); }
  h.button(tree, "双人对照").props.onClick();
  return h.settle();
}
const boardClasses = ["enterprise-uncomparable-list", "disclosure", "divide-y", "divide-brand-line", "border-y", "border-brand-line",
  "space-y-2", "py-4", "flex", "flex-wrap", "items-baseline", "justify-between", "gap-2", "font-semibold", "enterprise-basis-status",
  "text-sm", "text-slate-600", "text-slate-700", "leading-6", "break-words", "btn-secondary"];

test("enterprise board folds the other reports under the HR pair and keeps each report reachable", async () => {
  const h = enterprise({ editRow: value => value.id === "c" ? { ...other(value), report: { materials: [{ id: "project-c", title: "清洗脚本", versionNumber: 2 }] } } : value });
  let tree = await h.settle();
  assert.equal(h.section(tree), undefined, "the overview view is unchanged");
  tree = await enterPair(h);
  const { section, details, summary } = h.disclosure(tree);
  assert.ok(section && details && summary);
  assert.equal(section.props["aria-labelledby"], "enterprise-other-reports");
  assert.equal(details.props.open, false, "collapsed while the pair is shown");
  assert.equal(summary.props.id, "enterprise-other-reports");
  assert.equal(text(summary), "另有 1 份报告需单独核对");
  // 原生展开：summary 自带键盘行为，不再叠加自定义开关属性或点击处理。
  assert.deepEqual([summary.props.className, summary.props.role, summary.props.tabIndex, summary.props["aria-expanded"], summary.props.onClick],
    ["disclosure", undefined, undefined, undefined, undefined]);
  for (const node of h.nodes(section)) for (const name of String(node.props.className ?? "").split(/\s+/).filter(Boolean)) {
    assert.ok(boardClasses.includes(name), name);
  }
  const shown = text(section);
  assert.match(shown, /候选人c · 不同依据/);
  assert.match(shown, /企业已查看/);
  assert.match(shown, /固定材料：清洗脚本 v2/);
  assert.doesNotMatch(shown, /Python要求|其他报告 · 逐份核对/, "no requirement text and no old heading");
  const open = h.button(section, "打开这份固定报告");
  assert.equal(open.props["data-other-report"], "c");
  assert.equal(open.props.disabled, false);
  assert.ok(h.nodes(tree).some(node => node.type?.testName === "pair"), "the HR pair stays");
});

test("each folded report shows its own real reason, and the count follows the reports", async () => {
  // 依据相同但权重不同时不能笼统说成「不同依据」；原因顺序与 comparableRadarAxes 的判断一致。
  const reweighted = value => ({ ...value, dimensions: value.dimensions.map(dimension => ({ ...dimension, weight: 2 })) });
  const basisless = value => ({ ...value, comparisonBasis: "" });
  const h = enterprise({ count: 6, editRow: value => value.id === "c" ? other(value) : value.id === "d" ? unconfirmed(value)
    : value.id === "e" ? basisless(value) : value.id === "f" ? reweighted(value) : value });
  const tree = await enterPair(h);
  const { section, summary } = h.disclosure(tree);
  assert.equal(text(summary), "另有 4 份报告需单独核对");
  const shown = text(section);
  for (const line of ["候选人c · 不同依据", "候选人d · 投递时的要求不完整，依据未确认", "候选人e · 依据未确认", "候选人f · 岗位要求或权重不同"]) {
    assert.equal(occurrences(shown, line), 1, line);
  }
  assert.doesNotMatch(shown, /候选人[ab] ·/);
  assert.match(shown, /固定材料：未记录材料版本/);
  assert.equal(h.nodes(section).filter(node => node.type === "button" && text(node) === "打开这份固定报告").length, 4);
});

test("the row is hidden at zero other reports and stays open in single-person reading", async () => {
  const pair = enterprise({ count: 2 });
  const paired = await enterPair(pair);
  assert.equal(pair.section(paired), undefined);

  const h = enterprise({ editRow: value => value.id === "c" ? other(value) : value });
  let tree = await enterPair(h);
  let { details } = h.disclosure(tree);
  details.props.onToggle({ currentTarget: { open: true } });
  tree = h.render();
  assert.equal(h.disclosure(tree).details.props.open, true, "the reader's expansion is remembered");
  h.button(tree, "单人核对").props.onClick();
  tree = await h.settle();
  ({ details } = h.disclosure(tree));
  assert.equal(details.props.open, true, "without the pair the entrance is not hidden");
  assert.ok(h.nodes(tree).some(node => node.props?.className === "is-isolated"), "the roster entrance stays");
});

test("single-person reading opens the row by default and remembers a later collapse", async () => {
  const h = enterprise({ editRow: value => value.id === "c" ? other(value) : value });
  let tree = await h.settle();
  h.button(tree, "单人核对").props.onClick();
  tree = await h.settle();
  let { details, summary } = h.disclosure(tree);
  assert.equal(details.props.open, true, "the only list entrance starts visible");
  assert.equal(text(summary), "另有 1 份报告需单独核对");
  details.props.onToggle({ currentTarget: { open: false } });
  tree = h.render();
  assert.equal(h.disclosure(tree).details.props.open, false);
  h.button(tree, "候选人总览").props.onClick();
  tree = await h.settle();
  assert.equal(h.section(tree), undefined, "the overview view is unchanged");
  h.choose(tree, "a"); tree = await h.settle();
  h.choose(tree, "b"); tree = await h.settle();
  h.button(tree, "双人对照").props.onClick();
  tree = await h.settle();
  assert.equal(h.disclosure(tree).details.props.open, false, "the reader's collapse is remembered");
});

test("opening from the row and returning keeps the row expanded and focus on that report", async () => {
  const focused = [];
  const h = enterprise({ editRow: value => value.id === "c" ? other(value) : value, workspaceQueryAll: (selector, tree) => {
    if (selector !== "[data-other-report]") return [];
    // 只有真实按钮渲染出来时才有焦点目标，返回链路与界面一致。
    const real = walk(tree).find(node => node.type === "button" && node.props["data-other-report"] === "c");
    return real ? [{ dataset: { otherReport: "c" }, disabled: real.props.disabled,
      focus: value => focused.push(["focus", value]), scrollIntoView: value => focused.push(["scroll", value]) }] : [];
  } });
  let tree = await enterPair(h);
  let { details } = h.disclosure(tree);
  details.props.onToggle({ currentTarget: { open: true } });
  tree = h.render();
  h.button(h.section(tree), "打开这份固定报告").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.opened, ["c"], "only that report is opened, on its own");
  assert.equal(h.section(tree), undefined, "the list yields to the report");
  h.button(tree, "返回核对视图").props.onClick();
  tree = await h.settle();
  ({ details } = h.disclosure(tree));
  assert.ok(details, "the row is back under the pair");
  assert.equal(details.props.open, true, "returning does not fold it again");
  assert.deepEqual(focused, [["focus", { preventScroll: true }], ["scroll", { block: "nearest" }]]);
});

test("opening from the row still verifies the fixed report identity", async () => {
  const h = enterprise({
    editRow: value => value.id === "c" ? other(value) : value,
    openedReport: saved => ({ ...saved, reportId: "report-replaced", report: { id: "report-replaced", jobId: "job-a", items: [], materials: [] } }),
  });
  let tree = await enterPair(h);
  h.disclosure(tree).details.props.onToggle({ currentTarget: { open: true } });
  tree = h.render();
  h.button(h.section(tree), "打开这份固定报告").props.onClick();
  tree = await h.settle();
  assert.deepEqual(h.opened, ["c"]);
  const feedback = h.nodes(tree).find(node => node.type?.name === "ApplicationReadFeedback");
  assert.ok(h.nodes(feedback.type(feedback.props))
    .some(node => node.props?.role === "alert" && text(node) === "投递与固定报告不一致，请重新核对。"));
});
