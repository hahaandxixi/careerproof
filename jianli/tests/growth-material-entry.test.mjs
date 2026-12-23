import { consentModule, consentRuntime } from "./helpers/consent-field.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { growthNextAction } from "../src/lib/growth-next-action.ts";
import * as workflow from "../src/lib/growth-workflow.ts";
import * as materialUpload from "../src/lib/material-upload.ts";
import * as demoPresentation from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const { jsx } = require("react/jsx-runtime");
const { renderToStaticMarkup } = require("react-dom/server");
const JOB = "11111111-1111-1111-1111-111111111111";

// Render the actual GrowthContent JSX with saved states. Effects are deliberately
// not mounted: these cases verify available navigation, never call an API.
function renderTask(status, extra = {}, handlers) {
  const task = {
    id: "owned-task", jobId: JOB, jobTitle: "合成岗位", requirementId: "requirement",
    requirementTitle: "Redis", status,
    analysisTaskId: ["planned", "materials_selected"].includes(status) ? null : "analysis",
    targetReportId: status === "compared" ? "new-report" : null,
    baseReportId: "old-report", materials: [], baseMaterials: [],
    plan: { deliverable: "静态源码", steps: [], acceptanceChecks: [] },
    boundary: "新报告不更新原投递", ...extra,
  };
  let stateIndex = 0;
  const picker = label => ({ __esModule: true, default: () => jsx("div", { children: label }) });
  const modules = {
    react: { Suspense: props => props.children, useEffect() {}, useRef: current => ({ current }), useState: value => [stateIndex++ === 0 ? task : typeof value === "function" ? value() : value, () => {}] },
    "react/jsx-runtime": consentRuntime, "./ConsentField": consentModule,
    "next/link": { __esModule: true, default: props => jsx("a", props) },
    "@/lib/api/client": { api: new Proxy({}, { get() { return () => { throw Error("unexpected API call"); }; } }), errorMessage: String },
    "@/lib/growth-workflow": workflow,
    "@/lib/material-upload": materialUpload,
    "@/lib/demo-display-identity.js": demoPresentation,
    "./GrowthUploadReturn": { GrowthMaterialReview: () => jsx("div", { children: "resume-picker project-picker" }) },
    "./AuthProvider": { useAuth: () => ({ user: { id: "owner", role: "student" } }) },
    "./ResumeVersionPicker": picker("resume-picker"),
    "./ProjectVersionPicker": picker("project-picker"),
    "./GrowthComparison": picker("comparison"),
    "./EnterpriseReplyContext": picker("reply-context"),
    "./PrivateAnswerDraft": picker("private-draft"),
    "./ListPagination": picker("pagination"),
    "@/lib/growth-next-action": { growthNextAction },
    "./EvidenceLink": { __esModule: true, default: ({ targetId, children, className }) => jsx("a", { href: `#${targetId}`, children, className }) },
  };
  if (handlers) {
    Object.assign(modules.react, handlers.react);
    modules["@/lib/api/client"].api = handlers.api;
  }
  const source = readFileSync(new URL("../src/components/GrowthWorkspace.tsx", import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
  const parent = mod.exports.default({ id: task.id });
  if (handlers) return { task, render: () => parent.type(parent.props) };
  return renderToStaticMarkup(parent.type(parent.props));
}

test("growth consent is cleared on selection changes and consumed before a failed submission", async t => {
  const oldDocument = globalThis.document;
  globalThis.document = { addEventListener() {}, removeEventListener() {} };
  let clean;
  t.after(() => {
    clean?.();
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
  });
  const resume = randomUUID(), project = randomUUID(), target = randomUUID(), another = randomUUID();
  const state = [], refs = [], effects = [], requests = [];
  let stateIndex, refIndex;
  const view = renderTask("materials_selected", {
    targetJobId: target, targetJobTitle: "已保存岗位",
    materials: [
      { kind: "resume", id: resume, title: "简历", versionNumber: 1 },
      { kind: "project", id: project, title: "项目", versionNumber: 2 },
    ],
  }, {
    react: {
      useState(initial) {
        const index = stateIndex++;
        if (!(index in state)) state[index] = initial;
        return [state[index], next => { state[index] = typeof next === "function" ? next(state[index]) : next; }];
      },
      useRef(initial) { return refs[refIndex++] ??= { current: initial }; },
      useEffect(effect) { effects.push(effect); },
    },
    api: {
      growthTask: async () => view.task, listProjects: async () => [], listResumes: async () => [],
      listJobs: async () => ({ items: [{ id: another, title: "另一个岗位" }], total: 1, pageSize: 10 }),
      async analyzeGrowth(id, selection) { requests.push([id, selection]); throw Error("synthetic failure"); },
    },
  });
  function render() { stateIndex = refIndex = 0; effects.length = 0; return view.render(); }
  function find(node, matches) {
    if (Array.isArray(node)) return node.map(n => find(n, matches)).find(Boolean);
    if (!node?.props) return;
    return matches(node.props, node.type) ? node.props : find(node.props.children, matches);
  }
  const checkbox = () => find(render(), p => p.type === "checkbox");
  const choose = () => checkbox().onChange({ target: { checked: true } });
  const pickers = () => find(render(), p => !!p.onProjectsChange);
  render();
  clean = effects[0]();
  await new Promise(setImmediate);
  assert.equal(checkbox().checked, false);
  choose();
  assert.equal(checkbox().checked, true);
  pickers().onResumeChange(randomUUID());
  pickers().onResumeChange(resume);
  assert.equal(checkbox().checked, false);
  choose();
  pickers().onProjectsChange([]);
  assert.equal(checkbox().disabled, true);
  pickers().onProjectsChange([project]);
  assert.equal(checkbox().checked, false);
  choose();
  find(render(), p => !!p.onToggle).onToggle({ target: { open: true } });
  await new Promise(setImmediate);
  find(render(), p => p.name === "growth-target-job").onChange();
  find(render(), p => p.children === "清除本次改选，恢复已保存目标岗位").onClick();
  assert.equal(checkbox().checked, false);
  choose();
  find(render(), p => p.children === "确认发送并生成新报告").onClick();
  assert.equal(checkbox().checked, false);
  await new Promise(setImmediate);
  assert.deepEqual(requests, [["owned-task", { targetJobId: target, resumeVersionId: resume, projectVersionIds: [project] }]]);
  assert.match(renderToStaticMarkup(render()), /synthetic failure/);
});

test("finished task does not send students to an upload they cannot save", () => {
  const html = renderTask("compared");
  assert.doesNotMatch(html, /前往上传新版材料|resume-picker|project-picker|保存本次材料选择/);
  assert.match(html, /本轮材料已固定/);
  assert.match(html, /href="\/reports\/new-report"[^>]*>从新报告选择下一条缺口/);
  assert.doesNotMatch(html, /reports\/new-report#/);
});

test("in-flight task keeps the processing route without an upload dead end", () => {
  const html = renderTask("analyzing");
  assert.doesNotMatch(html, /前往上传新版材料|保存本次材料选择|选择下一条缺口/);
  assert.match(html, /本轮材料已固定/);
  assert.match(html, /href="\/tasks\/analysis"/);
});

test("planned, selected and failed tasks retain explicit upload and save", () => {
  for (const status of ["planned", "materials_selected", "analysis_failed"]) {
    const html = renderTask(status);
    assert.match(html, /href="\/portfolio\?growthTask=owned-task"/);
    assert.match(html, /resume-picker/); assert.match(html, /project-picker/);
    assert.match(html, /保存本次材料选择/);
    assert.doesNotMatch(html, /从新报告选择下一条缺口/);
  }
});

test("growth upload return keeps the filename extension and projects the owned version's name", () => {
  const version = { id: randomUUID(), versionNumber: 2, originalFilename: "演示学生（合成演示）.pdf", status: "completed" };
  const picker = { __esModule: true, default: () => null };
  const modules = {
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: props => jsx("a", props) },
    "next/navigation": { useSearchParams: () => new URLSearchParams({ uploadedKind: "resume", uploadedVersion: version.id }) },
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/material-upload": materialUpload,
    "./ResumeVersionPicker": picker,
    "./ProjectVersionPicker": picker,
  };
  const source = readFileSync(new URL("../src/components/GrowthUploadReturn.tsx", import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => modules[id], mod, mod.exports);
  const html = renderToStaticMarkup(jsx(mod.exports.GrowthMaterialReview, {
    resumes: [{ id: randomUUID(), title: "补证简历", versions: [version] }], projects: [],
    resumeId: "", projectIds: [], onResumeChange() {}, onProjectsChange() {},
  }));
  assert.match(html, /刚上传：补证简历 · 第 2 版 · 林知远\.pdf/);
  assert.doesNotMatch(html, /演示学生|合成演示/);
  assert.equal(version.originalFilename, "演示学生（合成演示）.pdf");
});

test("next action is navigation only and prioritizes saved task facts", () => {
 const task={materials:[],analysisTaskId:null,targetReportId:null,status:"planned",requirementId:"r"};
 assert.equal(growthNextAction(task,false).target,"growth-materials");
 assert.equal(growthNextAction(task,true).target,"growth-save");
 assert.equal(growthNextAction({...task,materials:[{id:"saved"}]},false).target,"growth-analysis");
 assert.equal(growthNextAction({...task,analysisTaskId:"run",status:"analysis_failed"},true).target,"growth-processing");
 assert.equal(growthNextAction({...task,targetReportId:"new",analysisTaskId:"run",comparison:{items:[]}},false).target,"growth-requirement-r");
 assert.deepEqual(task.materials,[]);
});
