import { consentModule, consentRuntime } from "./helpers/consent-field.mjs";
// Direct job-detail submits run locally by default, carry openReport=1, and
// the task page auto-replaces only its own completed match result once.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transform } from "sucrase";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import * as taskNavigation from "../src/lib/task-navigation.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { matchTaskHref, directMatchReportHref } = taskNavigation;
const jobId = "11111111-1111-1111-1111-111111111111";
const requirementId = "22222222-2222-2222-2222-222222222222";

const nodes = tree => !tree || typeof tree !== "object" ? []
  : [tree, ...React.Children.toArray(tree.props?.children).flatMap(nodes)];

function loadComponent(path, modules, extra = "") {
  const mod = { exports: {} };
  const code = transform(readFileSync(new URL(path, import.meta.url), "utf8") + extra, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports;
}

test("direct match links add openReport=1 without changing retry or optional context", () => {
  assert.equal(matchTaskHref("task-1"), "/tasks/task-1");
  assert.equal(matchTaskHref("task-1", null, null, { openReport: true }), "/tasks/task-1?openReport=1");
  assert.equal(
    matchTaskHref("task-1", "report-base", requirementId, { openReport: true }),
    `/tasks/task-1?compareTo=report-base&sourceRequirement=${requirementId}&openReport=1`,
  );
  // A requirement hint is kept only together with its comparison base.
  assert.equal(
    matchTaskHref("task-1", "", requirementId, { openReport: true }),
    "/tasks/task-1?openReport=1",
  );
  assert.equal(
    taskNavigation.retryTaskHref("task-1", "task-2", "report-base", requirementId),
    `/tasks/task-2?compareTo=report-base&sourceRequirement=${requirementId}`,
    "retry never opts into auto-opening a report",
  );
});

test("auto-open resolves only a completed job_match for this route with a safe report id", () => {
  const base = { id: "task-1", taskType: "job_match", status: "completed", reportId: "report-saved" };
  const options = { routeId: "task-1", openReport: "1", compareTo: "report-base", requirementId };
  assert.equal(
    directMatchReportHref(base, options),
    `/reports/report-saved?compareBase=report-base#requirement-${requirementId}`,
  );
  assert.equal(directMatchReportHref(base, { routeId: "task-1", openReport: "1" }), "/reports/report-saved");
  assert.equal(directMatchReportHref(base, { routeId: "task-1" }), null, "no marker means no auto redirect");
  assert.equal(directMatchReportHref(base, { routeId: "task-1", openReport: "true" }), null);
  for (const taskType of ["resume_parse", "career_plan", "job_draft", "", undefined]) {
    assert.equal(directMatchReportHref({ ...base, taskType }, options), null, `unrelated task type ${taskType}`);
  }
  for (const status of ["running", "pending", "failed", "cancelled", "", undefined]) {
    assert.equal(directMatchReportHref({ ...base, status }, options), null, `unfinished or failed ${status}`);
  }
  for (const reportId of [null, undefined, "", "   ", "../report", "report/1", "report 1", "javascript:alert(1)"]) {
    assert.equal(directMatchReportHref({ ...base, reportId }, options), null, `absent or invalid report ${reportId}`);
  }
  for (const routeId of [null, undefined, "", "../task-1", "other-task"]) {
    assert.equal(directMatchReportHref(base, { ...options, routeId }), null, `absent or mismatched route ${routeId}`);
  }
  assert.equal(directMatchReportHref({ ...base, id: "other-task" }, options), null, "mismatched task id");
  assert.equal(directMatchReportHref({ ...base, resultId: "plan-1", reportId: null }, options), null);
  // Invalid context ids are dropped instead of echoing arbitrary text into the report link.
  assert.equal(
    directMatchReportHref(base, { ...options, compareTo: "bad/base", requirementId: "bad id" }),
    "/reports/report-saved",
  );
});

function matchFormFixture({ defer = false, taskId = "new-analysis" } = {}) {
  const values = [], sent = [], navigated = [];
  const refs = [{ current: false }, { current: true }, { current: false }, { current: null }];
  let index = 0, refIndex = 0, pendingResolve = null;
  const resumes = [{ id: "resume", title: "简历", versions: [{ id: "new-resume", versionNumber: 2, status: "completed" }] }];
  const projects = [{ id: "project", name: "项目", versions: [
    { id: "old-project", versionNumber: 1, status: "completed" },
    { id: "new-project", versionNumber: 2, status: "completed" },
  ] }];
  const ResumePicker = () => null;
  const ProjectPicker = () => null;
  const modules = {
    "@/lib/demo-display-identity.js": demoPresentation,
    react: {
      useEffect() {},
      useMemo: fn => fn(),
      useRef(initial) { const i = refIndex++; return refs[i] ??= { current: initial }; },
      useState(initial) {
        const i = index++;
        if (!(i in values)) values[i] = initial;
        return [values[i], value => { values[i] = typeof value === "function" ? value(values[i]) : value; }];
      },
    },
    "react/jsx-runtime": consentRuntime,
    "./ConsentField": consentModule,
    "next/link": { __esModule: true, default: () => null },
    "next/navigation": { useRouter: () => ({ push: value => navigated.push(value) }) },
    "@/lib/api/client": {
      errorMessage: reason => reason?.message ?? String(reason),
      api: new Proxy({ createMatch(payload) {
        sent.push(payload);
        if (defer) return new Promise(resolve => { pendingResolve = resolve; });
        return Promise.resolve(taskId ? { taskId } : {});
      } }, { get(target, key) {
        if (key in target) return target[key];
        return () => { throw new Error(`unexpected API ${String(key)}`); };
      } }),
    },
    "@/lib/api/domain": {},
    "@/lib/matching-funnel": { matchedJob() {} },
    "@/lib/applicant-workbench": { workbenchMaterials: () => ({ resumeVersionId: "version", projectVersionIds: [] }) },
    "@/lib/application-display": {},
    "@/lib/job-application-status": { createJobApplicationStatusSession: () => ({ refresh() {} }) },
    "@/lib/recommendation-selection": {},
    "@/lib/task-navigation": taskNavigation,
    "./AuthProvider": {},
    "./AccessGate": {
      __esModule: true, default: () => null,
      ErrorNotice: ({ message }) => React.createElement("p", { role: "alert" }, message),
    },
    "./ProjectVersionPicker": { __esModule: true, default: ProjectPicker },
    "./ResumeVersionPicker": { __esModule: true, default: ResumePicker },
    "./ScenarioMaterials": { __esModule: true, default: () => null },
    "./PublicMatchExample": { __esModule: true, default: () => null },
  };
  const exported = loadComponent("../src/components/JobDetailView.tsx", modules, "\nexport { MatchForm };");
  // Hook seeds: resumes, projects, resumeVersionId, projectVersionIds, loading=false, ..., applicationStatus=unknown.
  values[0] = resumes; values[1] = projects; values[6] = false; values[11] = { kind: "unknown" };
  const render = (context = {}) => {
    index = 0; refIndex = 0;
    return exported.MatchForm({
      job: { id: jobId, title: "数据工程师", requirements: [{ id: requirementId }, { id: "another-requirement" }] },
      initialResumeVersionId: "",
      initialProjectVersionIds: [],
      compareTo: "",
      sourceRequirement: "",
      ...context,
    });
  };
  const choose = (tree, picker, value) => {
    const node = nodes(tree).findLast(item => item.type === picker);
    assert.ok(node, "picker must be rendered");
    node.props.onChange(value);
  };
  const submit = tree => nodes(tree).find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  const button = tree => nodes(tree).find(node => node.type === "button" && node.props.type === "submit");
  return {
    render, choose, submit, button, sent, navigated,
    ResumePicker, ProjectPicker,
    resolvePending: taskId => pendingResolve?.({ taskId }),
    pickers: tree => ({ resume: nodes(tree).findLast(item => item.type === ResumePicker), project: nodes(tree).findLast(item => item.type === ProjectPicker) }),
  };
}

test("私人匹配的作品不会预选到投递，直投可单选并移除", () => {
  const f = matchFormFixture();
  f.choose(f.render(),f.ProjectPicker,["old-project","new-project","practice"]);
  const direct = () => nodes(f.render()).find(n => n.type === f.ProjectPicker);
  assert.deepEqual(direct().props.selectedIds,[]);
  direct().props.onChange(["new-project"]);
  assert.deepEqual(direct().props.selectedIds,["new-project"]);
  direct().props.onChange([]);
  assert.deepEqual(direct().props.selectedIds,[]);
  assert.deepEqual(f.pickers(f.render()).project.props.selectedIds,["old-project","new-project","practice"]);
});

test("job detail defaults to one local direct-match submit with no automatic sharing", async () => {
  const f = matchFormFixture();
  let tree = f.render();
  const html = renderToStaticMarkup(tree);
  assert.equal(nodes(tree).filter(node => node.type === "input" && node.props.type === "radio").length, 0);
  assert.equal(nodes(tree).filter(node => node.type === "input" && node.props.type === "checkbox").length, 0);
  assert.doesNotMatch(html, /DeepSeek|分析方式|仅用站内规则|同时参考同岗位上份报告|查看发送范围/);
  assert.ok(html.includes("先在站内核对材料，不发送给外部 AI"), "reassures no external send");
  assert.ok(html.includes("投递简历") && !html.includes("确认授权并投递"), "sharing needs a separate confirmation");
  assert.doesNotMatch(html, /生成报告不会自动投递|查看匹配示例/);
  assert.equal(f.button(tree).props.children, "生成岗位匹配报告");
  assert.equal(f.button(tree).props.disabled, true, "disabled until a resume is selected");

  const { resume, project } = f.pickers(tree);
  assert.equal(resume.props.compact, true);
  assert.equal(resume.props.returnJob, jobId);
  assert.deepEqual(resume.props.projectVersionIds, [], "current project selection is passed to the compact picker");
  assert.equal(project.props.compact, true);

  f.choose(tree, f.ProjectPicker, ["new-project"]);
  tree = f.render();
  assert.deepEqual(f.pickers(tree).resume.props.projectVersionIds, ["new-project"], "picker receives the current project ids");
  f.choose(tree, f.ResumePicker, "new-resume");
  tree = f.render();
  assert.equal(f.button(tree).props.disabled, false);
  const choice = nodes(tree).filter(node => node.type === "input" && node.props.type === "checkbox");
  assert.equal(choice.length, 1);
  assert.equal(choice[0].props.checked, false);
  const selected = renderToStaticMarkup(tree);
  for (const detail of ["DeepSeek", "简历相关语句", "最多 3 段", "文件路径与行号", "不发送原文件、图片或历史报告", "自动脱敏", "复用已保存", "引用无法核实", "不勾选只在站内匹配，不外发"]) {
    assert.ok(selected.includes(detail), detail);
  }
  await f.submit(tree);
  assert.deepEqual(f.sent, [{
    jobId, resumeVersionId: "new-resume", projectVersionIds: ["new-project"],
    externalAiConsent: false, usePreviousReport: false,
  }]);
  assert.deepEqual(f.navigated, ["/tasks/new-analysis?openReport=1"]);
});

test("DeepSeek consent is bound to the selected versions and consumed even on a lost receipt", async () => {
  const f = matchFormFixture({ taskId: "" });
  const consent = () => nodes(f.render()).find(node => node.type === "input" && node.props.type === "checkbox");
  const agree = () => consent().props.onChange({ target: { checked: true } });
  f.choose(f.render(), f.ResumePicker, "new-resume");
  assert.equal(consent(), undefined, "no project evidence means no AI option");
  f.choose(f.render(), f.ProjectPicker, ["new-project"]);
  agree();
  f.choose(f.render(), f.ProjectPicker, ["old-project"]);
  assert.equal(consent().props.checked, false);
  agree();
  f.choose(f.render(), f.ResumePicker, "another-resume");
  assert.equal(consent().props.checked, false);
  agree();
  const tree = f.render();
  assert.equal(f.button(tree).props.children, "确认发送并生成报告");
  assert.match(renderToStaticMarkup(tree), /可能产生费用/);
  await f.submit(tree);
  assert.equal(consent().props.checked, false);
  assert.equal(f.navigated.length, 0);
  await f.submit(f.render());
  assert.deepEqual(f.sent.map(p => [p.externalAiConsent, p.usePreviousReport]), [[true, false], [false, false]]);
});

test("a verified match blocks duplicate submissions and returning to the form starts unchecked", async () => {
  const f = matchFormFixture({ defer: true });
  f.choose(f.render(), f.ResumePicker, "new-resume");
  f.choose(f.render(), f.ProjectPicker, ["new-project"]);
  const choice = () => nodes(f.render()).find(node => node.type === "input" && node.props.type === "checkbox");
  choice().props.onChange({ target: { checked: true } });
  const tree = f.render();
  const pending = [f.submit(tree), f.submit(tree)];
  assert.equal(choice().props.checked, false);
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0], { jobId, resumeVersionId: "new-resume", projectVersionIds: ["new-project"], externalAiConsent: true, usePreviousReport: false });
  f.resolvePending("consented");
  await Promise.all(pending);
  assert.deepEqual(f.navigated, ["/tasks/consented?openReport=1"]);
  assert.equal(choice().props.checked, false);
});

test("direct match preserves optional comparison and only a matching single requirement", async () => {
  const f = matchFormFixture();
  let tree = f.render({ compareTo: "report-base", sourceRequirement: "missing-requirement" });
  f.choose(tree, f.ResumePicker, "new-resume");
  tree = f.render({ compareTo: "report-base", sourceRequirement: "missing-requirement" });
  await f.submit(tree);
  assert.deepEqual(f.navigated, ["/tasks/new-analysis?compareTo=report-base&openReport=1"]);

  tree = f.render({ compareTo: "report-base", sourceRequirement: requirementId });
  await f.submit(tree);
  assert.deepEqual(f.navigated.slice(1), [
    `/tasks/new-analysis?compareTo=report-base&sourceRequirement=${requirementId}&openReport=1`,
  ]);
  assert.deepEqual(f.sent.map(payload => [payload.externalAiConsent, payload.usePreviousReport]), [[false, false], [false, false]]);
});

test("direct match ignores a repeated submit while pending and never navigates on a missing task id", async () => {
  const pending = matchFormFixture({ defer: true });
  let tree = pending.render();
  pending.choose(tree, pending.ResumePicker, "new-resume");
  tree = pending.render();
  const first = pending.submit(tree);
  const second = pending.submit(tree);
  assert.equal(pending.sent.length, 1, "the in-flight guard blocks a second request");
  pending.resolvePending("new-analysis");
  await Promise.all([first, second]);
  assert.deepEqual(pending.navigated, ["/tasks/new-analysis?openReport=1"]);

  const missing = matchFormFixture({ taskId: "" });
  tree = missing.render();
  missing.choose(tree, missing.ResumePicker, "new-resume");
  tree = missing.render();
  await missing.submit(tree);
  assert.deepEqual(missing.sent, [{
    jobId, resumeVersionId: "new-resume", projectVersionIds: [], externalAiConsent: false, usePreviousReport: false,
  }]);
  assert.deepEqual(missing.navigated, []);
  assert.match(renderToStaticMarkup(missing.render()), /缺少任务编号/);
});

function pageFixture({ search = "", tasks = [] } = {}) {
  const replaced = [], requests = [], effects = [], refs = [];
  const queue = [...tasks];
  let current = search;
  const router = {
    replace: href => replaced.push(["replace", href]),
    push: href => replaced.push(["push", href]),
  };
  const TaskView = ({ id }) => React.createElement("div", { "data-task-view": id });
  const modules = {
    "../../styles/job-match.css": {},
    react: {
      Suspense: "suspense",
      use: value => value,
      useEffect(fn) { effects.push(fn); },
      useRef(initial) { const ref = { current: initial }; refs.push(ref); return ref; },
    },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/navigation": {
      useRouter: () => router,
      useSearchParams: () => new URLSearchParams(current),
    },
    "@/components/AccessGate": { __esModule: true, default: ({ children }) => React.createElement(React.Fragment, null, children) },
    "@/components/TaskView": { __esModule: true, default: TaskView },
    "@/lib/api/client": {
      api: {
        async getAnalysisTask(id) {
          requests.push(id);
          const next = queue.length > 1 ? queue.shift() : queue[0];
          if (next instanceof Error) throw next;
          if (typeof next === "function") return next(id);
          return next;
        },
      },
    },
    "@/lib/task-navigation": taskNavigation,
  };
  const { default: TaskPage } = loadComponent("../src/app/tasks/[id]/page.tsx", modules);
  return {
    TaskView, replaced, requests, effects,
    setSearch(value) { current = value; },
    mount(id = "task-1") {
      effects.length = 0; refs.length = 0;
      const tree = TaskPage({ params: { id } });
      assert.ok(nodes(tree).some(node => node.type === TaskView && node.props.id === id), "manual task view stays rendered as fallback");
      const suspense = nodes(tree).find(node => node.type === "suspense");
      assert.ok(suspense, "the query watcher is inside a Suspense boundary");
      const watcher = nodes(suspense).find(node => typeof node.type === "function" && node.props?.id === id);
      assert.ok(watcher, "the direct-match watcher is rendered for the task id");
      watcher.type({ id });
      return effects.map(fn => fn()).filter(Boolean);
    },
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test("task page auto-replaces a completed direct match once with the safe report link", async () => {
  const f = pageFixture({
    search: `openReport=1&compareTo=report-base&sourceRequirement=${requirementId}`,
    tasks: [{ id: "task-1", taskType: "job_match", status: "completed", reportId: "report-saved" }],
  });
  const cleanups = f.mount();
  try {
    await flush();
    assert.deepEqual(f.replaced, [["replace", `/reports/report-saved?compareBase=report-base#requirement-${requirementId}`]]);
    // Re-running the effect cannot replace a second time.
    f.effects[0]();
    await flush();
    assert.equal(f.replaced.length, 1);
    assert.equal(f.requests.length, 1);
  } finally { cleanups.forEach(fn => fn?.()); }
});

test("task page auto-opens only after a running direct match completes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = pageFixture({
    search: "openReport=1",
    tasks: [
      { id: "task-1", taskType: "job_match", status: "running", reportId: null },
      { id: "task-1", taskType: "job_match", status: "completed", reportId: "report-saved" },
    ],
  });
  const cleanups = f.mount();
  try {
    await flush();
    assert.deepEqual(f.replaced, [], "a running task never redirects");
    assert.equal(f.requests.length, 1);
    t.mock.timers.tick(1500);
    await flush();
    assert.deepEqual(f.replaced, [["replace", "/reports/report-saved"]]);
    assert.equal(f.replaced.length, 1);
  } finally { cleanups.forEach(fn => fn?.()); }
});

test("task page never auto-redirects unmarked, unrelated, failed, mismatched or invalid results", async () => {
  const cases = [
    { name: "unmarked history task", search: "compareTo=report-base", tasks: [{ id: "task-1", taskType: "job_match", status: "completed", reportId: "report-saved" }], expectRequests: 0 },
    { name: "unrelated task type", search: "openReport=1", tasks: [{ id: "task-1", taskType: "resume_parse", status: "completed", reportId: "report-saved" }], expectRequests: 1 },
    { name: "failed task", search: "openReport=1", tasks: [{ id: "task-1", taskType: "job_match", status: "failed", reportId: "report-saved" }], expectRequests: 1 },
    { name: "missing report id", search: "openReport=1", tasks: [{ id: "task-1", taskType: "job_match", status: "completed", reportId: null }], expectRequests: 1 },
    { name: "invalid report id", search: "openReport=1", tasks: [{ id: "task-1", taskType: "job_match", status: "completed", reportId: "../other" }], expectRequests: 1 },
    { name: "mismatched task id", search: "openReport=1", tasks: [{ id: "task-2", taskType: "job_match", status: "completed", reportId: "report-saved" }], expectRequests: 1 },
  ];
  for (const item of cases) {
    const f = pageFixture({ search: item.search, tasks: item.tasks });
    const cleanups = f.mount();
    try {
      await flush();
      assert.deepEqual(f.replaced, [], item.name);
      assert.equal(f.requests.length, item.expectRequests, item.name);
    } finally { cleanups.forEach(fn => fn?.()); }
  }
});

test("task page keeps the manual fallback when the task read fails", async () => {
  const f = pageFixture({ search: "openReport=1", tasks: [new Error("任务读取失败")] });
  const cleanups = f.mount();
  try {
    await flush();
    assert.deepEqual(f.replaced, []);
    assert.equal(f.requests.length, 1, "a failed read stops auto-open instead of guessing");
  } finally { cleanups.forEach(fn => fn?.()); }
});
