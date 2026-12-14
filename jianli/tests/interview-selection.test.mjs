import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import * as display from "../src/lib/demo-display-identity.js";
import * as labels from "../src/lib/source-label.ts";
import * as evidence from "../src/lib/evidence-workspace.ts";
import * as navigation from "../src/lib/report-navigation.ts";
import * as pagination from "../src/lib/list-pagination.js";
import { practiceBridge } from "./practice-bridge-modules.mjs";

const resolver = registerHooks({ resolve(id, context, next) {
  return next(/^\.\/[\w-]+$/.test(id) ? id + ".ts" : id, context);
} });
const reportWorkspace = await import("../src/lib/report-workspace.ts");
const { reportAnchorId, reportMaterialExcerpt, reportMaterialTarget } = await import("../src/lib/report-reader.ts");
const skillEvidence = await import("../src/lib/skill-evidence.ts");
resolver.deregister();
const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const defaults = value => ({ __esModule: true, default: value });
const modules = {
  react: React, "react/jsx-runtime": require("react/jsx-runtime"),
  "next/link": defaults("a"), "@/lib/demo-display-identity.js": display,
  "@/lib/report-workspace": reportWorkspace, "@/lib/evidence-workspace": evidence,
  "@/lib/report-navigation": navigation,
  "@/lib/source-label": labels, "@/lib/skill-evidence": skillEvidence, "@/lib/list-pagination.js": pagination,
  "@/lib/practice-bridge": practiceBridge, "./InterviewHub.module.css": defaults({}),
  "./PracticeEntry": defaults(({ reportId, requirementId, skillOrigin }) =>
    React.createElement("button", { disabled: !requirementId, "data-report": reportId, "data-requirement": requirementId, "data-origin": skillOrigin }, "开始练习")),
};

function load(name, imports, expose = "") {
  const src = readFileSync(new URL("../src/components/" + name + ".tsx", import.meta.url), "utf8");
  const { code } = transform(src + expose, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => imports[id], mod, mod.exports);
  return mod.exports;
}

const setup = load("InterviewSetup", modules);
const material = { id: "source", kind: "project", versionNumber: 2, title: "任务材料" };
const snippet = "sensitive:should-not-render";
const requirements = ["gap", "supported", "not_evaluated", "unsupported", "claimed_only", "partial", "verified"].map((verdict, index) => ({
  verdict, requirementId: "r" + index, requirementTitle: "要求" + index, skill: "技能" + index,
  evidenceList: [{ projectVersionId: material.id, filePath: "source/check.py", lineStart: 4, lineEnd: 6,
    citationId: "R2-E1", snippet }], aiExplanation: snippet, explanation: snippet,
}));
const report = { id: "old", jobId: "job", jobTitle: "软件测试工程师", candidateId: "owner", createdAt: "2026-10-19T00:25:43+08:00",
  items: requirements, materials: [material], evidenceContextVersion: "source-context-v2" };
const from = "/skills?report=old&requirement=r1&skill=pytest&source=2";
const entry = practiceBridge.readPracticeEntry(new URLSearchParams({ job: report.jobId, from }));
function render(props) {
  return renderToStaticMarkup(React.createElement(setup.default, { report, onPick() {}, ...props }));
}

test("the hub counts effective report states, and keeps code out of the picker and the source dialog", () => {
  const html = render({ selected: requirements[1], skillOrigin: from });
  assert.equal((html.match(/<g role="button"/g) || []).length, requirements.length);
  assert.equal((html.match(/aria-pressed="true"/g) || []).length, 2);
  assert.match(html, /<strong>2 <small>\/ 7<\/small>/);
  assert.match(html, /材料待补充/);
  assert.doesNotMatch(html, /岗位要求分布|材料待补充<b>2 项/);
  assert.match(html, /尚未评估/);
  assert.match(html, /规则暂未支持/);
  assert.match(html, /任务材料 · 第 2 版/);
  assert.match(html, /check.py · 第 4–6 行 · R2-E1/);
  assert.match(html, /href="\/reports\/old#requirement-r1"/);
  assert.doesNotMatch(html, /sensitive:should-not-render|<code|<pre/);
  assert.equal(html.includes("data-origin="), true);
  const corrected = { ...requirements[1], confirmationStatus: "rejected" };
  const amended = render({ report: { ...report, items: [corrected] }, selected: corrected });
  assert.match(amended, /<strong>0 <small>\/ 1<\/small>/);
  assert.match(amended, /本人已驳回/);
  assert.doesNotMatch(amended, /NaN|Infinity/);
  const same = {...requirements[1].evidenceList[0], projectFileId: "file", contentHash: "hash"};
  const duplicated = {...requirements[1], evidenceList:[same,same]};
  const condensed = render({selected:duplicated,skillOrigin:from});
  assert.match(condensed, /2 条引用 · 1 段可读材料/);
  assert.match(condensed, /技能页选中/);
  assert.match(condensed, /2 次引用/);
  const outside = render({ report: { ...report, materials: [] }, selected: requirements[1] });
  assert.match(outside, /不在本报告材料范围/);
  assert.doesNotMatch(outside, /check.py|sensitive|#report-materials/);
  assert.match(outside, /href="\/reports\/old#requirement-r1"/);
});

test("interview material links keep the fixed report and original source indices, including merged citations", () => {
  const saved = { ...requirements[1].evidenceList[0], projectFileId: "file", contentHash: "hash" };
  const selected = { ...requirements[1], evidenceList: [
    { ...saved, projectVersionId: "forbidden", sourceId: "hidden" },
    { ...saved, sourceId: "a" }, { ...saved, sourceId: "b" },
    { ...saved, citationId: null, lineStart: 5, sourceId: "c", projectFileId: "other-file" },
    { ...saved, projectFileId: null }, { ...saved, projectVersionId: null },
  ] };
  const props = { report: { ...report, items: [selected] }, selected };
  const html = render({ ...props, skillOrigin: from });
  assert.match(html, /6 条引用 · 4 段可读材料/);
  assert.doesNotMatch(html, /#citation-|#rule-source-|\/portfolio|data-source-id="hidden"|sensitive:|<code|<pre/);
  const links = [...html.matchAll(/data-practice-source="(\d+)"[^>]* href="([^"]+)"/g)];
  assert.deepEqual(links.map(match => match[1]), ["2", "3", "4", "5", "6"]);
  for (const [, position, href] of links) {
    const url = new URL(href, "https://test.invalid");
    assert.equal(url.pathname, "/reports/old");
    assert.equal(url.searchParams.get("from"), from);
    assert.equal(url.hash, "#report-materials/r1/" + position);
    const target = reportMaterialTarget(props.report, reportAnchorId(url.hash));
    const source = selected.evidenceList[Number(position) - 1];
    if (source.projectFileId && source.projectVersionId) {
      assert.equal(target.material.id, source.projectVersionId);
      assert.equal(target.fileId, source.projectFileId);
      assert.deepEqual([target.lineStart, target.lineEnd], [source.lineStart, source.lineEnd]);
    } else {
      assert.equal(target, null);
      assert.equal(reportMaterialExcerpt(props.report, reportAnchorId(url.hash)).source, source);
    }
  }
  assert.match(html, /href="\/reports\/old#requirement-r1"[^>]*>前往原报告核对要求/);
  const standalone = render(props);
  assert.match(standalone, /href="\/reports\/old#report-materials\/r1\/3"/);
  assert.doesNotMatch(standalone, /\?from=/);
  const legacy = render({ ...props, report: { ...props.report, evidenceContextVersion: null } });
  assert.match(legacy, /#report-materials\/r1\/5">查看摘录/);
  assert.match(legacy, /#report-materials\/r1\/6">查看摘录/);
  assert.doesNotMatch(legacy, /\/portfolio|#citation-|sensitive:/);
});

test("browser Back restores the old interview pick and the exact merged source only for the original owner and version", async t => {
  const before = globalThis.window;
  t.after(() => { if (before === undefined) delete globalThis.window; else globalThis.window = before; });
  const history = { state: { router: "preserved" }, replaceState(value) { this.state = value; } };
  globalThis.window = { history };
  const calls = [];
  let restore;
  const panel = {
    showModal() { calls.push("open"); },
    querySelector(selector) {
      assert.equal(selector, '[data-practice-source="2"]');
      return { focus() { calls.push("focus"); }, scrollIntoView() { calls.push("reveal"); } };
    },
  };
  const hooks = { useRef: () => ({ current: panel }), useEffect(fn) { restore = fn; } };
  const { SourceSummary } = load("InterviewSetup", { ...modules, react: hooks }, "\nexport { SourceSummary };");
  const source = { ...requirements[1].evidenceList[0], projectFileId: "file", contentHash: "hash" };
  const item = { ...requirements[1], evidenceList: [source, source] };
  const old = { ...report, items: [item] };
  const initial = staged(() => old);
  const pick = await initial.renderHub(initial.hub.ReportVersionChoice, { ownerId: "owner", page: 3, entry: null,
    jobs: [], job: { id: old.id, jobId: old.jobId } });
  pick.props.onPick(item.requirementId);
  const originalState = history.state;
  const tree = SourceSummary({ report: old, item, page: pick.props.page });
  const nodes = node => [node, ...React.Children.toArray(node?.props?.children).flatMap(nodes)];
  const link = nodes(tree).find(node => node?.props?.["data-practice-source"] === 2);
  assert.equal(link.props.href, "/reports/old#report-materials/r1/2");
  link.props.onNavigate();
  const saved = history.state.practiceSourceReturn;
  assert.equal(saved.ordinal, 2);
  for (const change of [{ ownerId: "other" }, { jobId: "other" }, { reportId: "new" }, { requirementId: "other" }]) {
    history.state.practiceSourceReturn = { ...saved, ...change };
    restore();
    assert.deepEqual(calls, []);
  }
  history.state.practiceSourceReturn = saved;
  const hub = staged();
  const chooser = await hub.renderHub(hub.hub.StartPractice, { ownerId: "owner", entry: null });
  const back = staged(() => old);
  const restored = await back.renderHub(back.hub.ReportVersionChoice, chooser.props);
  assert.deepEqual(back.reads, [old.id]);
  assert.equal(restored.props.selected, item);
  assert.equal(restored.props.page, 3);
  SourceSummary({ report: restored.props.report, item: restored.props.selected, page: restored.props.page });
  restore();
  restore();
  assert.deepEqual(calls, ["open", "focus", "reveal"]);
  assert.deepEqual(history.state, originalState);
});

test("a skill entry keeps its original return URL while material Back follows a changed requirement or report", async t => {
  const before = globalThis.window;
  t.after(() => { if (before === undefined) delete globalThis.window; else globalThis.window = before; });
  const history = { state: {}, replaceState(value) { this.state = value; } };
  globalThis.window = { history };
  const modulesWithHooks = { ...modules, react: { useRef: () => ({ current: null }), useEffect() {} } };
  const { SourceSummary } = load("InterviewSetup", modulesWithHooks, "\nexport { SourceSummary };");
  const nodes = node => [node, ...React.Children.toArray(node?.props?.children).flatMap(nodes)];
  const view = id => ({ ...report, id });
  for (const [reportId, requirementId] of [["old", "r1"], ["old", "r3"], ["new", "r3"]]) {
    history.state = { router: "preserved" };
    const initial = staged(view);
    const run = () => initial.renderHub(initial.hub.ReportVersionChoice, { ownerId: "owner", page: 1, entry,
      jobs: [], job: { id: report.id, jobId: report.jobId } });
    let pick = await run();
    if (reportId !== report.id) {
      React.Children.toArray(pick.props.children).find(node => node.type?.name === "ReportHistory").props.onSelect(reportId);
      pick = await run();
      assert.equal(pick.props.selected, undefined);
    }
    pick.props.onPick(requirementId);
    const chosen = (await run()).props;
    const dialog = SourceSummary({ report: chosen.report, item: chosen.selected, origin: chosen.skillOrigin, page: chosen.page });
    const link = nodes(dialog).find(node => node?.props?.["data-practice-source"] === 1);
    assert.ok(link.props.href.endsWith("#report-materials/" + requirementId + "/1"));
    link.props.onNavigate();
    const start = staged();
    const chooser = await start.renderHub(start.hub.StartPractice, { ownerId: "owner", entry });
    assert.equal(chooser.props.entry.from, from);
    const back = staged(view);
    const restored = await back.renderHub(back.hub.ReportVersionChoice, chooser.props);
    assert.deepEqual(back.reads, [reportId]);
    assert.equal(restored.props.selected.requirementId, requirementId);
    assert.equal(restored.props.skillOrigin, chosen.skillOrigin);
    assert.equal(history.state.router, "preserved");
  }
});

test("no implicit first pick, including an empty or long report", () => {
  assert.match(render({}), /<button disabled="" data-report="old" data-requirement=""/);
  const items = Array.from({length: 50}, (_, n) => ({ ...requirements[0], requirementId: String(n) }));
  const long = render({ report: { ...report, items } });
  assert.equal((long.match(/<g role="button"/g) || []).length, items.length);
  assert.match(long, /第 50 项/);
  assert.doesNotMatch(long, /NaN|Infinity/);
  assert.doesNotMatch(render({report: { ...report, items: [] }}), /<svg|开始练习/);
});

test("ring click, keyboard and requirement list all select the exact requirement ID", () => {
  const hooks = { useRef: () => ({current:null}), useEffect(){}, useState: v => [v, () => {}] };
  const component = load("InterviewSetup", { ...modules, react: hooks });
  const picks = [];
  const nodes = node => typeof node?.type === "function" ? nodes(node.type(node.props)) :
    [node, ...React.Children.toArray(node?.props?.children).flatMap(nodes)];
  const tree = nodes(component.default({report, onPick(id){ picks.push(id); }}));
  const slices = tree.filter(node => node?.type === "g");
  const buttons = tree.filter(node => node?.type === "button" && node.props["aria-pressed"] === false);
  const press = key => ({key, preventDefault(){}});
  slices[1].props.onClick();
  slices[3].props.onKeyDown(press("Enter"));
  slices[0].props.onKeyDown(press(" "));
  buttons[2].props.onClick();
  assert.deepEqual(picks, ["r1", "r3", "r0", "r2"]);
});

function staged(view) {
  let cursor = 0;
  const slots = [], effects = [], reads = [];
  const changed = (s, deps) => !s || deps.some((d, i) => d !== s.deps[i]);
  const react = {
    useState(value) {
      const n = cursor++;
      if (!(n in slots)) slots[n] = typeof value === "function" ? value() : value;
      return [slots[n], next => { slots[n] = typeof next === "function" ? next(slots[n]) : next; }];
    },
    useCallback(fn, deps) {
      const n = cursor++;
      if (changed(slots[n], deps)) slots[n] = { fn, deps };
      return slots[n].fn;
    },
    useEffect(fn, deps) {
      const n = cursor++;
      if (changed(slots[n], deps)) {
        slots[n]?.cleanup?.();
        slots[n] = { deps };
        effects.push(() => { slots[n].cleanup = fn(); });
      }
    },
  };
  const api = {
    async getReport(id) { reads.push(id); return view(id); },
    async listReports() { return { items: [{ ...report, id: "other", jobId: "other-job" }], total: 1, pageSize: 12, page: 1 }; },
  };
  const hub = load("InterviewHub", { ...modules, react, "@/lib/api/client": { api },
    "./InterviewSetup": setup, "./AccessGate": {ErrorNotice: () => null}, "./ListPagination": defaults(() => null) },
    "\nexport { ReportVersionChoice, StartPractice };");
  const renderHub = async (component, props) => {
    let tree;
    do {
      cursor = 0;
      tree = component(props);
      if (effects.length) {
        while (effects.length) effects.shift()();
        await Promise.resolve();
      } else break;
    } while (true);
    return tree;
  };
  return { hub, reads, renderHub };
}

test("skill entry pins an off-page job, older report and exact requirement; changing versions clears it", async () => {
  const start = staged();
  const choice = await start.renderHub(start.hub.StartPractice, {ownerId:"owner", entry});
  assert.equal(choice.props.job.jobId, "job");
  assert.equal(choice.props.job.id, "old");
  const {hub, renderHub, reads} = staged(id => ({...report,id}));
  const run = () => renderHub(hub.ReportVersionChoice, choice.props);
  const first = await run();
  assert.equal(first.props.selected.requirementId, "r1");
  assert.equal(first.props.skillOrigin, from);
  first.props.onPick("r3");
  const other = await run();
  assert.equal(other.props.skillOrigin, undefined);
  const history = React.Children.toArray(other.props.children).find(node => node.type?.name === "ReportHistory");
  history.props.onSelect("new");
  const next = await run();
  assert.equal(next.props.report.id, "new");
  assert.equal(next.props.selected, undefined);
  assert.equal(next.props.skillOrigin, undefined);
  assert.deepEqual(reads, ["old", "new"]);
});

test("mismatched user, job, report and missing requirements never start a different exercise", async () => {
  for (const override of [{candidateId:"someone"}, {id:"different"}, {jobId:"different"}, {items:[requirements[0]]}]) {
    const {hub, renderHub} = staged(() => ({...report,...override}));
    const result = await renderHub(hub.ReportVersionChoice, {ownerId:"owner", entry, jobs:[], job:{id:report.id,jobId:report.jobId}});
    assert.equal(result.props.selected, undefined);
    assert.equal(result.props.skillOrigin, undefined);
    if (!override.items) assert.equal(result.props.report, null);
  }
});

test("plain practice selections stay on the current history entry, scoped to their owner and superseded by skill links", async () => {
  const original = globalThis.window;
  const state = { router: "existing", unrelated: true };
  globalThis.window = { history: { state, replaceState(next) { this.state = next; } } };
  try {
    const initial = staged(() => report);
    const phase = await initial.renderHub(initial.hub.ReportVersionChoice, {ownerId:"owner",page:3,entry:null,
      jobs:[],job:{id:report.id,jobId:report.jobId}});
    phase.props.onPick("r2");
    assert.deepEqual(window.history.state, {...state,interviewPick:{ownerId:"owner",page:3,jobId:"job",reportId:"old",requirementId:"r2"}});
    const back = async (ownerId, source) => {
      const start = staged();
      const chooser = await start.renderHub(start.hub.StartPractice, {ownerId,entry:source});
      const request = staged(() => report);
      return request.renderHub(request.hub.ReportVersionChoice, chooser.props);
    };
    const result = await back("owner",null);
    assert.equal(result.props.selected.requirementId,"r2");
    assert.equal(result.props.skillOrigin,undefined);
    const preferred = await back("owner",entry);
    assert.equal(preferred.props.selected.requirementId,"r1");
    assert.equal(preferred.props.skillOrigin,from);
    const other = staged();
    const choice = await other.renderHub(other.hub.StartPractice, {ownerId:"other-owner",entry:null});
    assert.equal(choice.props.saved,undefined);
    assert.equal(choice.props.job,undefined);
  } finally {
    globalThis.window = original;
  }
});
