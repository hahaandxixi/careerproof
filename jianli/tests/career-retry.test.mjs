import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { careerComparisonText, careerPlanRecommendations, careerPlanConfigurationBlocked, careerPlanDisplayIdentity, careerPlanFailureMessage, careerRequirementRows, careerMissingRequirementLabel, visibleCareerChanges } from "../src/lib/career-plan-display.ts";
import { resolveInitialMaterialSelection } from "../src/lib/recommendation-selection.ts";
import { sourceRelativePath } from "../src/lib/source-label.ts";
import * as demoDisplay from "../src/lib/demo-display-identity.js";
import { verdictLabel } from "../src/lib/verdict-display.js";
const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const jsx = require("react/jsx-runtime");

test("career requirements show group headings only when both groups have rows", () => {
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const modules = {
    react: React, "react/jsx-runtime": jsx,
    "@/lib/career-plan-display": { careerMissingRequirementLabel, careerRequirementRows },
    "@/lib/verdict-display.js": { verdictLabel },
  };
  const source = readFileSync(new URL("../src/components/CareerRequirementsComparison.tsx", import.meta.url), "utf8");
  const mod = { exports: {} };
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  new Function("require", "module", "exports", code)(id => modules[id], mod, mod.exports);
  const shared = { skill: "Python", text: "Read Python code", weight: 1, isRequired: true, ruleVerdict: "supported" };
  const separate = { ...shared, skill: "SQL", text: "Read SQL queries" };
  const job = (jobId, requirements) => ({ jobId, jobTitle: jobId, requirementCount: requirements.length, requirements });
  const render = jobs => renderToStaticMarkup(React.createElement(mod.exports.default, { jobs }));
  for (const rows of [[shared, shared], [shared, separate]]) {
    const html = render([job("a", [rows[0]]), job("b", [rows[1]])]);
    assert.doesNotMatch(html, /scope="rowgroup"/);
    assert.match(html, /scope="row">Python/);
  }
  const mixed = render([job("a", [shared, separate]), job("b", [shared])]);
  assert.match(mixed, /scope="rowgroup"[^>]*>各岗位明细/);
  assert.match(mixed, /scope="rowgroup"[^>]*>相同要求与判断/);
  assert.match(mixed, /明细未列/);
  assert.match(mixed, /aria-expanded="false"/);
});

// Execute the real component with deterministic hooks and synthetic APIs.
// This tests state transitions, not browser rendering or a real model request.
function fixture({ failMaterials = false, generationResult = null, historyResult = null, failHistory = false, query = "", hash = "", workbenchOrigin = "", jobsContext = "", browser = true, createCareerPlanAsync, readCareerPlan, getAnalysisTask, initialResumeVersionId = "", initialProjectVersionIds = [], workbenchSelection = {resumeVersionId:"",projectVersionIds:[]}, fileReturn = {}, getElementById = () => null } = {}) {
  const cells = [], effects = [], dependencies = [], cleanups = [];
  const requestedPlanIds = [], historyWrites = [];
  let streamTask = null;
  let location = new URL(`/recommendations${query}${hash}`, "http://localhost");
  const history = {
    state: { __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: ["recommendations"], workspacePlanFocus: true },
    replaceState(state, _unused, href = location.href) {
      this.state = state;
      location = new URL(href, location);
      historyWrites.push(location.href);
    },
  };
  let cursor = 0, effectCursor = 0, createCalls = 0, listCalls = 0, historyCalls = 0;
  const same = (a,b) => a && a.length === b.length && a.every((v,i) => Object.is(v,b[i]));
  const hooks = {
    useState(initial) { const i = cursor++; if (!(i in cells)) cells[i] = initial; return [cells[i], value => {cells[i] = typeof value === "function" ? value(cells[i]) : value;}]; },
    useMemo: compute => compute(),
    useRef(initial) {const i=cursor++; return cells[i]??=( {current:initial});},
    useEffect(callback, deps) {
      const i = effectCursor++;
      if (same(dependencies[i], deps)) return;
      dependencies[i] = deps;
      effects.push(() => {
        cleanups[i]?.();
        cleanups[i] = callback();
      });
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const api = {
    createCareerPlanAsync,
    getAnalysisTask,
    async listResumes(){listCalls++;if(failMaterials)throw Error("synthetic list unavailable");return [{versions:[{id:"resume-v2",status:"completed"}]}];},
    async listProjects(){return [{versions:[{id:"project-v3",status:"completed"}]}];},
    async createCareerPlan(){createCalls++;if(generationResult)return generationResult;throw Error("synthetic generation unavailable");},
    async latestCareerPlan(){historyCalls++;if(failHistory)throw Error("synthetic history unavailable");return typeof historyResult === "function" ? historyResult() : historyResult;},
    async getCareerPlan(id){historyCalls++;requestedPlanIds.push(id);return readCareerPlan ? readCareerPlan(id) : historyResult;},
  };
  const picker = name => Object.assign(()=>null,{testName:name});
  const ResumePicker=picker("resume"),ProjectPicker=picker("project"),ErrorNotice=picker("error");
  const modules = {
    "react": hooks, "react/jsx-runtime":jsx,"next/link":{default:picker("link"),__esModule:true},
    // Replacing an existing Next history entry for an inline citation changes
    // location but does not navigate to a new route or update useSearchParams.
    "next/navigation":{useSearchParams:()=>new URLSearchParams(query)},
    "@/lib/api/client":{api,errorMessage:e=>e.message},
    "@/lib/api/domain":{CATEGORY_LABELS:{},EMPLOYMENT_LABELS:{}},
    "@/lib/hooks/useTaskStream":{useTaskStream:()=>({task:streamTask,error:"",connection:"idle",streamSupported:true,streamOpened:false,terminal:false,refresh(){}})},
    "@/lib/recommendation-selection":{resolveInitialMaterialSelection},
    "@/lib/career-plan-display":{careerComparisonText,careerPlanDisplayIdentity,careerPlanRecommendations,visibleCareerChanges,careerPlanConfigurationBlocked,careerPlanFailureMessage},
    "@/lib/demo-display-identity.js":demoDisplay,
    "@/lib/source-label":{sourceRelativePath},
    "@/lib/applicant-workbench":{workbenchMaterials:()=>workbenchSelection},
    "./RecommendationResults.module.css":{__esModule:true,default:{}},
    "./RecommendationResults":{__esModule:true,default:picker("results")},
    "./WorkbenchTabs":{useRecommendationFileReturn:()=>fileReturn},
    "./EvidenceSnippet":{__esModule:true,default:picker("snippet")},
    "./ProjectFileReader":{__esModule:true,default:picker("file")},
    "./CareerRequirementsComparison":{default:picker("requirementsComparison"),__esModule:true},
    "./AccessGate":{ErrorNotice},"./AuthProvider":{useAuth:()=>({user:{id:"student-1"}})},
    "./ProjectVersionPicker":{default:ProjectPicker,__esModule:true},"./ResumeVersionPicker":{default:ResumePicker,__esModule:true},
  };
  const citations = { exports: {} };
  const citationCode = transform(readFileSync(new URL("../src/components/RecommendationCitations.tsx", import.meta.url),"utf8"),
    {transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code;
  new Function("require","module","exports",citationCode)(id => modules[id],citations,citations.exports);
  modules["./RecommendationCitations"] = citations.exports;
  const code=transform(readFileSync(new URL("../src/components/CareerRecommendations.tsx",import.meta.url),"utf8"),{transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code;
  const browserLocation = { get search() { return location.search; }, get hash() { return location.hash; } };
  const window = browser ? { location: browserLocation, history, scrollY: 0, scrollTo({ top }) { this.scrollY = top; },
    addEventListener(){}, removeEventListener(){} } : undefined;
  const mod={exports:{}};new Function("require","module","exports","location","document","window","history","setInterval","clearInterval",code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports,window?.location,{getElementById},window,window?.history,()=>1,()=>{});
  const render=()=>{cursor=effectCursor=0;return mod.exports.default({}).type({initialResumeVersionId,initialProjectVersionIds,workbenchOrigin,jobsContext});};
  const settle=async()=>{while(effects.length)effects.shift()();for(let i=0;i<8;i++)await Promise.resolve();};
  // The row component owns job links and comparison. Run the workspace's
  // real citation callback in its row slot, without initiating report reads.
  const children = node => node.type?.testName === "results"
    ? node.props.plan.recommendations.map(job => jsx.jsx("article", {
      id: "plan-job-" + job.jobId, children: [node.props.planLead(job), node.props.planCitations(job)],
    }, job.jobId)) : node.props?.children;
  const nodes = node => !node || typeof node !== "object" ? [] : [node, ...[children(node)].flat(Infinity).flatMap(nodes)];
  const visibleNodes = node => !node || typeof node !== "object" || node.props?.hidden ? [] : [node, ...[children(node)].flat(Infinity).flatMap(visibleNodes)];
  const get=(tree,type)=>{const n=nodes(tree).find(n=>n.type===type);assert.ok(n, String(type.testName||type));return n;};
  return {render,workspaceKey:()=>mod.exports.default({}).key,settle,get,ResumePicker,ProjectPicker,ErrorNotice,nodes,visibleNodes,requestedPlanIds,history,historyWrites,window,
    setStreamTask: task => { streamTask = task; }, calls:()=>({createCalls,listCalls,historyCalls})};
}

function planProps(f) {
  return f.nodes(f.render()).find(node => node.type?.testName === "results")?.props;
}

function selectedMaterials(f) {
  const tree = f.render();
  return {
    resumeVersionId: f.get(tree, f.ResumePicker).props.selectedId,
    projectVersionIds: f.get(tree, f.ProjectPicker).props.selectedIds,
  };
}

function renderedRows(rows) {
  return JSON.stringify(rows, (key, value) => key === "plan" ? undefined : value);
}
async function submitCareerPlan(f) {
  f.render(); await f.settle();
  f.get(f.render(), f.ResumePicker).props.onChange("resume-v2");
  f.get(f.render(), "input").props.onChange({ target: { checked: true } });
  await f.get(f.render(), "form").props.onSubmit({ preventDefault() {} });
  f.render(); await f.settle();
}

function planResult(planId, primaryDirection = planId) {
  return { planId, primaryDirection, materials: [], recommendations: [], changes: [] };
}

test("selecting materials after an unavailable plan clears consent without launching a match", async () => {
  for (const query of ["?returnPlan=old", "?returnTask=bad"]) {
    const workbenchOrigin = "/applications#workbench-recommendations";
    const f = fixture({ query, hash: "#plan-job-old", workbenchOrigin, jobsContext: "q=Python" });
    for (let i = 0; i < 4; i++) { f.render(); await f.settle(); }
    f.get(f.render(), f.ResumePicker).props.onChange("resume-v2");
    f.get(f.render(), "input").props.onChange({ target: { checked: true } });
    f.get(f.render(), f.ProjectPicker).props.onChange(["project-v3"]);
    assert.equal(f.get(f.render(), "input").props.checked, false);
    assert.equal(planProps(f), undefined);
    assert.deepEqual(selectedMaterials(f), { resumeVersionId: "resume-v2", projectVersionIds: ["project-v3"] });
    assert.equal(f.historyWrites.length, 0);
    assert.equal(f.history.state.workspacePlanFocus, true);
    assert.equal(f.calls().createCalls, 0);
  }
});

test("an unselected saved plan returns to available workbench materials or the picker without starting AI", async () => {
  for (const resumeVersionId of ["resume-v2", ""]) {
    const workbenchSelection = { resumeVersionId, projectVersionIds:["project-v3"] };
    const f = fixture({ historyResult: planResult("saved"), query: "?returnPlan=saved", workbenchSelection });
    for (let i = 0; i < 4; i++) { f.render(); await f.settle(); }
    f.nodes(f.render()).find(n => n.props?.children === "返回推荐岗位").props.onClick();
    assert.equal(planProps(f), undefined);
    assert.deepEqual(selectedMaterials(f), workbenchSelection);
    assert.equal(f.get(f.render(), "input").props.checked, false);
    const url = new URL(f.historyWrites.at(-1));
    assert.equal(url.searchParams.has("returnPlan"), false);
    assert.equal(f.calls().createCalls, 0);
  }
});

test("explicit history never applies a pending selection, even after opening a saved citation", async () => {
  const f = fixture({ historyResult: citationPlan("saved"), query: "?from=workbench", workbenchOrigin: "workbench" });
  f.render(); await f.settle();
  f.get(f.render(), f.ResumePicker).props.onChange("resume-v2");
  f.get(f.render(), f.ProjectPicker).props.onChange(["project-v3"]);
  const button = label => f.nodes(f.render()).find(n => n.type === "button" && n.props.children === label);
  f.window.scrollY = 16;
  button("查看上次保存的规划").props.onClick();
  f.render(); await f.settle();
  const citation = f.nodes(f.render()).find(n => n.props?.children?.[0] === "核对引用 ");
  citation.props.onClick({ button: 0, preventDefault() {}, currentTarget: { href: citation.props.href } });
  f.render(); await f.settle();
  assert.equal(f.window.location.hash, "#plan-citation-J1-E1");
  button("返回推荐岗位").props.onClick();
  const focus = mock.fn();
  button("查看上次保存的规划").props.ref.current = { focus };
  await f.settle();
  assert.equal(f.window.scrollY, 16);
  assert.equal(focus.mock.calls.length, 1);
  assert.equal(f.window.location.search, "?from=workbench");
  assert.equal(f.window.location.hash, "");
  assert.equal(f.get(f.render(), f.ResumePicker).props.selectedId, "resume-v2");
  assert.deepEqual(f.get(f.render(), f.ProjectPicker).props.selectedIds, ["project-v3"]);
  assert.ok(!f.nodes(f.render()).some(n => n.type?.testName === "results"));
  assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });
});

test("a direct completed task returns to material selection and drops the task handle", async () => {
  const workbenchSelection = { resumeVersionId: "resume-v2", projectVersionIds: ["project-v3"] };
  const f = fixture({ query: "?returnTask=" + returnId, getAnalysisTask: async () => finished,
    historyResult: planResult(null), workbenchSelection });
  for (let i = 0; i < 4; i++) { f.render(); await f.settle(); }
  f.nodes(f.render()).find(n => n.props?.children === "返回推荐岗位").props.onClick();
  assert.equal(planProps(f), undefined);
  assert.deepEqual(selectedMaterials(f), workbenchSelection);
  const url = new URL(f.historyWrites.at(-1));
  assert.deepEqual([...url.searchParams.entries()], [["resumeVersionId", "resume-v2"], ["projectVersionId", "project-v3"]]);
  assert.equal(url.hash, "");
  assert.deepEqual(f.requestedPlanIds, [returnId]);
  assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });
});

test("entry allows immediate selection without matching, displaying jobs or requesting a saved plan", async () => {
  const workbenchSelection = { resumeVersionId: "resume-v2", projectVersionIds: ["project-v3"] };
  for (const fromWorkbench of [true, false]) {
    const initial = fromWorkbench ? {} : { initialResumeVersionId: "resume-v2", initialProjectVersionIds: [] };
    const f = fixture({ workbenchSelection, ...initial });
    f.render(); await f.settle();
    const tree = f.render(), visible = f.visibleNodes(tree);
    assert.deepEqual(selectedMaterials(f), fromWorkbench ? workbenchSelection : { ...workbenchSelection, projectVersionIds: [] });
    assert.ok(visible.includes(f.get(tree, f.ResumePicker)) && visible.includes(f.get(tree, f.ProjectPicker)));
    assert.ok(!visible.some(n => n.props?.children === "更新推荐岗位" || n.type === "article"));
    assert.equal(f.get(tree, "input").props.checked, false);
    assert.equal(planProps(f), undefined);
    assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 0 });
  }
});

test("a ten-version swap requires fresh consent, and jobs only appear once the submitted task has a result", async () => {
  const projectVersionIds = Array.from({length: 10}, (_, i) => "p" + i);
  const workbenchSelection = { resumeVersionId: "resume-v2", projectVersionIds };
  const createCareerPlanAsync = mock.fn(async () => ({ taskId: returnId }));
  const f = fixture({ workbenchSelection, createCareerPlanAsync, historyResult: planningResult });
  const submit = () => f.get(f.render(), "form").props.onSubmit({ preventDefault() {} });
  const agree = () => f.get(f.render(), "input").props.onChange({target: {checked: true}});
  f.render(); await f.settle();
  agree();
  const changed = projectVersionIds.with(3, "another-version");
  f.get(f.render(), f.ProjectPicker).props.onChange(changed);
  assert.equal(f.get(f.render(), "input").props.checked, false);
  await submit();
  assert.equal(createCareerPlanAsync.mock.calls.length, 0);
  agree();
  assert.equal(createCareerPlanAsync.mock.calls.length, 0);
  await submit();
  f.render(); await f.settle();
  await submit();
  assert.equal(createCareerPlanAsync.mock.calls.length, 1);
  assert.deepEqual(createCareerPlanAsync.mock.calls[0].arguments[0], {
    resumeVersionId: "resume-v2", projectVersionIds: changed, limit: 10, externalAiConsent: true,
  });
  assert.equal(planProps(f), undefined);
  assert.deepEqual(f.requestedPlanIds, []);
  f.setStreamTask(finished);
  f.render(); await f.settle();
  assert.deepEqual(f.requestedPlanIds, [returnId]);
  assert.equal(planProps(f).plan.planId, "saved");
  assert.ok(!f.visibleNodes(f.render()).some(n => n.type === "form" || n.type === f.ProjectPicker));
  f.nodes(f.render()).find(n => n.props?.children === "返回推荐岗位").props.onClick();
  assert.equal(planProps(f), undefined);
  assert.deepEqual(selectedMaterials(f), { ...workbenchSelection, projectVersionIds: changed });
  assert.equal(f.get(f.render(), "input").props.checked, false);
  await submit();
  assert.equal(createCareerPlanAsync.mock.calls.length, 1);
});

test("saved history keeps its own materials and returns to the draft, opener, URL and scroll without consent", async () => {
  const workbenchSelection = { resumeVersionId: "resume-v2", projectVersionIds: ["project-v3"] };
  const historyResult = { ...citationPlan("saved"), materials: [
    { kind: "resume", id: "other-resume" }, { kind: "project", id: "fixed-version" },
  ] };
  const f = fixture({ historyResult, workbenchSelection, query: "?from=workbench" });
  f.render(); await f.settle();
  f.get(f.render(), f.ProjectPicker).props.onChange([]);
  f.get(f.render(), "input").props.onChange({target:{checked:true}});
  f.window.scrollY = 145;
  f.get(f.render(), "button").props.onClick();
  f.render(); await f.settle();
  f.render(); await f.settle();
  assert.deepEqual(planProps(f).plan.materials.map(m => m.id), ["other-resume", "fixed-version"]);
  assert.equal(f.window.scrollY, 0);
  assert.ok(!f.visibleNodes(f.render()).some(n => n.type === f.ProjectPicker || n.type === "form"));
  f.nodes(f.render()).find(n => n.props?.children === "返回推荐岗位").props.onClick();
  const focus = mock.fn();
  f.get(f.render(), "button").props.ref.current = { focus };
  await f.settle();
  assert.equal(focus.mock.calls.length, 1);
  assert.equal(f.window.scrollY, 145);
  assert.equal(f.window.location.search, "?from=workbench");
  assert.equal(f.get(f.render(), "input").props.checked, false);
  assert.deepEqual(selectedMaterials(f), { ...workbenchSelection, projectVersionIds: [] });
  assert.equal(planProps(f), undefined);
  assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });
});
test("retrying a failed history read returns to the editor and scroll position at retry time", async () => {
  const workbenchSelection = { resumeVersionId: "resume-v2", projectVersionIds: ["p1", "p2"] };
  const historyResult = mock.fn(() => planResult("saved"));
  historyResult.mock.mockImplementationOnce(() => { throw Error("synthetic history failure"); });
  const f = fixture({ workbenchSelection, historyResult });
  f.render(); await f.settle();
  f.get(f.render(), "button").props.onClick();
  f.render(); await f.settle();
  f.get(f.render(), f.ProjectPicker).props.onChange(["p1"]);
  f.window.scrollY = 350;
  f.get(f.render(), f.ErrorNotice).props.retry();
  f.render(); await f.settle();
  f.window.scrollY = 0;
  f.nodes(f.render()).find(n => n.props?.children === "返回推荐岗位").props.onClick();
  f.render(); await f.settle();
  assert.equal(planProps(f), undefined);
  assert.deepEqual(selectedMaterials(f).projectVersionIds, ["p1"]);
  assert.equal(f.window.scrollY, 350);
  assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 2 });
});

for (const order of ["SSE first", "task details first"]) {
  test(`async career completion reads its own result once (${order})`, async () => {
    const taskId = "accepted-task";
    const resultId = order === "SSE first" ? taskId : "explicit-result";
    const pending = Promise.withResolvers();
    const f = fixture({
      createCareerPlanAsync: async () => ({ taskId }),
      historyResult: planResult("previously-saved"),
      readCareerPlan: () => pending.promise,
    });
    await submitCareerPlan(f);
    const first = { id: taskId, status: "completed", ...(order === "task details first" ? { resultId } : {}) };
    f.setStreamTask(first);
    f.render(); await f.settle();
    assert.deepEqual(f.requestedPlanIds, [resultId]);
    assert.equal(f.calls().historyCalls, 1);
    assert.ok(!f.nodes(f.render()).some(n => n.props?.["data-plan-id"] === "previously-saved"));

    // Details add the ID to the SSE snapshot. When details arrive first, SSE preserves that ID.
    f.setStreamTask({ ...first, resultId, progress: 100 });
    f.render(); await f.settle();
    assert.deepEqual(f.requestedPlanIds, [resultId]);

    const current = order === "SSE first"
      ? { ...planResult(null, "本次规则候选"), aiFallbackUsed: true, aiStatus: "external_ai_disabled" }
      : planResult(resultId);
    pending.resolve(current);
    await f.settle();
    const nodes = f.nodes(f.render());
    assert.ok(nodes.some(n => n.type === "h2" && n.props.children === current.primaryDirection));
    assert.ok(nodes.some(n => n.type === "p" && n.props.children === (current.planId ? "本次规划" : "本次候选岗位（未保存）")));
    assert.ok(!nodes.some(n => n.props?.["data-plan-id"] === "previously-saved" || Object.hasOwn(n.props ?? {}, "data-career-task-progress")));
  });
}

test("an async career result read failure allows retry and history still uses latest on request", async () => {
  const f = fixture({
    createCareerPlanAsync: async () => ({ taskId: "accepted-task" }),
    historyResult: planResult("previously-saved"),
    readCareerPlan: async () => { throw Object.assign(Error("synthetic result unavailable"), { status: 404 }); },
  });
  await submitCareerPlan(f);
  f.setStreamTask({ id: "accepted-task", status: "completed" });
  f.render(); await f.settle();
  let tree = f.render();
  const notice = f.get(tree, f.ErrorNotice);
  assert.equal(notice.props.message, "synthetic result unavailable");
  assert.ok(!f.nodes(tree).some(n => n.props?.["data-plan-id"] === "previously-saved"));
  assert.deepEqual(f.requestedPlanIds, ["accepted-task"]);
  assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });

  notice.props.retry();
  tree = f.render();
  assert.equal(f.get(tree, f.ResumePicker).props.selectedId, "resume-v2");
  assert.equal(f.get(tree, "input").props.checked, true);
  assert.ok(!f.nodes(tree).some(n => n.type === f.ErrorNotice));
  f.get(tree, "button").props.onClick();
  f.render(); await f.settle();
  const nodes = f.nodes(f.render());
  assert.ok(nodes.some(n => n.props?.["data-plan-id"] === "previously-saved"));
  assert.ok(nodes.some(n => n.type === "p" && n.props.children === "上次保存的规划"));
  assert.deepEqual(f.requestedPlanIds, ["accepted-task"]);
  assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 2 });
});

test("a cancelled career result and stale task snapshots cannot overwrite a newer task", async () => {
  const pending = Promise.withResolvers();
  const taskIds = ["cancelled-task", "next-task"];
  const f = fixture({
    createCareerPlanAsync: async () => ({ taskId: taskIds.shift() }),
    readCareerPlan: id => id === "cancelled-task" ? pending.promise : planResult(id),
  });
  await submitCareerPlan(f);
  const cancelled = { id: "cancelled-task", status: "completed", resultId: "cancelled-task" };
  f.setStreamTask(cancelled);
  f.render(); await f.settle();
  assert.deepEqual(f.requestedPlanIds, ["cancelled-task"]);
  f.nodes(f.render()).find(n => n.type === "button" && n.props.children === "取消等待").props.onClick();
  f.render(); await f.settle();

  await submitCareerPlan(f);
  assert.deepEqual(f.requestedPlanIds, ["cancelled-task"]);
  f.setStreamTask({ id: "next-task", status: "completed", resultId: "next-task" });
  f.render(); await f.settle();
  pending.resolve(planResult("cancelled-task"));
  await f.settle();
  assert.deepEqual(f.requestedPlanIds, ["cancelled-task", "next-task"]);
  assert.deepEqual(f.nodes(f.render()).map(n => n.props?.["data-plan-id"]).filter(Boolean), ["next-task"]);
});

for (const status of [404, 405]) {
  test(`an unavailable async career endpoint (${status}) still uses synchronous generation`, async () => {
    const f = fixture({
      createCareerPlanAsync: async () => { throw Object.assign(Error("synthetic endpoint unavailable"), { status }); },
      generationResult: planResult("synchronous-plan"),
    });
    await submitCareerPlan(f);
    assert.ok(f.nodes(f.render()).some(n => n.props?.["data-plan-id"] === "synchronous-plan"));
    assert.deepEqual(f.calls(), { createCalls: 1, listCalls: 1, historyCalls: 0 });
  });
}

test("failed generation retry retains chosen versions and consent without automatically calling AI",async()=>{
 const f=fixture();let tree=f.render();await f.settle();tree=f.render();
 f.get(tree,f.ResumePicker).props.onChange("resume-v2");tree=f.render();
 f.get(tree,f.ProjectPicker).props.onChange(["project-v3"]);tree=f.render();
 f.get(tree,"input").props.onChange({target:{checked:true}});tree=f.render();
 await f.get(tree,"form").props.onSubmit({preventDefault(){}});tree=f.render();
 const notice=f.get(tree,f.ErrorNotice);assert.ok(notice.props.message.includes("unavailable"));notice.props.retry();tree=f.render();await f.settle();tree=f.render();
 assert.equal(f.get(tree,f.ResumePicker).props.selectedId,"resume-v2");
 assert.deepEqual(f.get(tree,f.ProjectPicker).props.selectedIds,["project-v3"]);
 assert.equal(f.get(tree,"input").props.checked,true);
 assert.deepEqual(f.calls(),{createCalls:1,listCalls:1,historyCalls:0});
});

test("material list failure retry really rereads the list",async()=>{
 const f=fixture({failMaterials:true});let tree=f.render();await f.settle();tree=f.render();
 f.get(tree,f.ErrorNotice).props.retry();tree=f.render();await f.settle();tree=f.render();
 assert.equal(f.calls().listCalls,2);assert.equal(f.calls().createCalls,0);
});

test("history retry is a read and does not reload material selection or create a plan",async()=>{
 const f=fixture({failHistory:true});let tree=f.render();await f.settle();tree=f.render();
 f.get(tree,f.ResumePicker).props.onChange("resume-v2");tree=f.render();
 f.nodes(tree).find(n=>n.type==="button"&&n.props.children==="查看上次保存的规划").props.onClick(); f.render(); await f.settle(); tree=f.render();
 f.get(tree,f.ErrorNotice).props.retry();f.render();await f.settle();tree=f.render();
 assert.equal(f.get(tree,f.ResumePicker).props.selectedId,"resume-v2");
 assert.deepEqual(f.calls(),{createCalls:0,listCalls:1,historyCalls:2});
});

test("the saved-plan action precedes material selection and opens history only on request",async()=>{
 const f=fixture({historyResult:{planId:"saved",materials:[],recommendations:[],changes:[],summary:"已保存的推荐依据"}});
 f.render();await f.settle();let tree=f.render();
 const visible=f.visibleNodes(tree);
 const historyButton=f.get(tree,"button");
 assert.equal(historyButton.props.children,"查看上次保存的规划");
 assert.ok(visible.indexOf(f.get(tree,"h1"))<visible.indexOf(historyButton));
 assert.ok(visible.indexOf(historyButton)<visible.indexOf(f.get(tree,f.ResumePicker)));
 assert.equal(f.nodes(tree).find(n=>n.props?.id==="career-material-form").props.hidden,false);
 assert.equal(f.calls().historyCalls,0);
 historyButton.props.onClick(); f.render(); await f.settle(); tree=f.render();
 const nodes=f.nodes(tree);
 assert.ok(!f.visibleNodes(tree).some(n=>n.type==="button"&&n.props.children==="查看上次保存的规划"));
 assert.ok(nodes.findIndex(n=>n.type==="form")<nodes.findIndex(n=>n.props?.["data-plan-id"]==="saved"));
 assert.equal(nodes.find(n=>n.props?.id==="career-material-form").props.hidden,true);
 nodes.find(n=>n.type==="button"&&n.props.children==="返回推荐岗位").props.onClick();
 tree=f.render();
 assert.equal(f.nodes(tree).find(n=>n.props?.id==="career-material-form").props.hidden,false);
 assert.deepEqual(f.calls(),{createCalls:0,listCalls:1,historyCalls:1});
});

test("a disabled AI result blocks repeated generation even after material selection changes",async()=>{
 const f=fixture({generationResult:{aiPlan:null,aiStatus:"external_ai_disabled",aiFallbackUsed:true,planId:null,materials:[],recommendations:[],changes:[],summary:"合成规则候选"}});
 let tree=f.render();await f.settle();tree=f.render();
 f.get(tree,f.ResumePicker).props.onChange("resume-v2");tree=f.render();
 f.get(tree,"input").props.onChange({target:{checked:true}});tree=f.render();
 await f.get(tree,"form").props.onSubmit({preventDefault(){}});tree=f.render();
 const button=f.nodes(tree).find(n=>n.type==="button"&&n.props.children==="当前 AI 配置不可用");
 assert.ok(button?.props.disabled);
 assert.ok(f.visibleNodes(tree).some(n=>n.type==="p"&&n.props.children===careerPlanFailureMessage("external_ai_disabled")));
 f.get(tree,f.ResumePicker).props.onChange("resume-v3");tree=f.render();
 await f.get(tree,"form").props.onSubmit({preventDefault(){}});
 assert.equal(f.calls().createCalls,1,"changing material does not repair environment configuration");
});

test("a successful new plan replaces an earlier history-read error",async()=>{
 const f=fixture({failHistory:true,generationResult:{planId:"new",materials:[],recommendations:[],changes:[],summary:"新规划"}});
 f.render();await f.settle();let tree=f.render();
 f.nodes(tree).find(n=>n.type==="button"&&n.props.children==="查看上次保存的规划").props.onClick(); f.render(); await f.settle(); tree=f.render();
 assert.ok(f.get(tree,f.ErrorNotice));
 f.get(tree,f.ResumePicker).props.onChange("resume-v2");tree=f.render();
 f.get(tree,"input").props.onChange({target:{checked:true}});tree=f.render();
 await f.get(tree,"form").props.onSubmit({preventDefault(){}});tree=f.render();
 assert.ok(f.nodes(tree).some(n=>n.props?.["data-plan-id"]==="new"));
 assert.ok(!f.nodes(tree).some(n=>n.type===f.ErrorNotice));
});

test("recommendation evidence removes only the associated frozen project prefix", async()=>{
 const recommendation={jobId:"job",jobTitle:"岗位",companyName:"企业",gaps:[],matchedSkills:[],evidence:[
  {filePath:"saved-version/src/module.py",projectVersionId:"saved-version",lineStart:2,lineEnd:4,citationId:"J1-E1"},
  {filePath:"unrelated/src/module.py",projectVersionId:"unrelated",lineStart:1,lineEnd:2,citationId:"J1-E2"},
  {filePath:"archive/saved-version/src/module.py",projectVersionId:"saved-version",lineStart:5,lineEnd:6,citationId:"J1-E3"}
 ]};
 const saved={planId:"saved",materials:[{kind:"project",id:"saved-version",title:"项目",versionNumber:2}],recommendations:[recommendation],changes:[],summary:"已保存"};
 const ordinary=fixture({historyResult:saved,query:"?returnPlan=saved"});
 ordinary.render();await ordinary.settle();ordinary.render();await ordinary.settle();
 assert.ok(!ordinary.nodes(ordinary.render()).some(n=>String(n.props?.id).startsWith("plan-citation-")));
 for (const [citation,path] of [["J1-E1","src/module.py"],["J1-E2",null],["J1-E3","archive/saved-version/src/module.py"]]) {
   const f=fixture({historyResult:saved,query:"?returnPlan=saved",hash:`#plan-citation-${citation}`});
   for (let i=0;i<4;i++) { f.render(); await f.settle(); }
   const nodes=f.nodes(f.render());
   const paths=nodes.filter(n=>n.type==="span"&&n.props.className==="break-all text-slate-600").map(n=>n.props.children[0]);
   assert.deepEqual(paths,path ? [path] : []);
   assert.ok(!renderedRows(nodes).includes("unrelated/src/module.py"));
   assert.ok(nodes.some(n=>n.props?.id===`plan-citation-${citation}`));
   assert.equal(planProps(f).planOrigin.planId, "saved");
   assert.deepEqual(planProps(f).plan.materials.map(m=>m.id), ["saved-version"]);
 }
});

test("an opened saved citation carries its workbench or discovery origin to the original file", async () => {
 const recommendation = { jobId: "job", jobTitle: "岗位", companyName: "企业", gaps: [], matchedSkills: [],
   evidence: [{ citationId: "J1-E1", filePath: "src/module.py", projectVersionId: "fixed-version", projectFileId: "fixed-file", lineStart: 2, lineEnd: 4 }] };
 const historyResult = { planId: "saved", materials: [{kind:"project", id:"fixed-version", title:"项目"}], recommendations: [recommendation], changes: [], summary: "已保存" };
 for (const workbenchOrigin of ["", "workbench", "/applications?q=SQL&view=action&page=2#workspace-career-plan"]) {
   const f = fixture({ historyResult, query: "?returnPlan=saved", hash: "#plan-citation-J1-E1",
     workbenchOrigin, jobsContext: workbenchOrigin ? "" : "q=Python" });
   for (let index = 0; index < 4; index++) { f.render(); await f.settle(); }
   const link = f.nodes(f.render()).find(n => n.props?.children === "打开原始文件并定位行号");
   const url = new URL(link.props.href, "http://localhost");
   assert.equal(url.pathname, "/materials/project/fixed-version");
   assert.equal(url.searchParams.get("planCitation"), "J1-E1");
   assert.equal(url.searchParams.get("planId"), "saved");
   assert.equal(url.searchParams.get("fileId"), "fixed-file");
   assert.equal(url.searchParams.get("recommendationFrom"), workbenchOrigin || null);
   assert.equal(url.searchParams.get("jobsContext"), workbenchOrigin ? null : "q=Python");
 }
});

function citationPlan(planId) {
 return {
   planId, previousPlanId: "previous", materials: [{kind:"project", id:"fixed-version", title:"项目"}], aiFallbackUsed: true, aiStatus: "saved_plan_needs_recheck",
   recommendations: [{ jobId: "job1", jobTitle: "岗位", matchedSkills: [], evidence: [
     { citationId: "J1-E1", filePath: "src/module.py", projectVersionId: "fixed-version", projectFileId: "fixed-file", lineStart: 2, lineEnd: 4 },
   ] }],
   changes: [{ jobId: "job1", jobTitle: "岗位", evidenceIds: ["J1-E1"] }],
   aiValidationIssues: [{ reason: "合成校验记录", rejectedClaim: "合成说明", citationIds: ["J1-E1"] }],
 };
}

test("both saved file links restore the exact citation and original draft, editor and focus", async () => {
  const historyResult = citationPlan("saved");
  const workbenchSelection = { resumeVersionId: "resume-v2", projectVersionIds: ["project-v3"] };
  const query = "?from=workbench";
  const workbenchOrigin = "workbench";
  const picker = { open: true };
  const focus = mock.fn(), scrollIntoView = mock.fn();
  const getElementById = id => id === "career-material-form" ? { querySelectorAll: () => [picker] }
    : id === "plan-citation-J1-E1" ? { focus, scrollIntoView, closest: () => null } : null;
  let incoming;
  const remember = value => { incoming = value; };
  const button = (f, root, text) => f.nodes(root).find(n => n.type === "button" && n.props.children === text).props;
  let f = fixture({ historyResult, workbenchSelection, query, workbenchOrigin, getElementById, fileReturn: { remember } });
  f.render(); await f.settle();
  f.get(f.render(), f.ProjectPicker).props.onChange([]);
  const originalUrl = f.window.location.search;
  f.get(f.render(), "input").props.onChange({target:{checked:true}});
  f.window.scrollY = 390;
  button(f, f.render(), "查看上次保存的规划").onClick();
  f.render(); await f.settle();
  for (const step of ["direct", "expanded"]) {
    const file = f.nodes(f.render()).find(n => step === "direct" ? n.props?.className === "career-citation-link"
      : n.props?.children === "打开原始文件并定位行号");
    assert.equal(incoming, undefined);
    file.props.onNavigate();
    assert.ok(!Object.hasOwn(incoming, "response"));
    assert.ok(!Object.hasOwn(incoming, "applied"));
    assert.equal(incoming.jobId, "job1");
    assert.equal(incoming.projectPath, "/materials/project/fixed-version");
    assert.deepEqual(incoming.draft, { ...workbenchSelection, projectVersionIds: [] });
    assert.ok(!Object.hasOwn(incoming, "externalAiConsent"));
    assert.equal(f.history.state.workspacePlanFocus, true);
    const back = new URL(f.historyWrites.at(-1));
    assert.equal(back.searchParams.get("returnPlan"), "saved");
    assert.equal(back.hash, "#plan-citation-J1-E1");
    assert.doesNotMatch(back.href, /custom|project-v3/);
    picker.open = false;
    f = fixture({ historyResult, workbenchSelection, workbenchOrigin, getElementById, fileReturn: { incoming, remember },
      query: step === "direct" ? back.search : "?from=workbench&returnPlan=saved", hash: back.hash });
    incoming = undefined;
    for (let i = 0; i < 6; i++) { f.render(); await f.settle(); }
    assert.deepEqual(f.requestedPlanIds, ["saved"]);
    assert.equal(planProps(f).planOrigin.planId, "saved");
    assert.deepEqual(planProps(f).plan.materials.map(m=>m.id), ["fixed-version"]);
    assert.equal(f.get(f.render(), "input").props.checked, false);
    assert.equal(focus.mock.calls.length, step === "direct" ? 1 : 2);
    assert.equal(scrollIntoView.mock.calls.length, focus.mock.calls.length);
    assert.ok(f.nodes(f.render()).some(n => n.props?.id === "plan-citation-J1-E1"));
  }
  button(f, f.render(), "返回推荐岗位").onClick();
  const opener = mock.fn();
  button(f, f.render(), "查看上次保存的规划").ref.current = { focus: opener };
  await f.settle();
  assert.equal(planProps(f), undefined);
  assert.deepEqual(selectedMaterials(f), { ...workbenchSelection, projectVersionIds: [] });
  assert.equal(picker.open, true);
  assert.equal(opener.mock.calls.length, 1);
  assert.equal(f.window.scrollY, 390);
  assert.equal(f.window.location.search, originalUrl);
  assert.equal(f.window.location.hash, "");
  assert.deepEqual(f.calls(), { listCalls: 1, historyCalls: 1, createCalls: 0 });
});

test("returning to a plan opened by ID restores only its open advice before focusing the cited lines", async () => {
  const base = citationPlan(previousId);
  base.recommendations[0].evidence[0].citationId = "J9-E1";
  const jobs = ["job1", "job2", "job3"];
  const saved = { ...base, aiStatus: "validated", aiModel: "fixture", aiFallbackUsed: false, aiValidationIssues: [],
    recommendations: jobs.map((jobId, i) => ({ ...base.recommendations[0], jobId, evidence: i ? [] : base.recommendations[0].evidence })),
    aiPlan: { advice: jobs.map(jobId => ({ jobId, keyGap: "private advice", nextTask: "private steps" })) },
  };
  const query = "?returnPlan=" + previousId;
  const hash = "#plan-citation-J9-E1";
  const details = new Map(jobs.map(id => ["plan-job-" + id, { open: false }]));
  const opened = () => jobs.filter(id => details.get("plan-job-" + id).open);
  const focus = mock.fn(opened);
  const getElementById = id => id === "plan-citation-J9-E1" ? { focus, closest: () => null, scrollIntoView() {} }
    : details.has(id) ? { querySelector: selector => selector === "[data-plan-advice] details" ? details.get(id) : null } : null;
  let incoming;
  const origin = await openStoredPlan(saved, { getElementById, fileReturn: { remember: value => { incoming = value; } } });
  for (const id of ["job1", "job3"]) details.get("plan-job-" + id).open = true;
  origin.nodes(origin.render()).find(n => n.props?.className === "career-citation-link").props.onNavigate();
  assert.deepEqual(incoming.expandedAdvice, ["job1", "job3"]);
  assert.equal(incoming.opener, undefined);
  assert.equal(incoming.search, query);
  assert.equal(origin.window.location.hash, hash);
  assert.doesNotMatch(JSON.stringify(incoming), /private|module\.py/);
  for (const context of [incoming, { ...incoming, expandedAdvice: [] }, { ...incoming, planId: returnId },
    { ...incoming, jobId: "job2" }, { ...incoming, source: "different" }, undefined]) {
    for (const item of details.values()) item.open = false;
    focus.mock.resetCalls();
    const f = await openStoredPlan(saved, { query, hash, getElementById, fileReturn: { incoming: context } });
    assert.deepEqual(f.requestedPlanIds, [previousId]);
    assert.deepEqual(focus.mock.calls.map(call => call.result), [context === incoming ? ["job1", "job3"] : []]);
    assert.equal(f.calls().createCalls, 0);
  }
});

test("citation return keeps the nearby plan header intact without moving deep jobs or hiding the file location", async () => {
  const firstRow = { top: 140, bottom: 254 };
  for (const [height, sourceOffset, planBounds, expected] of [
    [900, 215, firstRow, "plan"], // first row with a long excerpt
    [900, 215, { top: -320, bottom: -206 }, "job"], // below an earlier row
    [900, 215, { top: 210, bottom: 260 }, "job"], // header already clear
    [462, 215, firstRow, "job"], // including the plan would clip the location
    [600, 416, firstRow, "job"], // exact fit with both scroll offsets
    [600, 417, firstRow, "citation"], // the job heading is too tall
  ]) {
    const actions = [];
    const header = {
      getBoundingClientRect: () => planBounds,
      scrollIntoView: options => actions.push(["plan", options]),
    };
    const card = {
      getBoundingClientRect: () => ({ top: 300 }),
      scrollIntoView: options => actions.push(["job", options]),
    };
    const citation = {
      focus: options => actions.push(["focus", options]),
      closest: selector => selector === 'article[id^="plan-job-"]' ? card : null,
      querySelector: selector => selector === "[data-citation-location]"
        ? { getBoundingClientRect: () => ({ bottom: 300 + sourceOffset }) } : null,
      getBoundingClientRect: () => ({ bottom: 1500 }),
      scrollIntoView: options => actions.push(["citation", options]),
    };
    const f = fixture({ historyResult: citationPlan("saved"), query: "?returnPlan=saved", hash: "#plan-citation-J1-E1",
      getElementById: id => id === "plan-citation-J1-E1" ? citation : null });
    f.window.innerHeight = height;
    f.window.getComputedStyle = element => element === card ? { scrollMarginTop: "96px" } : { scrollPaddingTop: "88px" };
    for (let i = 0; i < 5; i++) {
      const heading = f.nodes(f.render()).find(n => n.type === "h2" && n.props.ref);
      if (heading) heading.props.ref.current = { closest: selector => selector === "header" ? header : null };
      await f.settle();
    }
    const location = f.nodes(f.render()).find(n => n.props?.["data-citation-location"]);
    assert.equal(location.props.children.join(""), "src/module.py · 第 2–4 行");
    assert.deepEqual(actions, [["focus", { preventScroll: true }], [expected, { block: "start" }]]);
  }
});

test("a different saved plan, job or source never restores a prior draft, and removed versions require review", async () => {
  const workbenchSelection = { resumeVersionId: "resume-v2", projectVersionIds: ["project-v3"] };
  const initial = {
    planId: "saved", citationId: "J1-E1", jobId: "job1", source: JSON.stringify(["fixed-version", "fixed-file", 2, 4]),
    opener: { url: "?from=workbench", y: 148 }, draft: { ...workbenchSelection, projectVersionIds: [] },
  };
  for (const change of [{ planId: "old" }, { jobId: "other" }, { citationId: "other" }, { source: "different lines" },
    { draft: { resumeVersionId: "resume-v2", projectVersionIds: ["deleted"] } }]) {
    const f = fixture({ historyResult: citationPlan("saved"), query: "?returnPlan=saved", hash: "#plan-citation-J1-E1",
      fileReturn: { incoming: { ...initial, ...change } }, workbenchSelection });
    for (let i = 0; i < 5; i++) { f.render(); await f.settle(); }
    assert.equal(planProps(f).planOrigin.planId, "saved");
    f.nodes(f.render()).find(n => n.props?.children === "返回推荐岗位").props.onClick();
    const nodes = f.nodes(f.render());
    assert.equal(planProps(f), undefined);
    if (change.draft) {
      assert.ok(nodes.some(n => n.props?.role === "alert" && n.props.children.includes("版本不可用")));
      assert.deepEqual(selectedMaterials(f).projectVersionIds, []);
    } else assert.deepEqual(selectedMaterials(f), workbenchSelection);
  }
});

test("a saved citation outside the plan project list never exposes paths, contents or a file action", async () => {
  for (const materials of [[], [{kind:"project", id:"other", title:"工具"}], [{kind:"resume", id:"fixed-version", title:"履历"}]]) {
    const historyResult = { ...citationPlan("saved"), materials };
    const evidence = historyResult.recommendations[0].evidence[0];
    Object.assign(evidence, { snippet: "private text", filePath: "foreign/secret.py" });
    const f = fixture({ historyResult, query: "?returnPlan=saved", hash: "#plan-citation-J1-E1" });
    for (let i = 0; i < 4; i++) { f.render(); await f.settle(); }
    const rows = f.nodes(f.render());
    assert.ok(rows.some(n => n.props?.id === "plan-citation-J1-E1"));
    assert.doesNotMatch(renderedRows(rows), /secret.py|private text|打开原始文件|fixed-file/);
    assert.ok(!rows.some(n => n.type?.testName === "snippet"));
  }
});

const returnId = "70000000-0000-4000-9000-000000000123";
const finished = { id: returnId, resultId: returnId, status: "completed", taskType: "career_plan", reportId: null };

test("switching result handles resets the workspace, while a fragment or job filter leaves it mounted", () => {
  const key = query => fixture({query}).workspaceKey();
  const origin = "?returnTask=" + returnId;
  assert.equal(key(origin), key(origin + "&jobsContext=q%3DSQL#plan-citation-J1-E1"));
  assert.notEqual(key(origin), key("?returnTask=70000000-0000-4000-9000-000000000999"));
  assert.notEqual(key(origin), key("?returnPlan=" + returnId));
  assert.notEqual(key(origin), key(""));
  assert.notEqual(key(origin), key(origin + "&returnTask=" + returnId));
});

test("file-only references from older temporary results keep the task without an empty anchor", async () => {
  const historyResult = citationPlan(null);
  delete historyResult.recommendations[0].evidence[0].citationId;
  const f = fixture({historyResult, createCareerPlanAsync: async () => ({ taskId: returnId })});
  await submitCareerPlan(f);
  f.setStreamTask(finished);
  f.render(); await f.settle();
  f.nodes(f.render()).find(n => n.props?.className === "career-citation-link").props.onNavigate();
  assert.deepEqual(f.historyWrites, [`http://localhost/recommendations?returnTask=${returnId}`]);
});

test("a temporary asynchronous result survives opening a file without claiming it was saved", async () => {
  const f = fixture({
    query: "?from=workbench", workbenchOrigin: "workbench", jobsContext: "q=Python",
    createCareerPlanAsync: async () => ({ taskId: returnId }),
    historyResult: citationPlan(null),
  });
  await submitCareerPlan(f);
  f.setStreamTask({ id: returnId, status: "completed" });
  f.render(); await f.settle();
  const rows = f.nodes(f.render());
  const file = rows.find(n => n.props?.className === "career-citation-link");
  const url = new URL(file.props.href, "http://localhost");
  assert.equal(url.searchParams.get("returnTask"), returnId);
  assert.equal(url.searchParams.get("planId"), null);
  assert.equal(url.searchParams.get("planCitation"), "J1-E1");
  assert.equal(url.searchParams.get("recommendationFrom"), "workbench");
  assert.equal(url.searchParams.get("jobsContext"), "q=Python");
  assert.equal(rows.find(n => n.props?.children?.[0] === "核对引用 ").props.href,
    `?from=workbench&returnTask=${returnId}#plan-citation-J1-E1`);
  file.props.onNavigate();
  assert.deepEqual(f.historyWrites, [`http://localhost/recommendations?from=workbench&returnTask=${returnId}#plan-citation-J1-E1`]);
});

test("returning to a job restores only available result versions when initial page props are stale", async () => {
  for (const missing of [false, true]) {
    const historyResult = {...citationPlan(null), materials: [
      {kind:"resume",id:"resume-v2",title:"简历"},
      {kind:"project",id:missing ? "archived" : "project-v3",title:"管道"},
    ]};
    const f = fixture({query:`?returnTask=${returnId}&resumeVersionId=resume-v2&projectVersionId=project-v3`,
      hash:"#plan-job-job1", getAnalysisTask:async()=>finished, historyResult});
    for(let i=0;i<5;i++){f.render();await f.settle();}
    f.nodes(f.render()).find(n=>n.props?.children==="返回推荐岗位").props.onClick();
    const rows = f.visibleNodes(f.render());
    assert.equal(rows.find(n=>n.type===f.ResumePicker).props.selectedId,"resume-v2");
    assert.deepEqual(rows.find(n=>n.type===f.ProjectPicker).props.selectedIds,missing?[]:["project-v3"]);
    assert.equal(rows.some(n=>n.props?.role==="alert"&&String(n.props.children).includes("版本不可用")),missing);
    assert.equal(rows.find(n=>n.type==="input"&&n.props.type==="checkbox").props.checked,false);
    assert.equal(f.calls().createCalls,0);
  }
});

test("job navigation keeps the returned materials and job, without borrowing a stale form selection", async () => {
  for (const planId of [null, "saved"]) {
    const historyResult = {...citationPlan(planId), materials: [{kind:"project",id:"project-v3",title:"管道"}]};
    const f = fixture({query:"?returnPlan=stale", workbenchOrigin:"workbench", jobsContext:"q=Python",
      historyResult, createCareerPlanAsync: async () => ({ taskId: returnId })});
    for(let i=0;i<3;i++){f.render();await f.settle();}
    await submitCareerPlan(f);
    f.setStreamTask(finished);
    f.render(); await f.settle();
    const { planOrigin, plan } = planProps(f);
    assert.deepEqual(plan.materials.map(m => m.id), ["project-v3"]);
    assert.equal(plan.recommendations[0].jobId, "job1");
    assert.equal(planOrigin.planId, planId ?? undefined);
    assert.equal(planOrigin.taskId, planId ? undefined : returnId);
    assert.equal(planOrigin.workbenchOrigin, "workbench");
    assert.equal(planOrigin.jobsContext, "q=Python");
  }
});

test("task returns verify the exact completed result and keep saved and temporary citations separate", async () => {
  for (const planId of [null, returnId]) {
    const task = mock.fn(async () => finished);
    const f = fixture({ query: `?returnTask=${returnId}`, hash: "#plan-citation-J1-E1",
      getAnalysisTask: task, historyResult: citationPlan(planId) });
    for (let i = 0; i < 4; i++) { f.render(); await f.settle(); }
    const nodes = f.nodes(f.render());
    assert.equal(task.mock.calls.length, 1);
    assert.deepEqual(task.mock.calls[0].arguments, [returnId]);
    assert.deepEqual(f.requestedPlanIds, [returnId]);
    assert.deepEqual(f.calls(), {createCalls:0,listCalls:1,historyCalls:1});
    assert.ok(nodes.some(n => n.props?.children === (planId ? "已保存的规划" : "本次候选岗位（未保存）")));
    assert.ok(nodes.some(n => n.props?.id === "plan-citation-J1-E1"));
    const link = nodes.find(n => n.props?.children?.[0] === "核对引用 ");
    assert.equal(link.props.href, `?${planId ? "returnPlan" : "returnTask"}=${returnId}#plan-citation-J1-E1`);
  }
});

test("invalid or ambiguous task returns never select a different saved result", async () => {
  const path = "?returnTask=" + returnId;
  for (const [query,task,result,reads] of [
    ["?returnTask=latest", finished, citationPlan(null), 0],
    [path + "&returnPlan=saved", finished, citationPlan(null), 0],
    [path + "&returnTask=" + returnId, finished, citationPlan(null), 0],
    [path, {...finished, status:"running"}, citationPlan(null), 1],
    [path, {...finished, taskType:"job_match"}, citationPlan(null), 1],
    [path, {...finished, reportId:"report"}, citationPlan(null), 1],
    [path, {...finished, resultId:"different"}, citationPlan(null), 1],
    [path, {...finished, id:"different"}, citationPlan(null), 1],
    [path, null, citationPlan(null), 1],
    [path, finished, citationPlan("different"), 2],
  ]) {
    const getAnalysisTask = mock.fn(async () => { if (!task) throw Error("404"); return task; });
    const f = fixture({query, getAnalysisTask, historyResult:result});
    for(let i=0;i<4;i++){f.render();await f.settle();}
    assert.equal(getAnalysisTask.mock.calls.length + f.calls().historyCalls, reads);
    assert.equal(f.calls().createCalls, 0);
    assert.deepEqual(f.requestedPlanIds, reads === 2 ? [returnId] : []);
    const nodes = f.nodes(f.render());
    assert.ok(!nodes.some(n => n.props?.id === "plan-job-job1"));
    assert.ok(nodes.some(n => n.type === f.ErrorNotice || n.props?.role === "status"));
  }
});

test("manually loaded saved citations link to the exact plan and reopen without generating", async () => {
 const historyResult = citationPlan("latest-saved");
 const createCareerPlanAsync = mock.fn(async () => ({ taskId: "unexpected-task" }));
 const workbenchOrigin = "workbench";
 const query = "?from=workbench&resumeVersionId=resume-v2&projectVersionId=p1&projectVersionId=p2";
 const pageUrl = new URL(`/recommendations${query}`, "http://localhost");
 const f = fixture({ historyResult, query, workbenchOrigin, createCareerPlanAsync });
 f.render(); await f.settle();
 assert.equal(f.calls().historyCalls, 0);
 f.get(f.render(), "button").props.onClick();
 f.render(); await f.settle();
 const tree = f.render();
 assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });
 assert.deepEqual(f.requestedPlanIds, []);

 for (const label of ["查看新证据 ", "核对引用 "]) {
   const link = f.nodes(tree).find(n => n.type === "a" && n.props.children[0] === label);
   assert.ok(link, label);
   const url = new URL(link.props.href, pageUrl);
   assert.equal(url.pathname, pageUrl.pathname);
   assert.equal(url.search, `${query}&returnPlan=latest-saved`);
   assert.equal(url.hash, "#plan-citation-J1-E1");

   const reopened = fixture({ historyResult, query: url.search, hash: url.hash, workbenchOrigin: url.searchParams.get("from"), createCareerPlanAsync });
   for (let index = 0; index < 4; index++) { reopened.render(); await reopened.settle(); }
   const nodes = reopened.nodes(reopened.render());
   assert.ok(nodes.some(n => n.props?.["data-plan-id"] === "latest-saved"));
   assert.ok(nodes.some(n => n.props?.id === "plan-citation-J1-E1"));
   assert.deepEqual(reopened.requestedPlanIds, ["latest-saved"]);
   assert.deepEqual(reopened.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });

   for (const modified of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
     link.props.onClick({ button: 0, currentTarget: { href: url.href }, preventDefault: () => assert.fail("native link activation was intercepted"), ...modified });
   }
 }
 assert.deepEqual(f.historyWrites, []);

 const link = f.nodes(tree).find(n => n.type === "a" && n.props.children[0] === "查看新证据 ");
 const href = new URL(link.props.href, pageUrl).href;
 const entryState = f.history.state;
 let prevented = false;
 link.props.onClick({ button: 0, detail: 0, currentTarget: { href }, preventDefault() { prevented = true; } });
 assert.equal(prevented, true);
 assert.deepEqual(f.historyWrites, [href]);
 assert.deepEqual(f.history.state, entryState);
 assert.ok(f.nodes(f.render()).some(n => n.props?.id === "plan-citation-J1-E1"));
 assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });
 assert.equal(createCareerPlanAsync.mock.callCount(), 0);
});

test("current citation and return links use the new saved plan even at an expired return URL", async () => {
 const query = "?returnPlan=older&jobsContext=q%3DPython";
 const generationResult = { ...citationPlan("new"), aiFallbackUsed: false, aiStatus: "validated", aiValidationIssues: [] };
 const f = fixture({ historyResult: citationPlan("latest-saved"), generationResult, query, jobsContext: "q=Python" });
 for (let index = 0; index < 3; index++) { f.render(); await f.settle(); }
 const expired = f.render();
 assert.ok(f.nodes(expired).some(n => n.props?.role === "status" && n.props.children === "原规划不是当前保存的最新规划，无法恢复该引用。"));
 f.get(expired, f.ResumePicker).props.onChange("resume-v2");
 f.get(f.render(), "input").props.onChange({ target: { checked: true } });
 await f.get(f.render(), "form").props.onSubmit({ preventDefault() {} });
 const nodes = f.nodes(f.render());
 const link = nodes.find(n => n.type === "a" && n.props.children[0] === "查看新证据 ");
 const url = new URL(link.props.href, `http://localhost/recommendations${query}`);
 assert.equal(url.search, "?returnPlan=new&jobsContext=q%3DPython");
 assert.equal(url.hash, "#plan-citation-J1-E1");
 link.props.onClick({ button: 0, currentTarget: { href: url.href }, preventDefault() {} });
 assert.deepEqual(f.historyWrites, [url.href]);
 const opened = f.nodes(f.render());
 const source = new URL(opened.find(n => n.props?.children === "打开原始文件并定位行号").props.href, url);
 const job = planProps(f).planOrigin;
 assert.equal(source.searchParams.get("planId"), "new");
 assert.equal(source.searchParams.get("planCitation"), "J1-E1");
 assert.equal(source.searchParams.get("jobsContext"), "q=Python");
 assert.equal(job.planId, "new");
 assert.equal(job.jobsContext, "q=Python");
 assert.deepEqual(f.requestedPlanIds, ["older"]);
 assert.equal(f.calls().createCalls, 1);
});

test("an unsaved citation keeps its local fragment and initial rendering needs no window", async () => {
 assert.doesNotThrow(() => fixture({ browser: false }).render());
 const generationResult = { ...citationPlan(null), aiStatus: "change_fact_conflict" };
 const f = fixture({ generationResult, query: "?from=workbench", workbenchOrigin: "workbench" });
 f.render(); await f.settle();
 f.get(f.render(), f.ResumePicker).props.onChange("resume-v2");
 f.get(f.render(), "input").props.onChange({ target: { checked: true } });
 await f.get(f.render(), "form").props.onSubmit({ preventDefault() {} });
 const link = f.nodes(f.render()).find(n => n.type === "a" && n.props.children[0] === "核对引用 ");
 assert.equal(link.props.href, "#plan-citation-J1-E1");
});

test("first explicit history request reports an empty saved plan",async()=>{
 const f=fixture(); f.render(); await f.settle(); let tree=f.render();
 f.nodes(tree).find(n=>n.type==="button"&&n.props.children==="查看上次保存的规划").props.onClick(); f.render(); await f.settle(); tree=f.render();
 assert.ok(f.nodes(tree).some(n=>n.props?.role==="status"&&n.props.children==="暂无保存的职业规划。"));
 assert.deepEqual(f.calls(),{createCalls:0,listCalls:1,historyCalls:1});
});

test("a source return restores the requested saved plan without generating a new one",async()=>{
 const saved={planId:"older",materials:[],recommendations:[],changes:[],summary:"保存的规划"};
 const f=fixture({historyResult:saved,query:"?returnPlan=older"});
 f.render(); await f.settle(); f.render(); await f.settle(); const tree=f.render();
 assert.ok(f.nodes(tree).some(n=>n.props?.["data-plan-id"]==="older"));
 assert.equal(f.calls().createCalls,0); assert.equal(f.calls().historyCalls,1);
});

test("the plan rows receive recorded skills and job identity without a duplicate job list", async () => {
 const recommendation={jobId:"job1",jobTitle:"数据处理实习生",companyName:"云栈科技",city:"南京",employmentType:"internship",priority:"medium",supportedCount:2,claimedCount:0,assessedCount:3,requirementCount:3,gaps:[],matchedSkills:["pytest","Python"],evidence:[]};
 const saved={planId:"saved",materials:[],recommendations:[recommendation],changes:[],summary:"已保存"};
 const f=fixture({historyResult:saved,query:"?returnPlan=saved"});
 f.render(); await f.settle(); f.render(); await f.settle();
 assert.equal(f.nodes(f.render()).filter(n=>n.type?.testName==="results").length, 1);
 assert.deepEqual(planProps(f).plan.recommendations[0].matchedSkills, ["pytest","Python"]);
 assert.equal(planProps(f).plan.recommendations[0].jobId, "job1");
 assert.equal(planProps(f).planOrigin.planId, "saved");
});

test("saved recommendation cards expose each citation as a one-click fixed file and line", async () => {
  const recommendation = {
    jobId: "job1", jobTitle: "数据处理实习生", companyName: "云栈科技", priority: "medium",
    matchedSkills: [], gaps: [],
    evidence: [{ citationId: "J1-E1", skill: "Python", explanation: "定位到固定文件",
      filePath: "src/module.py", projectVersionId: "fixed-version", projectFileId: "fixed-file",
      lineStart: 2, lineEnd: 4 }],
  };
  const historyResult = { planId: "saved", materials: [{ kind: "project", id: "fixed-version", title: "项目", versionNumber: 1 }],
    recommendations: [recommendation], changes: [], summary: "已保存" };
  const f = fixture({ historyResult, query: "?returnPlan=saved" });
  f.render(); await f.settle(); f.render(); await f.settle();
  const tree = f.render();
  const chip = f.nodes(tree).find(n => n.props?.children === "Python · src/module.py · 第 2–4 行");
  assert.ok(chip, "citation chip");
  assert.match(chip.props.title, /J1-E1/);
  const url = new URL(chip.props.href, "http://localhost/recommendations?returnPlan=saved");
  assert.equal(url.pathname, "/materials/project/fixed-version");
  assert.equal(url.searchParams.get("fileId"), "fixed-file");
  assert.equal(url.searchParams.get("lineStart"), "2");
  assert.equal(url.searchParams.get("lineEnd"), "4");
  assert.equal(url.searchParams.get("planCitation"), "J1-E1");
  assert.equal(url.searchParams.get("planId"), "saved");
  assert.equal(url.searchParams.get("from"), "recommendations");
  assert.equal(url.searchParams.get("recommendationFrom"), null);
});

test("a citation without a fixed file still opens its inline evidence", async () => {
  const recommendation = {
    jobId: "job1", jobTitle: "岗位", priority: "medium", matchedSkills: [], gaps: [],
    evidence: [{ citationId: "J1-E2", skill: "SQL", explanation: "历史引用", filePath: "query.sql", lineStart: 5, lineEnd: 6 }],
  };
  const historyResult = { planId: "saved", materials: [], recommendations: [recommendation], changes: [], summary: "已保存" };
  const f = fixture({ historyResult, query: "?returnPlan=saved" });
  f.render(); await f.settle(); f.render(); await f.settle();
  const chip = f.nodes(f.render()).find(n => n.props?.children === "SQL · query.sql · 第 5–6 行");
  assert.ok(chip);
  assert.equal(chip.props.href, "?returnPlan=saved#plan-citation-J1-E2");
});

test("saved advice and expandable rule candidates retain plan order, tiers and original comparison", async () => {
 const job = (jobId, priority) => ({jobId,jobTitle:jobId,priority,matchedSkills:[],evidence:[]});
 const historyResult = {planId:"saved",materials:[],changes:[],recommendations:[job("medium","medium"),job("high1","high"),job("no-tier",undefined),job("high2","high")],
   aiPlan:{comparison:"已保存的方向比较",advice:[{jobId:"high1",reason:"可定位输入校验。",citationIds:[]}]},aiStatus:"validated",aiModel:"fixture",aiFallbackUsed:false};
 const f=fixture({historyResult,query:"?returnPlan=saved"});
 f.render();await f.settle();f.render();await f.settle();
 const tree=f.render();
 assert.deepEqual(planProps(f).plan.recommendations.map(n => n.jobId), ["high1"]);
 assert.ok(f.nodes(tree).some(n => n.props?.children === "可定位输入校验。"));
 f.nodes(tree).find(n => n.props?.children === "展开其余 3 个规则候选").props.onClick();
 const rows = planProps(f).plan.recommendations;
 assert.deepEqual(rows.map(n => [n.jobId,n.priority]), historyResult.recommendations.map(n => [n.jobId,n.priority]));
 assert.equal(f.nodes(f.render()).filter(n => n.props?.children === "规则候选").length, 3);
 assert.equal(f.nodes(f.render()).filter(n => n.type?.testName === "results").length, 1);
 const comparison=f.nodes(tree).find(n=>n.props?.["aria-label"]==="岗位方向比较");
 assert.ok(f.nodes(comparison).some(n=>n.type==="summary"&&n.props.children==="AI 解释 · 已保存的比较说明"));
 assert.ok(f.nodes(comparison).some(n=>n.type==="p"&&n.props.children==="已保存的方向比较"));
});

test("the original requirements matrix opens on demand for different job titles", async () => {
  for (const distinct of [true, false]) {
    const job = { jobId: "a", jobTitle: "开发", requirements: [{ skill: "SQL" }], evidence: [] };
    const historyResult = { ...planResult("saved"), recommendations: [job, { ...job, jobId: "b", jobTitle: distinct ? "测试" : "开发" }] };
    const f = fixture({ historyResult, query: "?returnPlan=saved" });
    f.render(); await f.settle(); f.render(); await f.settle();
    const matrix = f.nodes(f.render()).find(n => n.type === "details" &&
      f.nodes(n).some(c => c.type?.testName === "requirementsComparison"));
    assert.equal(!!matrix, distinct);
    if (matrix) {
      assert.ok(!matrix.props.open);
      assert.deepEqual(f.nodes(matrix).find(n => n.type?.testName === "requirementsComparison").props.jobs.map(job => job.jobId), ["a","b"]);
    }
  }
});

test("career planning without consent submits nothing and claims no explanation", async () => {
  const f = fixture();
  f.render(); await f.settle();
  f.get(f.render(), f.ResumePicker).props.onChange("resume-v2");
  const tree = f.render();
  assert.ok(f.nodes(tree).some(n => n.type === "button" && n.props.children === "生成 AI 职业规划" && n.props.disabled));
  await f.get(tree, "form").props.onSubmit({ preventDefault() {} });
  assert.equal(f.calls().createCalls, 0);
  assert.ok(!f.visibleNodes(f.render()).some(n => n.type === "article" || n.type === "summary"));
});

const planningResult = {
  ...planResult("saved", "data_analysis"),
  recommendations: [{ jobId: "job", jobTitle: "数据处理", priority: "medium", matchedSkills: ["SQL"],
    assessedCount: 2, requirementCount: 5, evidence: [] }],
  aiPlan: { comparison: "合成比较文本", advice: [{ jobId: "job", citationIds: [] }] },
  aiModel: "fixture", aiStatus: "validated", aiFallbackUsed: false,
};

const previousId = "1edac231-9bee-45a8-b5c3-c5baef32c521";
const failedPlan = {
  ...planningResult, planId: returnId, previousPlanId: previousId,
  aiFallbackUsed: true, aiStatus: "model_output_schema_invalid", aiPlan: null,
};

async function openStoredPlan(historyResult, options = {}) {
  const f = fixture({ historyResult, query: "?returnPlan=" + historyResult.planId, ...options });
  for (let i = 0; i < 4; i++) { f.render(); await f.settle(); }
  return f;
}

test("schema failures have one accurate notice and an explicit non-prefetched previous-plan link", async () => {
  for (const planId of [returnId, null]) {
    const workbenchOrigin = "/applications?q=SQL#workspace-career-plan", jobsContext = "q=Python&page=2";
    const key = planId ? "returnPlan" : "returnTask";
    const query = "?" + new URLSearchParams({ [key]: returnId, resumeVersionId: "discard", projectVersionId: "discard",
      planCitation: "J1-E1", from: workbenchOrigin, jobsContext });
    const f = await openStoredPlan({ ...failedPlan, planId }, { query, workbenchOrigin, jobsContext,
      hash: "#plan-citation-J1-E1", getAnalysisTask: async () => finished });
    const rows = f.visibleNodes(f.render());
    const notices = rows.filter(n => n.type === "p" && typeof n.props.children === "string" &&
      /格式检查|没有可用的 AI|未生成可用|无需重填/.test(n.props.children));
    assert.deepEqual(notices.map(n => n.props.children), ["AI 规划未通过格式检查，下方仅显示规则候选。无需重填材料。"]);
    const link = rows.find(n => n.props?.children === "查看前一份规划");
    assert.equal(link.type, "a");
    assert.equal(link.props.prefetch, undefined);
    assert.equal(link.props.onNavigate, undefined);
    const previous = new URL(link.props.href, "http://localhost");
    assert.equal(previous.pathname, "/recommendations");
    assert.deepEqual([...previous.searchParams], [["returnPlan", previousId], ["from", workbenchOrigin], ["jobsContext", jobsContext]]);
    assert.equal(previous.hash, "");
    assert.deepEqual(f.requestedPlanIds, [returnId]);
    assert.equal(f.historyWrites.length, 0);
    for (const click of [{ button: 1 }, { button: 2 }, { ctrlKey: true }, { metaKey: true }, { shiftKey: true },
      { altKey: true }, { defaultPrevented: true }]) {
      link.props.onClick({ button: 0, ...click });
    }
    assert.equal(f.historyWrites.length, 0);
    link.props.onClick({ button: 0, preventDefault: () => assert.fail("leave native navigation intact") });
    const back = new URL(f.historyWrites.at(-1));
    assert.equal(back.searchParams.get(key), returnId);
    assert.equal(back.hash, "");
    assert.equal(f.history.state.workspacePlanFocus, true);
    assert.equal(f.get(f.render(), "input").props.checked, false);
    assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });
  }
});

const successId = "c1a8031a-2908-4d55-bf22-1ba298d6855c";
const successTime = new Date("2026-12-13T08:58:50").toISOString();
const failureTime = new Date("2026-12-13T09:45:56").toISOString();
const previousSuccessfulPlan = { planId: successId, createdAt: successTime };
const successLink = f => f.visibleNodes(f.render()).find(n => n.type === "a" &&
  String(n.props.children).startsWith("查看上次成功的规划"));

test("a failure skips intervening fallbacks and restores the exact successful-plan link on Back", async () => {
  for (const planId of [returnId, null]) {
    const key = planId ? "returnPlan" : "returnTask";
    const query = "?" + key + "=" + returnId;
    const workbenchOrigin = "/applications#workbench-recommendations", jobsContext = "q=Python&page=2";
    const historyResult = { ...failedPlan, planId, previousSuccessfulPlan, planCreatedAt: planId ? failureTime : null };
    const options = { historyResult, query, workbenchOrigin, jobsContext, getAnalysisTask: async () => finished };
    const f = await openStoredPlan(historyResult, options);
    const link = successLink(f);
    assert.ok(link);
    assert.equal(link.props.children, "查看上次成功的规划 · 2026/12/13 08:58:50");
    const target = new URL(link.props.href, "http://localhost");
    assert.deepEqual([...target.searchParams], [["returnPlan", successId], ["from", workbenchOrigin], ["jobsContext", jobsContext]]);
    assert.ok(!f.visibleNodes(f.render()).some(n => n.props?.children === "查看前一份规划"));
    assert.deepEqual(f.requestedPlanIds, [returnId]);
    f.window.scrollY = 183;
    link.props.onClick({ button: 0 });
    const marker = f.history.state.previousPlanReturn;
    assert.deepEqual(marker, { handle: returnId, previousId: successId, y: 183 });
    assert.equal(new URL(f.historyWrites.at(-1)).searchParams.get(key), returnId);
    for (const expected of [successId, previousId]) {
      const back = fixture(options), focus = mock.fn();
      back.history.state.previousPlanReturn = { ...marker, previousId: expected };
      for (let i = 0; i < 5; i++) {
        const previous = successLink(back);
        if (previous) previous.props.ref.current = { focus };
        await back.settle();
      }
      assert.equal(focus.mock.calls.length, expected === successId ? 1 : 0);
      assert.equal(back.window.scrollY, expected === successId ? 183 : 0);
      assert.equal(back.history.state.previousPlanReturn, undefined);
      assert.deepEqual(back.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });
    }
  }
});

test("no_jobs offers the verified historical plan once without reporting an AI failure", async () => {
  for (const aiFallbackUsed of [false, true]) {
    const f = await openStoredPlan({ ...failedPlan, aiStatus: "no_jobs", aiFallbackUsed,
      previousSuccessfulPlan, recommendations: [], primaryDirection: null, planCreatedAt: failureTime });
    const text = f.visibleNodes(f.render()).map(n => n.props?.children).filter(value => typeof value === "string").join(" ");
    assert.equal(text.match(/当前没有可推荐的已发布岗位/g)?.length, 1);
    assert.equal(text.match(/查看上次成功的规划 · 2026\/12\/13 08:58:50/g)?.length, 1);
    assert.doesNotMatch(text, /没有可用的 AI|未生成可用|规则候选|查看前一份规划|材料不足/);
    assert.equal(successLink(f).props.href, "/recommendations?returnPlan=" + successId);
    assert.deepEqual(f.requestedPlanIds, [returnId]);
    assert.equal(f.calls().createCalls, 0);
  }
});

test("explicit no-success or an unusable marker never falls through to an unverified previous plan", async () => {
  for (const marker of [null, { ...previousSuccessfulPlan, planId: "bad" }, { ...previousSuccessfulPlan, planId: returnId.toUpperCase() }]) {
    const f = await openStoredPlan({ ...failedPlan, previousSuccessfulPlan: marker });
    assert.equal(successLink(f), undefined);
    assert.ok(!f.visibleNodes(f.render()).some(n => n.props?.children === "查看前一份规划"));
    assert.deepEqual(f.requestedPlanIds, [returnId]);
  }
  const legacy = await openStoredPlan(failedPlan);
  assert.equal(successLink(legacy), undefined);
  assert.ok(legacy.visibleNodes(legacy.render()).some(n => n.props?.children === "查看前一份规划"));
});

test("saved plans display their own creation time, never the time or selection of another plan", async () => {
  const historyResult = { ...planningResult, planId: successId, planCreatedAt: successTime,
    previousSuccessfulPlan: { planId: previousId, createdAt: new Date("2026-12-10T01:02:03").toISOString() },
    materials: [{ kind: "project", id: "other-version" }] };
  const options = { initialResumeVersionId: "resume-v2", initialProjectVersionIds: ["project-v3"] };
  const f = await openStoredPlan(historyResult, options);
  const labels = f.visibleNodes(f.render()).filter(n => n.type === "p").map(n => n.props.children);
  assert.equal(labels.filter(label => label === "历史规划 · 2026/12/13 08:58:50").length, 1);
  assert.doesNotMatch(labels.join(" "), /01:02:03|本次规划/);
  assert.equal(successLink(f), undefined);
  assert.deepEqual(planProps(f).plan.materials.map(m => m.id), ["other-version"]);
  f.nodes(f.render()).find(n => n.props?.children === "返回推荐岗位").props.onClick();
  assert.deepEqual(selectedMaterials(f), { resumeVersionId: "resume-v2", projectVersionIds: ["project-v3"] });
  assert.equal(f.get(f.render(), "input").props.checked, false);
  assert.equal(f.calls().createCalls, 0);
  const noTime = await openStoredPlan({ ...historyResult, planCreatedAt: "not-a-time" });
  assert.ok(noTime.visibleNodes(noTime.render()).some(n => n.props?.children === "已保存的规划"));
  const failure = await openStoredPlan({ ...failedPlan, aiStatus: "model_timeout", planCreatedAt: failureTime,
    previousSuccessfulPlan: { planId: successId, createdAt: "not-a-time" } });
  assert.equal(successLink(failure).props.children, "查看上次成功的规划");
  assert.ok(failure.visibleNodes(failure.render()).some(n => n.props?.children === "历史规则候选 · 2026/12/13 09:45:56"));
});

test("previous-plan back restores the source link and scroll once on a fresh or cached document", async () => {
  const query = "?returnPlan=" + returnId;
  const findLink = f => f.visibleNodes(f.render()).find(n => n.props?.children === "查看前一份规划");
  const original = fixture({ historyResult: failedPlan, query });
  let show;
  original.window.addEventListener = (name, fn) => { if (name === "pageshow") show = fn; };
  for (let i = 0; i < 4; i++) { original.render(); await original.settle(); }
  const link = findLink(original), focus = mock.fn();
  link.props.ref.current = { focus };
  original.window.scrollY = 128;
  link.props.onClick({ button: 0 });
  const marker = original.history.state.previousPlanReturn;
  assert.deepEqual(marker, { handle: returnId, previousId, y: 128 });
  original.window.scrollY = 0;
  show({ persisted: true });
  show({ persisted: true });
  assert.equal(focus.mock.calls.length, 1);
  assert.equal(original.window.scrollY, 128);
  assert.equal(original.history.state.previousPlanReturn, undefined);
  assert.deepEqual(original.requestedPlanIds, [returnId]);
  for (const [state, hash] of [[marker, ""], [undefined, ""], [{ ...marker, handle: "other" }, ""],
    [{ ...marker, previousId: "other" }, ""], [marker, "#plan-job-job"]]) {
    const jobFocus = mock.fn(), linkFocus = mock.fn();
    const f = fixture({ historyResult: failedPlan, query, hash, getElementById: id =>
      id === "plan-job-job" ? { focus: jobFocus, scrollIntoView() {} } : null });
    f.history.state.previousPlanReturn = state;
    for (let i = 0; i < 5; i++) {
      const current = findLink(f);
      if (current) current.props.ref.current = { focus: linkFocus };
      await f.settle();
    }
    const match = state === marker && !hash;
    assert.equal(linkFocus.mock.calls.length, match ? 1 : 0);
    assert.equal(jobFocus.mock.calls.length, hash ? 1 : 0);
    assert.equal(f.window.scrollY, match ? 128 : 0);
    assert.equal(f.history.state.previousPlanReturn, undefined);
    assert.equal(f.history.state.workspacePlanFocus, true);
    assert.deepEqual(f.requestedPlanIds, [returnId]);
    assert.equal(f.calls().createCalls, 0);
  }
});

test("opening the previous plan again from the latest failure gets a native document navigation", async () => {
  const old = { ...planningResult, planId: previousId };
  const f = await openStoredPlan(failedPlan, { query: "?returnPlan=" + previousId, readCareerPlan: () => old });
  assert.equal(planProps(f).planOrigin.planId, previousId);
  f.nodes(f.render()).find(n => n.props?.children === "返回推荐岗位").props.onClick();
  f.nodes(f.render()).find(n => n.props?.children === "查看上次保存的规划").props.onClick();
  f.render(); await f.settle();
  assert.equal(planProps(f).planOrigin.planId, returnId);
  const link = f.visibleNodes(f.render()).find(n => n.props?.children === "查看前一份规划");
  assert.equal(link.type, "a");
  assert.equal(link.props.href, "/recommendations?returnPlan=" + previousId);
  link.props.onClick({ button: 0, preventDefault: () => assert.fail("must reload the selected plan") });
  assert.equal(new URL(f.historyWrites.at(-1)).searchParams.get("returnPlan"), returnId);
  assert.deepEqual(f.requestedPlanIds, [previousId]);
  assert.equal(f.calls().createCalls, 0);
});

test("no candidates or invalid previous handle do not offer a list, an unrelated plan or self-navigation", async () => {
  for (const previousPlanId of [null, "bad", returnId, previousId.toUpperCase()]) {
    const f = await openStoredPlan({ ...failedPlan, planId: previousPlanId === returnId ? returnId : previousId,
      previousPlanId, recommendations: [] });
    const text = f.visibleNodes(f.render()).map(n => n.props?.children).filter(value => typeof value === "string").join(" ");
    assert.match(text, /AI 规划未通过格式检查，本次没有规则候选。无需重填材料。/);
    assert.doesNotMatch(text, /下方仅显示|查看前一份规划|当前没有可推荐|上次保存的规划/);
    assert.match(text, /已保存的规划/);
    assert.equal(f.calls().createCalls, 0);
  }
});

const focusedPlan = {
  ...planningResult,
  recommendations: ["other", "target"].map(jobId => ({ ...planningResult.recommendations[0], jobId,
    companyName: jobId === "target" ? "第二家公司" : "第一家公司" })),
  aiPlan: { focusJobId: "target", comparison: "同方向的两份要求不同。", advice: [
    { jobId: "other", reason: "其他建议" },
    { jobId: "target", reason: "用项目说明查询能力。", keyGap: "缺少样例。", nextTask: "补充样例。",
      taskPlan: { deliverable: "一份查询样例", steps: ["准备输入", "写查询"], acceptanceChecks: ["结果一致", "保留记录"] } },
  ] },
};

test("a verified focus identifies the exact employer and discloses one comparison plus the saved work steps", async () => {
  const f = await openStoredPlan(focusedPlan);
  const rows = f.visibleNodes(f.render());
  const header = rows.find(n => n.type === "header" && f.nodes(n).some(child => child.props?.children === "AI 建议先看"));
  const text = f.nodes(header).find(n => n.type === "p" && Array.isArray(n.props.children)).props.children;
  assert.equal(text.slice(1).join(""), "　第二家公司 · 数据处理");
  assert.equal(rows.filter(n => n.props?.children === focusedPlan.aiPlan.comparison).length, 1);
  assert.equal(f.get(header, "details").props.open, undefined);
  const jobs = rows.filter(n => n.type === "article");
  const other = f.nodes(jobs[0]).find(n => n.props?.["data-plan-advice"]);
  assert.ok(!f.nodes(other).some(n => n.type === "dt" && n.props.children === "理由"));
  assert.ok(f.nodes(jobs[0]).filter(n => n.props?.children === "其他建议").length === 1);
  const advice = f.nodes(jobs[1]).find(n => n.props?.["data-plan-advice"]);
  const details = f.get(advice, "details");
  assert.equal(details.props.open, undefined);
  assert.equal(f.get(details, "summary").props.children, "查看具体做法与依据");
  assert.equal(f.nodes(jobs[1]).filter(n => n.type === "details").length, 1);
  const lead = f.nodes(jobs[1]).find(n => n.props?.["data-plan-next-task"]);
  assert.equal(lead.props.children, "补充样例。");
  assert.ok(!f.nodes(details).some(n => n.props?.children === lead.props.children));
  assert.deepEqual(f.nodes(details).filter(n => ["dt", "dd", "li"].includes(n.type) && typeof n.props.children === "string")
    .map(n => n.props.children), ["理由", "用项目说明查询能力。", "待补充", "缺少样例。",
    "产物", "一份查询样例", "步骤", "准备输入", "写查询", "验收条件", "结果一致", "保留记录"]);
  assert.ok(!f.nodes(details).some(n => typeof n.props?.children === "string" && /已评估 2\/5/.test(n.props.children)));
  assert.deepEqual(f.calls(), { createCalls: 0, listCalls: 1, historyCalls: 1 });
});

test("a validated reason stays visible when the same job has no next step", async () => {
  const historyResult = {
    ...focusedPlan,
    recommendations: [focusedPlan.recommendations[1]],
    aiPlan: { ...focusedPlan.aiPlan, focusJobId: "target",
      advice: [{ jobId: "target", reason: "用项目说明查询能力。", keyGap: "", nextTask: "" }] },
  };
  const f = await openStoredPlan(historyResult);
  const article = f.get(f.render(), "article");
  const lead = f.nodes(article).find(n => n.props?.["data-plan-reason"]);
  assert.equal(lead.props.children, "用项目说明查询能力。");
  assert.ok(!f.nodes(article).some(n => n.props?.["data-plan-next-task"]));
  assert.ok(!f.nodes(article).some(n => n.props?.["data-plan-rule-candidate"]));
});

test("a job without validated AI advice is marked as a rule candidate per job", async () => {
  const historyResult = { ...focusedPlan, aiStatus: "model_timeout", aiFallbackUsed: true, aiPlan: null };
  const f = await openStoredPlan(historyResult);
  const articles = f.visibleNodes(f.render()).filter(n => n.type === "article");
  assert.equal(articles.length, 2);
  for (const article of articles) {
    assert.ok(f.nodes(article).some(n => n.props?.children === "规则候选"));
    assert.ok(!f.nodes(article).some(n => n.props?.["data-plan-next-task"] || n.props?.["data-plan-reason"]));
  }
});

test("the one per-job disclosure also holds its file citations", async () => {
  const evidence = { citationId: "J2-E1", skill: "SQL", filePath: "src/query.sql",
    projectVersionId: "fixed-version", projectFileId: "fixed-file", lineStart: 3, lineEnd: 5 };
  const historyResult = {
    ...focusedPlan,
    materials: [{ kind: "project", id: "fixed-version", title: "项目", versionNumber: 1, contentHash: "h" }],
    recommendations: [{ ...focusedPlan.recommendations[1], evidence: [evidence] }],
  };
  const f = await openStoredPlan(historyResult);
  const article = f.get(f.render(), "article");
  assert.equal(f.nodes(article).filter(n => n.type === "details").length, 1);
  const details = f.get(article, "details");
  assert.ok(f.nodes(details).some(n => n.props?.className === "career-citation-link"));
  assert.ok(f.nodes(details).some(n => n.props?.children === "文件引用"));
});

test("missing, ambiguous or unvalidated focus never chooses the first job instead", async () => {
  const { aiPlan, recommendations } = focusedPlan;
  for (const change of [
    { aiPlan: null }, { aiStatus: "not_requested" }, { aiModel: " " }, { aiFallbackUsed: true },
    { aiPlan: { ...aiPlan, focusJobId: "absent" } }, { aiPlan: { ...aiPlan, advice: [aiPlan.advice[0]] } },
    { recommendations: [recommendations[0]] }, { recommendations: [recommendations[1], recommendations[1]] },
  ]) {
    const f = await openStoredPlan({ ...focusedPlan, ...change });
    const rows = f.visibleNodes(f.render());
    assert.ok(!rows.some(n => n.props?.children === "AI 建议先看"));
    if (change.aiStatus || change.aiModel || change.aiFallbackUsed || change.aiPlan === null) {
      assert.ok(!rows.some(n => n.props?.children === "一份查询样例"));
    }
  }
});

for (const aiStatus of ["model_timeout", "model_output_schema_invalid", "change_fact_conflict", "saved_plan_needs_recheck"]) {
  test(`career fallback marks rule candidates without duplicating assessed counts (${aiStatus})`, async () => {
    const historyResult = { ...planningResult, aiStatus, aiFallbackUsed: true, aiPlan: null,
      aiValidationIssues: aiStatus === "change_fact_conflict"
        ? [{ reason: "与岗位记录不符", rejectedClaim: "合成冲突", citationIds: [] }] : [] };
    const f = fixture({ historyResult, query: "?returnPlan=saved" });
    f.render(); await f.settle(); f.render(); await f.settle();
    const tree = f.render();
    const article = f.get(tree, "article");
    assert.ok(!f.nodes(article).some(n => typeof n.props?.children === "string" &&
      (n.props.children.includes("已评估 2/5") || n.props.children.includes("按规则匹配"))));
    assert.ok(f.nodes(article).some(n => n.props?.["data-plan-rule-candidate"]));
    const text = f.visibleNodes(tree).map(n => n.props?.children).filter(value => typeof value === "string").join(" ");
    assert.doesNotMatch(text, /值得选择|AI 解释 ·|合成比较文本/);
    if (aiStatus === "model_output_schema_invalid") assert.match(text, /无需重填材料/);
    else assert.ok(text.includes(careerPlanFailureMessage(aiStatus)));
    if (aiStatus === "change_fact_conflict") assert.match(text, /与岗位记录不符/);
  });
}

test("only validated model comparisons carry an AI label, and saved comparisons identify their origin", async () => {
  for (const [status, model, label] of [
    ["validated", "fixture", "AI 解释 · 已保存的比较说明"],
    ["not_requested", "fixture", "完整比较说明"],
    ["validated", null, "完整比较说明"],
  ]) {
    const historyResult = { ...planningResult, aiStatus: status, aiModel: model,
      aiPlan: { ...planningResult.aiPlan, advice: [{ jobId: "job", reason: "合成原因", keyGap: "合成待补充", nextTask: "合成建议" }] } };
    const f = fixture({ historyResult, query: "?returnPlan=saved" });
    f.render(); await f.settle(); f.render(); await f.settle();
    const tree = f.render();
    assert.ok(f.nodes(tree).some(n => n.type === "summary" && n.props.children === label));
    for (const text of ["AI 下一步", "合成原因", "合成待补充", "合成建议"]) {
      assert.equal(f.nodes(tree).some(n => n.props?.children === text), status === "validated" && !!model);
    }
    assert.equal(f.calls().createCalls, 0);
  }
  const f = fixture({ generationResult: planningResult });
  await submitCareerPlan(f);
  assert.ok(f.visibleNodes(f.render()).some(n => n.type === "summary" && n.props.children === "AI 解释 · 完整比较说明"));
});

test("unassessed requirements do not read as a successful match", async () => {
  const historyResult = { ...planningResult, aiPlan: null, aiStatus: "not_requested",
    recommendations: [{ ...planningResult.recommendations[0], priority: "explore", assessedCount: 0 }] };
  const f = fixture({ historyResult, query: "?returnPlan=saved" });
  f.render(); await f.settle(); f.render(); await f.settle();
  const card = f.get(f.render(), "article");
  assert.ok(f.nodes(card).some(n => n.props?.children === "规则未评估任何要求，请人工核对"));
});

test("requirement rows group by skill without collapsing different or repeated requirements", () => {
 const record=(text, skill, ruleVerdict, weight=1, isRequired=true)=>({text,skill,ruleVerdict,weight,isRequired});
 const common=record("编写 pytest 用例","pytest","supported");
 const first=record("SQL 核查异常","SQL","claimed_only",3);
 const second=record("SQL 解释异常","SQL","gap",1,false);
 const other=record("SQL 查询异常","SQL","unsupported",4);
 const rows=careerRequirementRows([
  {jobId:"a",requirementCount:4,requirements:[common,first,second,first]},
  {jobId:"b",requirementCount:2,requirements:[common,other]},
 ]);
 assert.deepEqual(rows.map(row=>[row.label,row.shared]),[["SQL",false],["pytest",true]]);
 assert.deepEqual(rows[0].requirements.get("a"),[first,second,first]);
 assert.deepEqual(rows[0].requirements.get("b"),[other]);
 const changed=careerRequirementRows([{jobId:"a",requirementCount:1,requirements:[first]},{jobId:"b",requirementCount:1,requirements:[{...first,isRequired:false}]}]);
 assert.equal(changed[0].shared,false);
 assert.equal(changed[0].sameJudgments,true);
 assert.equal(rows[0].sameJudgments,false);
 const partial=careerRequirementRows([{jobId:"a",requirementCount:2,requirements:[common]},{jobId:"b",requirementCount:1,requirements:[common]}]);
 assert.equal(partial[0].shared,false);
 assert.equal(partial[0].sameJudgments,false);
});

test("legacy omissions and incomplete snapshots never become material gaps", () => {
 const sample={text:"SQL 核查异常",skill:"SQL",ruleVerdict:"not_evaluated",weight:2,isRequired:true};
 const empty={jobId:"legacy",requirementCount:3,requirements:[]};
 const rows=careerRequirementRows([{jobId:"a",requirementCount:1,requirements:[sample]},empty,{jobId:"missing",requirementCount:1}]);
 assert.equal(rows[0].shared,false);
 assert.ok(!rows[0].requirements.has("legacy") && !rows[0].requirements.has("missing"));
 assert.equal(careerMissingRequirementLabel(empty),"未保存明细");
 assert.equal(careerMissingRequirementLabel({requirementCount:2}),"未保存明细");
 assert.equal(careerMissingRequirementLabel({requirementCount:2,requirements:[sample]}),"明细不全");
 assert.equal(careerMissingRequirementLabel({requirementCount:1,requirements:[sample]}),"明细未列");
});

const schemaId = "f22864d8-f606-49da-b8e8-4140c44a0111";
const queryId = "3884cdc1-834f-4523-b61b-9ca2a431ee63";
const schemaRow = { requirementId: schemaId, skill: "SQL", text: "设置报名联合唯一约束", ruleVerdict: "partial" };
const queryRow = { requirementId: queryId, skill: "SQL", text: "按活动汇总报名数量", ruleVerdict: "supported" };
const savedSource = { citationId: "J1-E1", skill: "SQL", filePath: "query.sql", lineStart: 8, lineEnd: 11,
  projectFileId: "saved-file", projectVersionId: "saved-version" };

async function citationChips(requirements, evidence) {
  const job = { jobId: "job", jobTitle: "数据工程师", priority: "medium", requirements, matchedSkills: [], evidence };
  const historyResult = { planId: "saved", materials: [{kind:"project", id:"saved-version", title:"项目"}], recommendations: [job], changes: [], summary: "已保存" };
  const f = fixture({ historyResult, query: "?returnPlan=saved" });
  f.render(); await f.settle(); f.render(); await f.settle();
  return f.nodes(f.render()).filter(n => n.props?.className === "career-citation-link").map(n => n.props);
}

test("reordered SQL citations name the exact saved requirement on both file and inline links", async () => {
  const [direct, inline] = await citationChips([schemaRow, queryRow], [
    { ...savedSource, requirementId: queryId },
    { ...savedSource, citationId: "J1-E2", projectFileId: null, requirementId: schemaId },
  ]);
  for (const label of [direct.title, direct["aria-label"]]) {
    assert.match(label, /按活动汇总报名数量 · 有证据支持/);
    assert.doesNotMatch(label, /联合唯一约束/);
  }
  for (const label of [inline.title, inline["aria-label"]]) {
    assert.match(label, /设置报名联合唯一约束 · 部分支持/);
    assert.doesNotMatch(label, /汇总报名数量/);
  }
  assert.match(direct.href, /^\/materials\/project\/saved-version\?/);
  assert.equal(inline.href, "?returnPlan=saved#plan-citation-J1-E2");
});

test("returning to a saved citation restores its requirement and the original file link", async () => {
  const job = { jobId: "job", jobTitle: "数据工程师", priority: "medium", matchedSkills: [],
    requirements: [queryRow, schemaRow], evidence: [{ ...savedSource, requirementId: schemaId }] };
  const historyResult = { planId: "saved", materials: [{kind:"project", id:"saved-version", title:"项目"}], recommendations: [job], changes: [], summary: "已保存" };
  const f = fixture({ historyResult, query: "?returnPlan=saved", hash: "#plan-citation-J1-E1" });
  for (let i = 0; i < 4; i++) { f.render(); await f.settle(); }
  const selected = f.nodes(f.render()).find(n => n.props?.id === "plan-citation-J1-E1");
  const details = f.nodes(selected);
  const heading = details.find(n => n.type === "strong");
  assert.equal(heading.props.children.join(""), "J1-E1 · 设置报名联合唯一约束 · 部分支持");
  const link = details.find(n => n.props?.children === "打开原始文件并定位行号");
  assert.match(link.props["aria-label"], /设置报名联合唯一约束 · 部分支持/);
  const url = new URL(link.props.href, "http://localhost");
  assert.equal(url.searchParams.get("fileId"), "saved-file");
  assert.equal(url.searchParams.get("lineStart"), "8");
  assert.equal(url.searchParams.get("lineEnd"), "11");
  assert.equal(url.searchParams.get("planId"), "saved");
});

test("legacy and ambiguous citations stay usable without claiming a requirement match", async () => {
  const bound = { ...savedSource, requirementId: schemaId };
  for (const [rows, sources] of [
    [[schemaRow], [savedSource]],
    [[schemaRow], [{ ...bound, requirementId: null }]],
    [[queryRow], [bound]],
    [[schemaRow], [{ ...bound, skill: "Python" }]],
    [[{ ...schemaRow, ruleVerdict: "gap" }], [bound]],
    [[{ ...schemaRow, requirementId: "bad-id" }], [{ ...bound, requirementId: "bad-id" }]],
    [[schemaRow, { ...queryRow, requirementId: schemaId }], [bound]],
    [[schemaRow, queryRow], [bound, { ...bound, requirementId: queryId }]],
  ]) {
    const chips = await citationChips(rows, sources);
    assert.equal(chips.length, sources.length);
    for (const chip of chips) {
      for (const label of [chip.title, chip["aria-label"]]) {
        assert.match(label, /岗位引用/);
        assert.doesNotMatch(label, /按活动汇总报名数量|设置报名联合唯一约束|有证据支持|部分支持/);
      }
      assert.match(chip.href, /^\/materials\/project\/saved-version\?/);
    }
  }
});
