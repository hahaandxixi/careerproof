// Round 10 P0-2/P1-2: a first resume uploaded from a job returns automatically
// once that same upload finishes parsing; ordinary library uploads offer an
// explicit match CTA; matching uploads keep their rapid redirect.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as jobReturn from "../src/lib/job-return.js";
import * as matchingFunnel from "../src/lib/matching-funnel.ts";
import * as upload from "../src/lib/portfolio-upload.ts";
import * as contract from "../src/lib/material-upload.ts";
import * as demoPresentation from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
const runtime = require("react/jsx-runtime");
const { transform } = require("sucrase");

let activeHooks = null;
let currentSearch = new URLSearchParams();
let currentRouter = { replace() {}, push() {} };
let currentClient = null;

const reactModule = {
  Suspense: props => props.children,
  useState: (...args) => activeHooks.useState(...args),
  useRef: (...args) => activeHooks.useRef(...args),
  useMemo: (...args) => activeHooks.useMemo(...args),
  useCallback: (...args) => activeHooks.useCallback(...args),
  useEffect: (...args) => activeHooks.useEffect(...args),
};

const api = new Proxy({}, {
  get(_target, key) {
    return (...args) => {
      const method = currentClient?.[key];
      if (typeof method !== "function") throw new Error(`unexpected api.${String(key)}`);
      return method(...args);
    };
  },
});

const modules = {
  react: reactModule,
  "react/jsx-runtime": runtime,
  "next/link": { __esModule: true, default: props => runtime.jsx("a", props) },
  "next/navigation": { useSearchParams: () => currentSearch, useRouter: () => currentRouter },
  "@/components/OverflowMenu": { __esModule: true, default: () => null },
  "@/components/LoginLink": { __esModule: true, default: () => null },
  "@/components/MaterialFileDropzone": { __esModule: true, default: () => null },
  "@/components/GrowthUploadReturn": { __esModule: true, default: () => null },
  "@/components/ReportUploadReturn": { __esModule: true, default: () => null },
  "@/components/PortfolioJobReturnBanner": { __esModule: true, default: () => null },
  "@/components/MaterialUploadIntent": { __esModule: true, default: () => null },
  "@/components/ListPagination": { __esModule: true, default: () => null },
  "@/components/AuthProvider": { useAuth: () => ({}) },
  "@/components/AccessGate": { ErrorNotice: () => null },
  "./material-cards.module.css": { __esModule: true, default: {} },
  "@/lib/demo-display-identity.js": demoPresentation,
  "@/lib/job-return.js": jobReturn,
  "@/lib/job-return": jobReturn,
  "@/lib/matching-funnel": matchingFunnel,
  "@/lib/portfolio-upload": upload,
  "@/lib/material-upload": contract,
  "@/lib/api/client": {
    api,
    bindApiSession: () => ({}),
    clearReadCache() {},
    errorMessage: reason => reason instanceof Error ? reason.message : String(reason),
  },
};

const source = readFileSync(new URL("../src/app/portfolio/page.tsx", import.meta.url), "utf8");
const pageModule = { exports: {} };
new Function("require", "module", "exports",
  transform(`${source}\nexport { PortfolioWorkspace };`, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code
)(id => { assert.ok(id in modules, `unexpected import ${id}`); return modules[id]; }, pageModule, pageModule.exports);

const same = (left, right) => !!left && !!right && left.length === right.length && left.every((value, index) => Object.is(value, right[index]));
const flat = node => {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(flat);
  return [node, ...flat(node.props?.children)];
};
const textOf = node => typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(textOf).join("")
    : node && typeof node === "object" ? textOf(node.props?.children) : "";
const buttonByText = (tree, label) => flat(tree).find(node => node.type === "button" && textOf(node).startsWith(label));
const linkByText = (tree, label) => flat(tree).find(node => node.props?.href && textOf(node) === label);

function storage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); },
  };
}

function createWorkspace({ query = "", client, matching = false, seed = {}, userId = "owner" } = {}) {
  const stateCells = [];
  const refCells = [];
  const memoCells = [];
  const callbackCells = [];
  const effectCells = [];
  let stateCursor = 0, refCursor = 0, memoCursor = 0, callbackCursor = 0, effectCursor = 0;
  let effects = [];
  let dirty = false;
  let renderUserId = userId;
  let renderMatching = matching;

  activeHooks = {
    useState(initial) {
      const index = stateCursor++;
      if (!(index in stateCells)) {
        stateCells[index] = { value: index in seed ? seed[index] : typeof initial === "function" ? initial() : initial };
      }
      const cell = stateCells[index];
      return [cell.value, next => {
        const value = typeof next === "function" ? next(cell.value) : next;
        if (!Object.is(cell.value, value)) { cell.value = value; dirty = true; }
      }];
    },
    useRef(initial) {
      const index = refCursor++;
      if (!(index in refCells)) refCells[index] = { current: initial };
      return refCells[index];
    },
    useMemo(fn, deps) {
      const index = memoCursor++;
      const previous = memoCells[index];
      if (!previous || !same(previous.deps, deps)) memoCells[index] = { value: fn(), deps };
      return memoCells[index].value;
    },
    useCallback(fn, deps) {
      const index = callbackCursor++;
      const previous = callbackCells[index];
      if (!previous || !same(previous.deps, deps)) callbackCells[index] = { value: fn, deps };
      return callbackCells[index].value;
    },
    useEffect(fn, deps) {
      const index = effectCursor++;
      const previous = effectCells[index];
      if (!previous || !same(previous.deps, deps)) {
        effects.push(() => {
          if (typeof previous?.cleanup === "function") previous.cleanup();
          effectCells[index] = { deps, cleanup: fn() };
        });
      }
    },
  };

  currentSearch = new URLSearchParams(query);
  const navigation = [];
  currentRouter = { replace(url) { navigation.push(url); }, push(url) { navigation.push(url); } };
  currentClient = client;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = { location: { search: "" }, sessionStorage: storage(), confirm: () => true };
  globalThis.document = { getElementById: () => null, addEventListener() {}, removeEventListener() {} };

  const render = () => {
    stateCursor = refCursor = memoCursor = callbackCursor = effectCursor = 0;
    return pageModule.exports.PortfolioWorkspace({ userId: renderUserId, matching: renderMatching, router: currentRouter });
  };
  const settle = async () => {
    let tree;
    for (let round = 0; round < 40; round++) {
      dirty = false;
      effects = [];
      tree = render();
      while (effects.length) effects.shift()();
      await nextTurn();
      await nextTurn();
      if (!dirty && !effects.length) return tree;
    }
    throw new Error("workspace did not settle");
  };
  const submit = async tree => {
    const form = flat(tree).find(node => node.type === "form");
    assert.ok(form, "upload form should be rendered");
    await form.props.onSubmit({ preventDefault() {} });
    return settle();
  };
  return {
    render,
    settle,
    submit,
    navigation,
    setUserId: value => { renderUserId = value; },
    unmount() {
      globalThis.window = originalWindow;
      globalThis.document = originalDocument;
    },
  };
}

const version = (overrides = {}) => ({
  id: "v1", versionNumber: 1, originalFilename: "简历.pdf", sizeBytes: 100,
  createdAt: "2026-12-19T00:00:00Z", status: "running", taskId: null,
  progress: 40, currentStep: "解析中", errorMessage: null, ...overrides,
});

const cloneData = data => ({
  resumes: data.resumes.map(resume => ({ ...resume, versions: resume.versions.map(value => ({ ...value })) })),
  projects: data.projects.map(project => ({ ...project, versions: project.versions.map(value => ({ ...value })) })),
});

function makeClient(data = { resumes: [], projects: [] }, overrides = {}) {
  const client = {
    listResumes: async () => cloneData(data).resumes,
    listProjects: async () => cloneData(data).projects,
    uploadResume: async (title, file) => {
      const next = version({ id: "new-resume-v", originalFilename: file.name });
      data.resumes.push({ id: "resume-new", title, createdAt: next.createdAt, versions: [next] });
      return { resumeId: "resume-new", versionId: next.id, taskId: null, status: "running" };
    },
    createProject: async payload => {
      data.projects.push({ id: "project-new", name: payload.name, description: payload.description, version: 1, createdAt: "2026-12-19T00:00:00Z", versions: [] });
      return { id: "project-new", name: payload.name, description: payload.description, version: 1 };
    },
    uploadProjectVersion: async projectId => {
      const next = version({ id: "new-project-v", originalFilename: "报名服务.zip" });
      const project = data.projects.find(value => value.id === projectId);
      assert.ok(project, "project should exist");
      project.versions.push(next);
      return { projectId, versionId: next.id, taskId: null, status: "running" };
    },
    ...overrides,
  };
  return { data, client };
}

const resumeSeed = () => ({ 1: new File(["synthetic resume"], "简历.pdf", { type: "application/pdf" }), 17: true, 18: "resume" });
const projectSeed = () => ({ 2: "报名服务", 5: new File(["synthetic project"], "报名服务.zip", { type: "application/zip" }), 17: true, 18: "project" });

test("a first resume uploaded from a job returns automatically once this upload parses", async () => {
  const store = makeClient();
  const h = createWorkspace({
    query: "returnJob=job-backend&add=resume&jobTitle=Python+%E5%90%8E%E7%AB%AF&projectVersionId=pv-1&projectVersionId=..%2Fbad&projectVersionId=pv-2",
    client: store.client,
    seed: resumeSeed(),
  });
  try {
    let tree = await h.settle();
    assert.deepEqual(h.navigation, [], "arrival alone never redirects");
    assert.ok(buttonByText(tree, "上传简历并返回岗位"));
    assert.equal(buttonByText(tree, "添加材料"), undefined);
    assert.equal(buttonByText(tree, "上传项目"), undefined);

    tree = await h.submit(tree);
    assert.equal(store.data.resumes[0].versions[0].status, "running");
    assert.deepEqual(h.navigation, [], "a still-running upload must not redirect");
    assert.equal(linkByText(tree, "查看该材料的匹配岗位"), undefined);

    store.data.resumes[0].versions[0].status = "completed";
    const refresh = buttonByText(tree, "刷新进度");
    refresh.props.onClick();
    tree = await h.settle();
    assert.deepEqual(h.navigation, [
      "/jobs/job-backend?resumeVersionId=new-resume-v&projectVersionId=pv-1&projectVersionId=pv-2#job-match",
    ]);

    refresh.props.onClick();
    await h.settle();
    assert.equal(h.navigation.length, 1, "one completed upload navigates once");
  } finally { h.unmount(); }
});

test("failed uploads never auto-return and the library stays usable", async () => {
  const store = makeClient();
  const h = createWorkspace({
    query: "returnJob=job-backend&add=resume",
    client: store.client,
    seed: resumeSeed(),
  });
  try {
    let tree = await h.settle();
    tree = await h.submit(tree);
    store.data.resumes[0].versions[0].status = "failed";
    buttonByText(tree, "刷新进度").props.onClick();
    tree = await h.settle();
    assert.deepEqual(h.navigation, []);
    assert.equal(linkByText(tree, "返回岗位").props.href, "/jobs/job-backend");
    buttonByText(tree, "换一份材料").props.onClick();
    tree = await h.settle();
    assert.ok(buttonByText(tree, "上传简历并返回岗位"));
    assert.equal(linkByText(tree, "查看该材料的匹配岗位"), undefined);
  } finally { h.unmount(); }
});

test("existing ready resumes, unrelated uploads and non-job contexts never auto-return", async () => {
  const existing = {
    id: "resume-old", title: "旧简历", createdAt: "2026-12-01T00:00:00Z",
    versions: [version({ id: "old-ready", status: "completed", progress: 100 })],
  };
  {
    const store = makeClient({ resumes: [existing], projects: [] });
    const h = createWorkspace({ query: "returnJob=job-backend&add=resume", client: store.client, seed: resumeSeed() });
    try {
      let tree = await h.settle();
      assert.deepEqual(h.navigation, [], "an existing ready resume alone does not navigate");
      tree = await h.submit(tree);
      store.data.resumes.find(resume => resume.id === "resume-new").versions[0].status = "completed";
      buttonByText(tree, "刷新列表").props.onClick();
      await h.settle();
      assert.deepEqual(h.navigation, [], "uploading while a ready resume already exists is not a first-resume return");
    } finally { h.unmount(); }
  }
  {
    const store = makeClient({ resumes: [existing], projects: [] });
    const h = createWorkspace({ query: "returnJob=job-backend&add=resume", client: store.client, seed: projectSeed() });
    try {
      let tree = await h.settle();
      tree = await h.submit(tree);
      store.data.projects[0].versions[0].status = "completed";
      buttonByText(tree, "刷新列表").props.onClick();
      tree = await h.settle();
      assert.deepEqual(h.navigation, [], "a project upload must not auto-return to a job");
      const cta = linkByText(tree, "查看该材料的匹配岗位");
      assert.ok(cta);
      assert.equal(cta.props.href, "/recommendations?match=1&projectVersionId=new-project-v");
    } finally { h.unmount(); }
  }
  for (const query of [
    "add=resume",
    "returnJob=..%2Fjobs&add=resume",
    "returnJob=javascript%3Aalert(1)&add=resume",
    "returnJob=job-backend",
    "returnJob=job-backend&add=resume&sourceReport=report-1",
    "returnJob=job-backend&add=resume&growthTask=task-1",
  ]) {
    const store = makeClient();
    const h = createWorkspace({ query, client: store.client, seed: resumeSeed() });
    try {
      let tree = await h.settle();
      tree = await h.submit(tree);
      store.data.resumes[0].versions[0].status = "completed";
      buttonByText(tree, "刷新列表").props.onClick();
      await h.settle();
      assert.deepEqual(h.navigation, [], query);
    } finally { h.unmount(); }
  }
});

test("a pending return is abandoned when the account changes", async () => {
  const store = makeClient();
  const h = createWorkspace({ query: "returnJob=job-backend&add=resume", client: store.client, seed: resumeSeed() });
  try {
    let tree = await h.settle();
    tree = await h.submit(tree);
    h.setUserId("another-student");
    store.data.resumes[0].versions[0].status = "completed";
    buttonByText(tree, "刷新进度").props.onClick();
    await h.settle();
    assert.deepEqual(h.navigation, []);
  } finally { h.unmount(); }
});

test("ordinary resume library uploads offer the match CTA only when the new version is ready", async () => {
  const store = makeClient();
  const h = createWorkspace({ client: store.client, seed: resumeSeed() });
  try {
    let tree = await h.settle();
    tree = await h.submit(tree);
    assert.equal(linkByText(tree, "查看该材料的匹配岗位"), undefined);
    store.data.resumes[0].versions[0].status = "completed";
    buttonByText(tree, "刷新列表").props.onClick();
    tree = await h.settle();
    const cta = linkByText(tree, "查看该材料的匹配岗位");
    assert.ok(cta);
    assert.equal(cta.props.href, "/recommendations?match=1&resumeVersionId=new-resume-v");
    assert.deepEqual(h.navigation, []);
  } finally { h.unmount(); }
});

test("matching upload keeps its rapid redirect to recommendations", async () => {
  const store = makeClient();
  store.client.uploadResume = async (title, file) => {
    const next = version({ id: "match-resume-v", originalFilename: file.name, status: "completed", progress: 100 });
    store.data.resumes.push({ id: "resume-match", title, createdAt: next.createdAt, versions: [next] });
    return { resumeId: "resume-match", versionId: next.id, taskId: null, status: "completed" };
  };
  const h = createWorkspace({
    query: "match=1&returnJob=job-backend&add=resume",
    matching: true,
    client: store.client,
    seed: { 1: new File(["synthetic resume"], "简历.pdf", { type: "application/pdf" }) },
  });
  try {
    const tree = await h.settle();
    await h.submit(tree);
    assert.deepEqual(h.navigation, ["/recommendations?match=1&resumeVersionId=match-resume-v"]);
  } finally { h.unmount(); }
});

test("portfolio upload fields keep names, the return banner stays, and WorkbenchTabs is gone", async () => {
  assert.doesNotMatch(source, /WorkbenchTabs/);
  assert.match(source, /<PortfolioJobReturnBanner resumes=\{resumes\} \/>/);
  const resumeWorkspace = createWorkspace({ client: makeClient().client, seed: resumeSeed() });
  try {
    const tree = await resumeWorkspace.settle();
    const fields = flat(tree).filter(node => node.type === "input" || node.type === "textarea");
    assert.ok(fields.length > 0);
    assert.ok(fields.every(node => node.props?.name || node.props?.id), "every form field needs a name or id");
    assert.ok(fields.some(node => node.props?.name === "resumeTitle"));
  } finally { resumeWorkspace.unmount(); }
  const projectWorkspace = createWorkspace({ client: makeClient().client, seed: projectSeed() });
  try {
    const tree = await projectWorkspace.settle();
    const fields = flat(tree).filter(node => node.type === "input" || node.type === "textarea");
    assert.ok(fields.some(node => node.props?.name === "projectName"));
    assert.ok(fields.some(node => node.props?.name === "projectDescription"));
  } finally { projectWorkspace.unmount(); }
});
