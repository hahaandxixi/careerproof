import * as navigation from "../src/lib/report-navigation.ts";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { comparisonRows, comparisonCounts, filterComparisonRows, groupComparisonSources, sourceRecordKind } from "../src/lib/report-comparison-display.ts";
import * as logic from "../src/lib/report-comparison-display.ts";
import * as evidenceDisplay from "../src/lib/evidence-display.ts";
import * as sourceLabels from "../src/lib/source-label.ts";
import * as analysisStatus from "../src/lib/analysis-status.ts";
import * as materialLink from "../src/lib/material-report-link.ts";
import * as pairs from "../src/lib/report-pair.ts";
import * as applicationComparison from "../src/lib/application-comparison.ts";
import * as evidenceWorkspace from "../src/lib/evidence-workspace.ts";
import * as skillRadar from "../src/lib/skill-radar.ts";
import * as supportIndex from "../src/lib/support-index.js";
import * as pairScreening from "../src/lib/enterprise-pair-screening.ts";

function source(overrides = {}) {
  return { citationId: "R1-E1", sourceId: "source-1", projectVersionId: "version-1", projectFileId: "file-1", filePath: "version-1/src/service.py", lineStart: 10, lineEnd: 20, snippet: "def register():\n    return save()", contentHash: "hash", provenance: "portfolio", contextComplete: true, contextNote: "", evidenceType: "implementation", ...overrides };
}
function fixture({ added = [], removed = [], changes = [], oldVerdict = "supported", verdict = oldVerdict, sources = [source()], oldSources = [source()] } = {}) {
  const item = { requirementId: "req", title: "实现报名接口", status: "existing", baseRequirement: {weight: 3}, targetRequirement: {weight: 3}, baseLevel: 2, targetLevel: 2, baseAiStatus: "validated", targetAiStatus: "validated", baseReview: "pending", targetReview: "pending", baseExplanation: "同一解释", targetExplanation: "同一解释", addedEvidence: added, removedEvidence: removed, changes };
  const report = (id, verdict, evidenceList) => ({id, createdAt:"2026-10-29T00:00:00Z", materials:[{id:"version-1", kind:"project", title:"报名服务", versionNumber:1,contentHash:"hash"}], items:[{requirementId:"req", verdict, evidenceList, confirmationStatus:"pending"}]});
  const base = report("base-report", oldVerdict, oldSources), current = report("current-report", verdict, sources);
  return { value: {baseId:base.id,targetId:current.id,contextChanges:[],baseMaterials:base.materials,targetMaterials:current.materials,limitations:["引用减少不代表文件删除"],items:[item]}, base, current };
}
const rows = f => comparisonRows(f.value, f.base, f.current);

test("identical saved states produce zero changes and keep unchanged records accessible", () => {
  const f=fixture(), result=rows(f);
  assert.deepEqual(comparisonCounts(result), {changed:0,all:1,evidence:0,status:0,needs:0,unchanged:1});
  assert.equal(filterComparisonRows(result,"changed").length,0);
  assert.equal(filterComparisonRows(result,"unchanged").length,1);
  assert.match(result[0].summary,/引用集合未变（保留 1 处），判断状态未变/);
  assert.equal(result[0].retained.length,1);
});

test("added evidence and unchanged judgment are counted independently", () => {
  const extra=source({citationId:"R1-E2",projectFileId:"test-file",filePath:"version-1/tests/test_registration.py"});
  const f=fixture({added:[extra],changes:["evidence"],sources:[source(),extra]});
  const result=rows(f), c=comparisonCounts(result);
  assert.equal(c.evidence,1); assert.equal(c.status,0);
  assert.equal(result[0].retained.length,1);
  assert.match(result[0].summary,/判断状态未改变/);
  assert.equal(sourceRecordKind(extra),"测试代码引用");
  assert.equal(sourceRecordKind(source({filePath:"pytest-output.txt"})),"记录文件引用（需核对原文）");
});

test("status transitions and remaining gaps come from the two actual reports", () => {
  const f=fixture({oldVerdict:"claimed_only",verdict:"supported",added:[source()],changes:["evidence","level"]});
  const r=rows(f)[0]; assert.equal(r.baseStatus,"仅简历声明"); assert.equal(r.targetStatus,"有证据支持");
  assert.equal(comparisonCounts([r]).status,1); assert.equal(comparisonCounts([r]).needs,0);
  for (const verdict of ["partial","claimed_only","gap"]) assert.equal(comparisonCounts(rows(fixture({verdict}))).needs,1);
  assert.equal(comparisonCounts(rows(fixture({verdict:"unsupported"}))).needs,0,"rule not covered is not an invented missing-material judgment");
});

test("source dedup retains aliases and separates versions, paths, ranges and contents", () => {
  const s=source(), alias=source({citationId:"R1-E9",sourceId:"alias-source"});
  const groups=groupComparisonSources([s,alias,source({projectVersionId:"version-2"}),source({lineEnd:21}),source({snippet:"different code"}),source({filePath:"other/service.py"})]);
  assert.equal(groups.length,5); assert.deepEqual(groups[0].citationIds,["R1-E1","R1-E9"]);
  assert.deepEqual(groups[0].sourceIds,["source-1","alias-source"]);
  assert.equal(groups[0].source.snippet,s.snippet);
});

test("different report identities are rejected rather than mixing snapshots", () => {
  const f=fixture(); assert.throws(()=>comparisonRows(f.value,{...f.base,id:"other"},f.current),/身份不一致/);
});

const require=createRequire(import.meta.url), React=require("react");
const {renderToStaticMarkup}=require("react-dom/server"), {transform}=require("sucrase");
function load(path, modules, name = "default") {
  const mod={exports:{}};
  const code=transform(readFileSync(new URL(path,import.meta.url),"utf8"),{transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code;
  new Function("require","module","exports",code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
  return mod.exports[name];
}
const sourceLimit = load("../src/lib/source-limits.ts", {"./analysis-status":analysisStatus}, "sourceLimit");
function render(f, filter, citationGroup, interactions = {}) {
  let stateCall=0;
  const runtime=require("react/jsx-runtime");
  const View=load("../src/components/ReportComparisonView.tsx",{
    "./ReportComparisonView.module.css":{__esModule:true, default:{comparison:"comparison",summary:"summary"}},
    "@/lib/source-limits":{sourceLimit},
    "@/lib/material-report-link":materialLink,
    react:{
      useState:initial=>{const call=stateCall++;return[call===0&&filter?filter:call===2&&citationGroup?citationGroup:initial,()=>{}];},
      useRef:current=>({current}),
      useEffect:run=>interactions.effects?.push(run),
    },"react/jsx-runtime":runtime,
    "next/link":{__esModule:true,default:({onNavigate,ref,...props})=>{
      if (onNavigate) interactions.onLink?.(props.href,onNavigate);
      if (ref) ref.current = { focus: () => interactions.onFocus?.(props.href) };
      return React.createElement("a",props);
    }},
    "@/lib/evidence-anchor":{navigateEvidenceFragment: hash=>interactions.onFragment?.(hash)},
    "@/lib/report-navigation":navigation,"@/lib/report-comparison-display":logic,"@/lib/source-label":sourceLabels,
    "@/lib/evidence-display":evidenceDisplay,
  });
  return renderToStaticMarkup(React.createElement(View,f));
}

test("comparison leaves material identity on source links without a separate versions block", () => {
  const added=source({citationId:"R1-E2",projectVersionId:"version-2",filePath:"version-2/src/service.py",lineStart:22,lineEnd:23});
  const f=fixture({added:[added],changes:["evidence"],sources:[added]});
  const [project]=f.value.baseMaterials;
  const resume={...project,kind:"resume",id:"resume-version",title:"数据工程简历"};
  f.value.baseMaterials=[resume,project];
  f.value.targetMaterials=[resume,{...project,id:"version-2",versionNumber:2}];
  const html=render(f);
  assert.doesNotMatch(html,/对比材料版本|两份报告共用|数据工程简历/);
  assert.match(html,/第 2 版/);
  assert.match(html,/href="\/reports\/current-report#citation-R1-E2" target="_blank"/);
});

test("real comparison view opens changed sources and keeps removed citations on the base report", () => {
  const evidence=Array.from({length:25},(_,i)=>source({citationId:`R1-E${i+1}`,lineStart:i+1,lineEnd:i+1,snippet:`original ${i}`}));
  const f=fixture({added:[evidence[0]],removed:evidence.slice(1),changes:["evidence"],sources:[evidence[0]],oldSources:evidence.slice(1)});
  const html=render(f);
  assert.match(html,/引用数量变化/);
  assert.match(html,/data-kind="added" aria-pressed="true"/);
  assert.match(html,/新增<\/span>.*1 处/);
  assert.match(html,/未再引用<\/span>.*24 处/);
  assert.match(html,/沿用<\/span>.*0 处/);
  assert.match(html,/href="\/reports\/current-report#citation-R1-E1" target="_blank"/);
  assert.doesNotMatch(html,/href="\/reports\/base-report#citation-R1-E2"/);
  const removed=render(f,"changed","removed");
  assert.match(removed,/data-kind="removed" aria-pressed="true"/);
  assert.match(removed,/href="\/reports\/base-report#citation-R1-E2" target="_blank"/);
  assert.match(removed,/href="\/reports\/base-report#citation-R1-E25" target="_blank"/);
  assert.match(removed,/src\/service.py · 第 25–25 行/);
  assert.doesNotMatch(removed,/original 24|<pre|version-1\/src\/service.py|材料版本 ID|内容摘要/);
});

test("legacy verified and supported stay equivalent in both directions without changing snapshots", () => {
  for (const [oldVerdict, verdict] of [["verified", "supported"], ["supported", "verified"]]) {
    const f = fixture({oldVerdict, verdict, changes:["verdict"]});
    const saved = structuredClone(f), result = rows(f);
    assert.equal(comparisonCounts(result).status, 0);
    assert.equal(comparisonCounts(result).changed, 0);
    assert.equal(filterComparisonRows(result, "status").length, 0);
    assert.equal(filterComparisonRows(result, "unchanged").length, 1);
    assert.match(render(f), /本次没有检测到变化/);
    assert.deepEqual(f, saved);
    f.value.items[0].targetLevel = 3;
    assert.match(render(f), /共同要求的判断未变，证据等级有变化/);
    assert.doesNotMatch(render(f), /从「有证据支持」变为「有证据支持」|>判断变化</);
  }
});

test("duplicate citations use an exact saved alias or indexed rule anchor, not the shared number", () => {
  const first = source(), second = source({sourceId:"s2", lineStart:21, lineEnd:22});
  const sources = [first, second, {...first, citationId:"R1-E8"}, {...second, citationId:null}];
  const html = render(fixture({ added:[first,second], sources }));
  assert.match(html, /current-report#citation-R1-E8/);
  assert.match(html, /current-report#rule-source-req-4/);
  assert.doesNotMatch(html, /#citation-R1-E1|\/materials\/project\//);
});

test("a shared citation across changed and retained excerpts opens only the pinned file and exact range", () => {
  const first = source(), second = source({sourceId:"s2", lineStart:21, lineEnd:22});
  const f = fixture({added:[second], sources:[first,second]});
  for (const [side, range] of [["added", "21-22"],["retained", "10-20"]]) {
    const html = render(f, "changed", side);
    assert.doesNotMatch(html, /#citation-R1-E1/);
    const url = new URL(html.match(/href="([^"]+)"/)[1].replaceAll("&amp;", "&"), "https://example.invalid");
    assert.equal(url.pathname, "/materials/project/version-1");
    assert.equal(url.searchParams.get("reportId"), f.current.id);
    assert.equal(url.searchParams.get("requirementId"), "req");
    assert.equal(url.searchParams.get("fileId"), "file-1");
    assert.equal([url.searchParams.get("lineStart"),url.searchParams.get("lineEnd")].join("-"), range);
    assert.equal(url.searchParams.has("sourceId"), false);
  }
  second.projectFileId = null;
  assert.match(render(f), /无法准确定位/);
  assert.doesNotMatch(render(f), /#citation-R1-E1|\/materials\/project\//);
  second.projectVersionId = "unlisted";
  assert.match(render(f), /不在本报告材料范围/);
  assert.doesNotMatch(render(f), /href=/);
});

test("a removed source keeps the base version and same-file conflicting excerpts have no ambiguous link", () => {
  const a = source(), b = source({sourceId:"s2",lineStart:26,lineEnd:34});
  const f = fixture({removed:[a,b], oldSources:[a,b], sources:[]});
  const html = render(f);
  assert.equal((html.match(/\/materials\/project\/version-1\?reportId=base-report/g) ?? []).length, 2);
  assert.doesNotMatch(html, /#citation-R1-E1/);
  Object.assign(b, {lineStart:a.lineStart, lineEnd:a.lineEnd, snippet:"different"});
  assert.equal((render(f).match(/无法准确定位/g) ?? []).length, 2);
  assert.doesNotMatch(render(f), /href=/);
});

test("status changes without sources still render both judgments and a single zero-reference line", () => {
  const html=render(fixture({oldVerdict:"claimed_only",verdict:"gap",sources:[],oldSources:[]}));
  assert.match(html,/data-verdict="claimed_only">仅简历声明/);
  assert.match(html,/data-verdict="gap">材料待补充/);
  assert.equal((html.match(/引用：A 0 处 → B 0 处/g)??[]).length,1);
  assert.doesNotMatch(html,/引用数量变化|没有可展开的记录/);
});

test("no-change message and filters remain, with original explanations in the saved reports", () => {
  const f=fixture(), original=structuredClone(f);
  assert.match(render(f),/本次没有检测到变化/);
  const html=render(f,"all"); assert.match(html,/没有变化<span[^>]*>1<\/span>/);
  assert.doesNotMatch(html,/同一解释|判断依据、建议与复核/);
  assert.doesNotMatch(html,/<details[^>]*\sopen(?:[\s=>])/);
  assert.deepEqual(f,original);
});

test("comparison controls disappear only after the same-job list is fully read with fewer than two reports", () => {
  const { base, current } = fixture();
  const ready = { reports: [current], page: 1, hasMore: false, listing: false, baseId: "", targetId: current.id, busy: false, error: "", value: null };
  const { renderToStaticMarkup } = require("react-dom/server");
  const renderState = overrides => {
    const state = { ...ready, ...overrides };
    const Panel = load("../src/components/ReportComparisonPanel.tsx", {
      react: { useEffect() {}, useMemo: () => ({}), useRef: current => ({ current }), useState: () => [state, () => {}] },
      "react/jsx-runtime": require("react/jsx-runtime"), "./ReportComparisonView": { __esModule: true, default: () => null },
      "@/lib/report-pair": pairs,
      "@/lib/report-navigation": navigation,
      "@/lib/api/client": { api: {}, errorMessage: String },
    });
    const panel = Panel({ report: current, initialBaseId: state.baseId, revision: "" });
    return renderToStaticMarkup(panel.type(panel.props));
  };

  const single = renderState({});
  assert.match(single, /该岗位暂无其他可比较报告/);
  assert.doesNotMatch(single, /A 基准报告|B 对照报告|对比所选报告/);

  for (const [state, message] of [
    [{ page: 0, hasMore: true, listing: true }, /读取同岗位报告/],
    [{ hasMore: true }, /加载更多报告/],
    [{ page: 0, hasMore: true, error: "列表读取失败" }, /加载更多报告[\s\S]*列表读取失败/],
    [{ error: "无法读取链接指定的基准报告" }, /无法读取链接指定的基准报告/],
    [{ reports: [current, base], baseId: base.id }, /<option[^>]*value="base-report"[^>]*selected=""/],
  ]) {
    const html = renderState(state);
    assert.match(html, /A 基准报告[\s\S]*B 对照报告[\s\S]*对比所选报告/);
    assert.match(html, message);
    assert.doesNotMatch(html, /该岗位暂无其他可比较报告/);
  }
});

function find(node, predicate) {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node)) return node.map(child => find(child, predicate)).find(Boolean);
  return predicate(node) ? node : find(node.props?.children, predicate);
}

test("selecting a screening status opens technical verification for its requirement and candidate", () => {
  const { base, current } = fixture({ verdict: "gap", sources: [] });
  const dimensions = [
    { requirementId: "first", title: "校验输入", skill: "validation", weight: 2 },
    { requirementId: "req", title: "实现报名接口", skill: "FastAPI", weight: 3 },
  ];
  const candidates = [base, current].map((report, index) => ({
    id: `application-${index}`,
    jobId: "job",
    candidateName: index ? "候选人乙" : "候选人甲",
    comparisonBasis: "same-requirements",
    fixedRequirementBasisComplete: true,
    dimensions,
    reportId: report.id,
    report,
  }));

  const cells = [];
  let cursor = 0;
  const Pair = load("../src/components/CandidatePairComparison.tsx", {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in cells)) cells[index] = initial;
        return [cells[index], value => { cells[index] = value; }];
      },
      useRef: current => ({ current }),
      useLayoutEffect() {},
    },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/evidence-workspace": evidenceWorkspace,
    "@/lib/application-comparison": applicationComparison,
    "@/lib/skill-radar": skillRadar,
    "@/lib/support-index.js": supportIndex,
    "@/lib/report-display": {},
    "@/lib/report-workspace": {},
    "@/lib/heatmap-cell.js": {},
    "@/lib/report-citations": {},
    "@/lib/source-label": sourceLabels,
    "@/lib/source-limits": {},
    "./IdentityName": { __esModule: true, default: ({ name }) => name },
    "./SupportMeasureDetails": {},
    "./SourceIdentity": {},
    "./ReportNarrative": {},
    "./EvidenceSnippet": {},
    "@/lib/enterprise-pair-screening": pairScreening,
    "./CandidatePairComparison.module.css": { __esModule: true, default: { screening: "screening", table: "table", requirement: "requirement", differenceCount: "differenceCount", judgment: "judgment" } },
  });
  const draw = () => {
    cursor = 0;
    return Pair({ candidates, workbench: true, busy: false, onOpen: assert.fail });
  };
  const screening = draw();
  assert.equal(screening.props["data-pair-view"], "screening");
  const table = find(screening, node => node.type?.name === "ScreeningTable");
  const status = find(table.type(table.props), node =>
    node.type === "button" && node.props["aria-label"] === "B · 候选人乙 · 实现报名接口 · 未找到支持依据 · 判读依据（技术核验）");
  assert.ok(status);
  assert.equal(status.props.disabled, false);
  status.props.onClick();

  const verification = draw();
  assert.equal(verification.props["data-pair-view"], "verification");
  const requirements = find(verification, node => node.props?.["aria-label"] === "双人共同岗位要求");
  const selected = find(requirements, node => node.type === "button" && node.props["aria-pressed"] === true);
  assert.equal(selected.props.children, "FastAPI");
  const source = find(verification, node => node.props?.className === "pair-source-column" && node.props["data-selected"] === true);
  assert.equal(source.props.children.props.candidate, candidates[1]);
  assert.equal(source.props.children.props.requirementId, "req");
});

function mountPanel(f, report, { fail = false, listed = [f.base, f.current], secondPage, ownerId = "owner" } = {}) {
  const cells = [], reads = [], comparisons = [], pages = [];
  let cursor = 0, effect;
  const View = () => null;
  const Panel = load("../src/components/ReportComparisonPanel.tsx", {
    react: {
      useEffect(run) { effect ??= run; },
      useMemo(build) { const index = cursor++; return cells[index] ??= build(); },
      useRef(current) { const index = cursor++; return cells[index] ??= { current }; },
      useState(initial) {
        const index = cursor++;
        if (!(index in cells)) cells[index] = initial;
        return [cells[index], value => { cells[index] = value; }];
      },
    },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "./ReportComparisonView": { __esModule: true, default: View },
    "@/lib/report-pair": pairs,
    "@/lib/report-navigation": navigation,
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/api/client": {
      errorMessage: error => error.message,
      api: {
        listReports: async page => {
          pages.push(page);
          return { items: page === 1 ? listed : secondPage, page, pageSize: 50, total: secondPage || !listed.length ? 75 : listed.length };
        },
        compareReports: async (a, b) => {
          comparisons.push([a, b]);
          return f.value;
        },
        getReport: async id => {
          reads.push(id);
          if (fail && id === f.base.id) throw new Error("原报告暂时无法读取");
          return id === f.base.id ? f.base : f.current;
        },
      },
    },
  });
  function draw() {
    cursor = 0;
    const outer = Panel({ report, ownerId, revision: "" });
    return outer.type(outer.props);
  }
  draw();
  const dispose = effect();
  return {
    reads, comparisons, pages, dispose, draw,
    result: () => find(draw(), node => node.type === View)?.props,
    alert: () => find(draw(), node => node.props?.role === "alert")?.props.children,
  };
}

function fakeHistory(reportId) {
  const location = { pathname: `/reports/${reportId}`, hash: "#report-comparison", search: "?from=history%3D1" };
  const history = { state: { __NA: true, opaque: { route: reportId } }, replaceState(state) { this.state = structuredClone(state); } };
  return { history, location };
}

const settlePanel = () => new Promise(resolve => setImmediate(resolve));

test("panel only displays complete authorized report data and preserves actual read failures", async () => {
  for (const fail of [false,true]) {
    const f = fixture();
    for (const report of [f.base, f.current]) Object.assign(report, { jobId: "job", candidateId: "owner" });
    const original = globalThis.window;
    globalThis.window = fakeHistory(f.current.id);
    try {
      const panel = mountPanel(f, f.current, { fail });
      await settlePanel();
      assert.deepEqual(panel.comparisons, []);
      const button = find(panel.draw(), node => node.type === "button");
      assert.equal(button.props.disabled, false);
      button.props.onClick();
      await settlePanel();
      assert.deepEqual(panel.reads, [f.base.id, f.current.id]);
      assert.deepEqual(panel.comparisons, [[f.base.id, f.current.id]]);
      if (fail) {
        assert.equal(panel.result(), undefined);
        assert.equal(panel.alert(), "原报告暂时无法读取");
      } else {
        assert.equal(panel.result().base, f.base);
        assert.equal(panel.result().current, f.current);
      }
      panel.dispose();
    } finally { globalThis.window = original; }
  }
});

test("return entry restores the ordered pair beyond the first page, scoped to the original owner and report", async () => {
  const f = fixture();
  const scope = { ownerId: "owner", candidateId: "candidate", jobId: "job", reportId: "entry-report" };
  for (const report of [f.base, f.current]) Object.assign(report, { jobId: scope.jobId, candidateId: scope.candidateId });
  const entryReport = { ...f.current, id: scope.reportId };
  const selection = { baseId: f.base.id, targetId: f.current.id, filter: "all", requirementId: "req", side: "A" };
  const original = globalThis.window;
  const view = globalThis.window = fakeHistory(entryReport.id);
  try {
    // Open reports from page two manually before leaving the comparison.
    const first = mountPanel(f, entryReport, { listed: [], secondPage: [f.base, f.current] });
    await settlePanel();
    find(first.draw(), node => node.type === "button" && node.props.children === "加载更多报告").props.onClick();
    await settlePanel();
    assert.deepEqual(first.pages, [1, 2]);
    const selectors = side => find(first.draw(), node => node.type === "select" && node.props.value === side);
    selectors(entryReport.id).props.onChange({ target: { value: f.current.id } });
    find(first.draw(), node => node.type === "button").props.onClick();
    await settlePanel();
    first.result().onLeave({ filter: "all", requirementId: "req", side: "A", body: f.base });
    first.dispose();
    const saved = structuredClone(view.history.state);
    assert.deepEqual(saved, {
      __NA: true, opaque: { route: entryReport.id },
      reportComparisonReturn: { ...scope, ...selection, hash: "#report-comparison" },
    });
    assert.equal(view.location.search, "?from=history%3D1");

    for (const [name, report, ownerId, hash, history, fail] of [
      ["original entry", entryReport, scope.ownerId, "#report-comparison", saved, false],
      ["revoked or removed", entryReport, scope.ownerId, "#report-comparison", saved, true],
      ["ordinary entry with the same URL", entryReport, scope.ownerId, "#report-comparison", { __NA: true }, false],
      ["other owner", entryReport, "other-owner", "#report-comparison", saved, false],
      ["other candidate", { ...entryReport, candidateId: "other-candidate" }, scope.ownerId, "#report-comparison", saved, false],
      ["other job", { ...entryReport, jobId: "other-job" }, scope.ownerId, "#report-comparison", saved, false],
      ["other report", { ...entryReport, id: "other-report" }, scope.ownerId, "#report-comparison", saved, false],
      ["local anchor", entryReport, scope.ownerId, "#requirement-req", saved, false],
    ]) {
      view.history.state = structuredClone(history);
      Object.assign(view.location, { pathname: `/reports/${report.id}`, hash });
      const panel = mountPanel(f, report, { listed: [], ownerId, fail });
      await settlePanel();
      assert.deepEqual(panel.pages, [1], name);
      if (name === "original entry" || fail) {
        assert.deepEqual(panel.reads, [f.base.id, f.current.id], name);
        assert.deepEqual(panel.comparisons, [[f.base.id, f.current.id]], name);
      } else {
        assert.deepEqual(panel.reads, [], name);
        assert.deepEqual(panel.comparisons, [], name);
      }
      if (name === "original entry") {
        assert.deepEqual(panel.result().returnTo, { ...selection, hash });
        for (const id of [f.base.id, f.current.id]) {
          assert.ok(find(panel.draw(), node => node.type === "select" && node.props.value === id));
        }
        panel.result().onChangeSelection();
        assert.equal(view.history.state.reportComparisonReturn, null);
      } else {
        assert.equal(panel.result(), undefined, name);
        if (fail) assert.equal(panel.alert(), "原报告暂时无法读取");
      }
      panel.dispose();
    }
  } finally { globalThis.window = original; }
});

test("known rule revisions are distinct from changes to judgment, evidence and review", () => {
  const f = fixture({ changes:["rule_version"] });
  f.base.items[0].formulaVersion = "evidence-v4";
  f.current.items[0].formulaVersion = "evidence-v6";
  const counts = comparisonCounts(rows(f));
  assert.equal(counts.changed, 1);
  assert.equal(counts.evidence, 0);
  assert.equal(counts.status, 0);
  assert.match(render(f), /规则变化.*判断规则：evidence-v4 → evidence-v6/s);
  delete f.current.items[0].formulaVersion;
  assert.equal(comparisonCounts(rows(f)).changed, 0);
  assert.match(render(f), /部分要求未记录判断规则/);
  assert.doesNotMatch(render(f), /判断规则：evidence-v4 →/);
});

test("technical-only changes are excluded from visible changes and raw comparison metadata is not rendered", () => {
  const f=fixture({changes:["rule_version","ai_status","interpretation","advice"]});
  f.value.contextChanges=["rule_version","model_or_mode","retrieval_version"];
  Object.assign(f.base.items[0],{formulaVersion:"evidence-v4",evidenceLevelVersion:"practice-evidence-v5-redis-operation"});
  Object.assign(f.current.items[0],{formulaVersion:"formula-raw",evidenceLevelVersion:"rule-raw"});
  Object.assign(f.value.items[0],{baseReview:"pending",targetReview:"accepted",targetExplanation:"执行草稿"});
  const original=structuredClone(f);
  assert.equal(comparisonCounts(rows(f)).changed,0);
  assert.match(render(f),/本次没有检测到变化/);
  assert.doesNotMatch(render(f,"all"),/对比材料版本|比较依据变化|其他变化|evidence-v4|practice-evidence-v5|formula-raw|rule-raw|pending|accepted|执行草稿/);
  assert.deepEqual(f,original);
});
test("request, verdict and citation changes remain visible when technical metadata also changes", () => {
  const added=source({citationId:"R1-E2",lineStart:24,lineEnd:25});
  const f=fixture({oldVerdict:"claimed_only",verdict:"supported",added:[added],changes:["requirement","evidence","rule_version"],sources:[added]});
  f.value.items[0].baseRequirement = { title: "实现接口", weight: 2 };
  f.value.items[0].targetRequirement = { title: "实现报名接口", weight: 3 };
  f.value.items[0].targetInformationGap="先对照已有断言和未覆盖的异常场景";
  const html=render(f);
  assert.match(html,/要求变化/);
  assert.match(html,/要求：实现接口 → 实现报名接口/);
  assert.match(html,/权重：2 → 3/);
  assert.match(html,/判断变化/);
  assert.match(html,/引用变化/);
  assert.match(html,/href="\/reports\/current-report#citation-R1-E2"/);
  assert.doesNotMatch(html,/比较依据变化|判断公式|其他变化|待核对：|先对照已有断言/);
});

test("review note updates and actual review transitions have distinct labels", () => {
  const f = fixture({ changes: ["review"] });
  f.base.items[0].confirmationStatus = null;
  assert.equal(comparisonCounts(rows(f)).changed, 0);
  f.current.items[0].reviewerNote = "已重新查看材料";
  assert.match(render(f), /复核备注更新/);
  assert.doesNotMatch(render(f), /复核变化|复核状态：|已重新查看材料/);
  f.current.items[0].confirmationStatus = "accepted";
  assert.match(render(f), /复核状态：未复核 → 已确认/);
});

test("an evidence-level-only change shows both saved level names without a changed verdict or citation", () => {
  const f = fixture({ changes: ["level"] });
  const item = f.value.items[0];
  item.targetLevel = 3;
  const result = rows(f);
  assert.equal(result[0].levelChanged, true);
  assert.deepEqual(comparisonCounts(result), { changed: 1, all: 1, evidence: 0, status: 0, needs: 0, unchanged: 0 });
  const html = render(f);
  assert.match(html, /证据等级变化/);
  assert.match(html, /证据等级：局部操作 → 任务实现/);
  assert.doesNotMatch(html, /其他变化|>判断变化<|>引用变化</);
  item.baseLevel = null;
  assert.match(render(f), /证据等级：未评级 → 任务实现/);
  f.base.items = [];
  item.status = "added";
  assert.doesNotMatch(render(f), /证据等级变化|证据等级：/);
});

test("one closed disclosure keeps file links and limitations, never inline snippets", () => {
  const inline = source({ filePath: "service.py" });
  const first = fixture({ added: [inline], sources: [inline] });
  const html = render(first);
  assert.equal((html.match(/<details\b/g) ?? []).length, 1);
  assert.match(html, /<details><summary>查看引用明细<\/summary>.*service\.py · 第 10–20 行/);
  assert.doesNotMatch(html.split("<details>")[0], /service\.py|第 10–20 行/);
  assert.doesNotMatch(html, /<pre|<code|def register|return save/);
  const withNote = { ...inline, contextComplete: false, contextNote: "只保存首段" };
  assert.match(render(fixture({ added: [withNote], sources: [withNote] })), /查看引用明细[\s\S]*只保存首段/);
});

test("the summary follows the chosen A to B order and describes replacements even when counts tie", () => {
  const next = source({ filePath: "version-1/replacement.py" });
  const f = fixture({ oldVerdict: "partial", verdict: "gap", added: [next], removed: [source()], sources: [next] });
  f.base.createdAt = "2026-12-10T00:00:00Z";
  f.current.items[0].skill = "SQL";
  const html = render(f);
  assert.match(html.split("<table")[0], /1 项要求有变化.*SQL 的判断从「部分支持」变为「材料待补充」，1 项要求的引用有变化/);
  assert.match(html, /A 的判断为「部分支持」，B 为「材料待补充」。/);
  assert.match(html, /引用：A 1 处 → B 1 处.*B 新增 1 处，未再引用 1 处。/);
  assert.doesNotMatch(html, /进步|退步|提升|倒退|上一份|新版/);
  f.current.items[0].verdict = "partial";
  assert.match(render(f), /共同要求的判断未变，1 项要求的引用有变化/);
});

test("comparison disclosure does not expose links or filenames from unreadable sources", () => {
  const blocked = source({ projectVersionId: "unlisted", filePath: "hidden.py" });
  const html = render(fixture({ added: [blocked], sources: [blocked] }));
  assert.match(html, /不在本报告材料范围/);
  assert.doesNotMatch(html, /hidden\.py|citation-R1-E1|def register/);
});


test("original requirement uses the local report anchor only for the current report", () => {
  const f = fixture();
  f.current.items[0].reviewerNote = "已记录不同理由";
  const links = new Map(), fragments = [], departures = [];
  const html = render({ ...f, onLeave: selection => departures.push(selection) }, "all", undefined, {
    onLink: (href, navigate) => links.set(href, navigate), onFragment: hash => fragments.push(hash),
  });
  assert.match(html, /target="_blank"/);
  assert.deepEqual([...links.keys()], ["/reports/base-report#requirement-req", "/reports/current-report#requirement-req"]);
  assert.deepEqual(departures, []);
  const anchor = `#requirement-${f.current.items[0].requirementId}`;
  const previous = globalThis.window;
  globalThis.window = { location: { pathname: `/reports/${f.current.id}`, hash: "" } };
  try {
    let prevented = 0;
    const event = { preventDefault() { prevented++; } };
    links.get(`/reports/${f.base.id}${anchor}`)(event);
    assert.equal(prevented, 0);
    assert.deepEqual(departures, [{ filter: "all", requirementId: "req", side: "A" }]);
    links.get(`/reports/${f.current.id}${anchor}`)(event);
    assert.equal(prevented, 1);
    assert.deepEqual(fragments, [anchor]);
    assert.equal(departures.length, 1);
  } finally { globalThis.window = previous; }
});

test("restored view selects the saved requirement and focuses only its surviving trigger", () => {
  const f = fixture();
  for (const report of [f.base, f.current]) {
    report.items.unshift({ ...report.items[0], requirementId: "first" });
    report.items[1].skill = "pytest";
  }
  f.value.items.unshift({ ...f.value.items[0], requirementId: "first", title: "首项" });
  f.current.items[1].reviewerNote = "本次核对";
  const hash = "#report-comparison", effects = [], focused = [];
  const returnTo = {
    baseId: f.base.id, targetId: f.current.id, requirementId: "req", filter: "all", side: "A", hash,
  };
  const interactions = { effects, onFocus: href => focused.push(href) };
  const previous = globalThis.window;
  globalThis.window = { location: { hash } };
  try {
    const html = render({ ...f, returnTo }, undefined, undefined, interactions);
    assert.match(html, /aria-pressed="true" class="comparison-filter">全部要求/);
    assert.match(html, /data-selected="true"><th scope="row"><button[^>]+aria-pressed="true"[^>]*>.*?pytest/);
    effects.splice(0).forEach(run => run());
    assert.deepEqual(focused, ["/reports/base-report#requirement-req"]);

    render({ ...f, returnTo: { ...returnTo, requirementId: "removed" } }, undefined, undefined, interactions);
    effects.splice(0).forEach(run => run());
    globalThis.window.location.hash = "#requirement-first";
    render({ ...f, returnTo }, undefined, undefined, interactions);
    effects.splice(0).forEach(run => run());
    assert.equal(focused.length, 1);
  } finally { globalThis.window = previous; }
});

const axis = (id, title) => ({ requirementId: id, title });
const judged = (status, label, comparable = true) => ({ status, label, comparable });

test("equal totals still keep the same total while a supported item moves to another requirement", () => {
  const axes = [axis("r1", "接口实现"), axis("r2", "业务测试"), axis("r3", "SQL持久化")];
  const a = new Map([["r1", judged("supported", "有证据支持")], ["r2", judged("gap", "未找到支持依据")], ["r3", judged("gap", "未找到支持依据")]]);
  const b = new Map([["r1", judged("gap", "未找到支持依据")], ["r2", judged("gap", "未找到支持依据")], ["r3", judged("supported", "有证据支持")]]);
  const rows = pairScreening.pairScreeningRows(axes, [a, b]);
  const view = pairScreening.pairScreeningView(rows);
  assert.equal(view.total, 3);
  assert.equal(view.different, 2);
  assert.equal(view.same, 1);
  assert.deepEqual(view.rows.map(row => row.number), ["01", "03", "02"]);
  assert.deepEqual(rows.map(row => row.differs), [true, false, true]);
});

test("two distinct raw statuses sharing one label are still reported as a difference", () => {
  const rows = pairScreening.pairScreeningRows(
    [axis("r1", "业务测试")],
    [new Map([["r1", judged("partial", "待核实")]]), new Map([["r1", judged("claimed_only", "待核实")]])],
  );
  assert.equal(rows[0].differs, true);
  assert.equal(rows[0].pending, false);
  assert.deepEqual(rows[0].cells.map(cell => cell.status), ["partial", "claimed_only"]);
});

test("a requirement missing from one candidate's judgments stays unrecorded and pending, never a difference", () => {
  const rows = pairScreening.pairScreeningRows(
    [axis("r1", "接口实现"), axis("r2", "业务测试")],
    [new Map([["r1", judged("supported", "有证据支持")], ["r2", judged("supported", "有证据支持")]]), new Map([["r1", judged("supported", "有证据支持")]])],
  );
  assert.deepEqual(rows.map(row => [row.differs, row.pending]), [[false, false], [false, true]]);
  assert.equal(rows[1].cells[1].status, "unrecorded");
  const view = pairScreening.pairScreeningView(rows);
  assert.deepEqual([view.different, view.pending, view.same, view.total], [0, 1, 1, 2]);
});

test("zero differences keep every authored row and the difference filter stays empty", () => {
  const axes = [axis("r1", "接口实现"), axis("r2", "业务测试")];
  const same = new Map([["r1", judged("supported", "有证据支持")], ["r2", judged("gap", "未找到支持依据")]]);
  const rows = pairScreening.pairScreeningRows(axes, [same, new Map(same)]);
  const view = pairScreening.pairScreeningView(rows);
  assert.deepEqual([view.different, view.pending, view.same, view.total], [0, 0, 2, 2]);
  assert.deepEqual(view.rows.map(row => row.number), ["01", "02"]);
  assert.deepEqual(pairScreening.pairScreeningView(rows, "differences").rows, []);
});

test("switching screening and verification keeps the difference filter, candidate and requirement", () => {
  const { base, current } = fixture({ verdict: "gap", sources: [] });
  const dimensions = [
    { requirementId: "first", title: "校验输入", skill: "validation", weight: 2 },
    { requirementId: "req", title: "实现报名接口", skill: "FastAPI", weight: 3 },
  ];
  const candidates = [base, current].map((report, index) => ({
    id: `application-${index}`,
    jobId: "job",
    candidateName: index ? "候选人乙" : "候选人甲",
    comparisonBasis: "same-requirements",
    fixedRequirementBasisComplete: true,
    dimensions,
    reportId: report.id,
    report,
  }));
  const cells = [];
  let cursor = 0;
  const Pair = load("../src/components/CandidatePairComparison.tsx", {
    react: {
      useState(initial) {
        const index = cursor++;
        if (!(index in cells)) cells[index] = initial;
        return [cells[index], value => { cells[index] = value; }];
      },
      useRef: value => ({ current: value }),
      useLayoutEffect() {},
    },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/evidence-workspace": evidenceWorkspace,
    "@/lib/application-comparison": applicationComparison,
    "@/lib/skill-radar": skillRadar,
    "@/lib/support-index.js": supportIndex,
    "@/lib/report-display": {},
    "@/lib/report-workspace": {},
    "@/lib/heatmap-cell.js": {},
    "@/lib/report-citations": {},
    "@/lib/source-label": sourceLabels,
    "@/lib/source-limits": {},
    "./IdentityName": { __esModule: true, default: ({ name }) => name },
    "./SupportMeasureDetails": {},
    "./SourceIdentity": {},
    "./ReportNarrative": {},
    "./EvidenceSnippet": {},
    "@/lib/enterprise-pair-screening": pairScreening,
    "./CandidatePairComparison.module.css": { __esModule: true, default: { screening: "screening", differenceCount: "differenceCount" } },
  });
  const draw = () => {
    cursor = 0;
    return Pair({ candidates, workbench: true, busy: false, onOpen: assert.fail });
  };
  const tableOf = tree => find(tree, node => node.type?.name === "ScreeningTable");
  const filterButton = tree => find(tableOf(tree).type(tableOf(tree).props),
    node => node.type === "button" && node.props.className === "differenceCount");
  const cell = (tree, side) => find(tableOf(tree).type(tableOf(tree).props),
    node => node.type === "button" && node.props.className === "pair-judgment"
      && node.props["data-pair-requirement"] === "req" && node.props["data-pair-side"] === side);

  const screening = draw();
  assert.equal(screening.props["data-pair-view"], "screening");
  assert.equal(filterButton(screening).props["aria-pressed"], false);
  filterButton(screening).props.onClick();

  const filtered = draw();
  assert.equal(filterButton(filtered).props["aria-pressed"], true, "筛选在同一次对照内保持");
  assert.equal(cell(filtered, 1).props["data-status"], "gap");
  cell(filtered, 1).props.onClick();

  const verification = draw();
  assert.equal(verification.props["data-pair-view"], "verification");
  const requirements = find(verification, node => node.props?.["aria-label"] === "双人共同岗位要求");
  assert.equal(find(requirements, node => node.type === "button" && node.props["aria-pressed"] === true).props.children, "FastAPI");
  const source = find(verification, node => node.props?.className === "pair-source-column" && node.props["data-selected"] === true);
  assert.equal(source.props.children.props.candidate, candidates[1]);

  const stage = find(verification, node => node.type?.name === "PairReadingSwitch");
  const back = find(stage.type(stage.props), node => node.type === "button" && node.props.children === "HR 初筛");
  back.props.onClick();

  const restored = draw();
  assert.equal(restored.props["data-pair-view"], "screening");
  assert.equal(filterButton(restored).props["aria-pressed"], true, "返回初筛后筛选未被重置");
  assert.ok(cell(restored, 1), "原候选人与原要求仍可定位");
});

test("difference filter drops pending rows while the all view and counts keep them", () => {
  const axes = [axis("r1", "接口实现"), axis("r2", "业务测试"), axis("r3", "SQL持久化"), axis("r4", "日志排查")];
  const a = new Map([
    ["r1", judged("supported", "有证据支持")],
    ["r2", judged("partial", "部分支持")],
    ["r3", judged("supported", "有证据支持")],
    ["r4", judged("gap", "未找到支持依据")],
  ]);
  const b = new Map([
    ["r1", judged("gap", "未找到支持依据")],
    ["r2", judged("claimed_only", "仅简历声明")],
    ["r4", judged("gap", "未找到支持依据")],
  ]);
  const rows = pairScreening.pairScreeningRows(axes, [a, b]);
  const all = pairScreening.pairScreeningView(rows);
  assert.deepEqual([all.different, all.pending, all.same, all.total], [2, 1, 1, 4]);
  assert.deepEqual(all.rows.map(row => row.number), ["01", "02", "03", "04"]);
  assert.deepEqual(all.rows.map(row => row.differs), [true, true, false, false]);
  const filtered = pairScreening.pairScreeningView(rows, "differences");
  assert.deepEqual(filtered.rows.map(row => row.number), ["01", "02"]);
  assert.deepEqual(filtered.rows.map(row => row.pending), [false, false]);
  assert.deepEqual([filtered.different, filtered.pending, filtered.same, filtered.total], [2, 1, 1, 4]);
});

test("screening styles target the restored table markup and the landing page keeps a visible enterprise entry", () => {
  const moduleCss = readFileSync(new URL("../src/components/CandidatePairComparison.module.css", import.meta.url), "utf8");
  assert.doesNotMatch(moduleCss, /\.screening\s+\.table\b/);
  assert.doesNotMatch(moduleCss, /\.screening\s+\.requirement\b/);
  assert.doesNotMatch(moduleCss, /\.screening\s+\.judgment\b/);
  assert.match(moduleCss, /\.screening table\b/);
  assert.match(moduleCss, /\.screening table tbody th\b/);
  assert.match(moduleCss, /\.screening table button:global\(\.pair-judgment\)/);
  assert.match(moduleCss, /border-radius:\s*0/);

  const page = readFileSync(new URL("../src/app/page.tsx", import.meta.url), "utf8");
  assert.match(page, /企业入口/);
  assert.match(page, /href="\/jobs\/manage"/);
  const homeCss = readFileSync(new URL("../src/app/Home.module.css", import.meta.url), "utf8");
  assert.match(homeCss, /\.enterpriseEntry\s*\{[^}]*border:/);
});
