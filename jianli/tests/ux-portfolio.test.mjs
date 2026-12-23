import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import * as jobReturn from "../src/lib/job-return.js";
import * as matchingFunnel from "../src/lib/matching-funnel.ts";
import * as portfolioUpload from "../src/lib/portfolio-upload.ts";
import * as materialUpload from "../src/lib/material-upload.ts";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const runtime = require("react/jsx-runtime");

const flat = node => Array.isArray(node) ? node.flatMap(flat)
  : !node || typeof node !== "object" ? []
    : [node, ...flat(node.props?.children)];
const textOf = node => typeof node === "string" || typeof node === "number" ? String(node)
  : Array.isArray(node) ? node.map(textOf).join("")
    : node && typeof node === "object" ? textOf(node.props?.children) : "";

const version = (id, versionNumber, createdAt, overrides = {}) => ({
  id, versionNumber, originalFilename: `${id}.zip`, sizeBytes: 1024, createdAt,
  status: "completed", taskId: null, progress: 100, currentStep: null, errorMessage: null,
  ...overrides,
});

function storage() {
  const values = new Map();
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, String(value)); },
    removeItem: key => { values.delete(key); },
  };
}

function mount(data, { allowCreate = false, failFirst = false, sessionStorage = storage() } = {}) {
  const calls = { createProject: 0, uploadProjectVersion: [], uploadResumeVersion: [], archiveMaterial: [] };
  const cells = [];
  let cursor = 0;
  let dirty = false;
  let effects = [];
  const same = (a, b) => a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index]));
  const hooks = {
    Suspense: props => props.children,
    useState(initial) {
      const cell = cells[cursor++] ??= { value: initial };
      return [cell.value, next => {
        const value = typeof next === "function" ? next(cell.value) : next;
        if (!Object.is(value, cell.value)) { cell.value = value; dirty = true; }
      }];
    },
    useRef(initial) { return cells[cursor++] ??= { current: initial }; },
    useMemo(fn, deps) {
      const cell = cells[cursor++];
      if (!cell || !same(cell.deps, deps)) cells[cursor - 1] = { deps, value: fn() };
      return cells[cursor - 1].value;
    },
    useCallback(fn, deps) {
      const cell = cells[cursor++];
      if (!cell || !same(cell.deps, deps)) cells[cursor - 1] = { deps, value: fn };
      return cells[cursor - 1].value;
    },
    useEffect(fn, deps) {
      const cell = cells[cursor++];
      if (!cell || !same(cell.deps, deps)) {
        const cleanup = cell?.cleanup;
        cells[cursor - 1] = { deps };
        const slot = cells[cursor - 1];
        effects.push(() => { cleanup?.(); slot.cleanup = fn(); });
      }
    },
  };
  const client = {
    bindApiSession: () => ({ signal: new AbortController().signal }),
    clearReadCache() {},
    errorMessage: reason => reason instanceof Error ? reason.message : String(reason),
    api: {
      listResumes: async () => structuredClone(data.resumes),
      listProjects: async () => data.projects,
      archiveMaterial: async (kind, id, archived) => { calls.archiveMaterial.push([kind, id, archived]); return { archived }; },
      createProject: async ({ name, description }) => {
        calls.createProject++;
        if (!allowCreate) throw new Error("new version must target the existing project");
        const project = { id: "new", name, description, version: 1, createdAt: "2026-12-03T00:00:00Z", versions: [] };
        data.projects.push(project);
        return project;
      },
      uploadResume: async () => { throw new Error("unexpected resume upload"); },
      uploadResumeVersion: async (resumeId, file, requestId) => {
        calls.uploadResumeVersion.push([resumeId, file.name, requestId]);
        data.resumes[0].versions.unshift(version("rv3", 3, "2026-12-03T00:00:00Z", { originalFilename: file.name }));
        return { resumeId, versionId: "rv3" };
      },
      uploadProjectVersion: async (projectId, file, requestId, materialRole) => {
        calls.uploadProjectVersion.push([projectId, file, requestId, materialRole]);
        if (failFirst && calls.uploadProjectVersion.length === 1) throw new Error("上传中断");
        const next = version("v3", 3, "2026-12-03T00:00:00Z", { originalFilename: file.name, materialRole });
        data.projects.find(project => project.id === projectId)?.versions.push(next);
        return { projectId, versionId: next.id, taskId: null, status: "completed" };
      },
    },
  };
  const modules = {
    react: hooks,
    "react/jsx-runtime": runtime,
    "next/link": { __esModule: true, default: props => runtime.jsx("a", props) },
    "next/navigation": { useSearchParams: () => new URLSearchParams(""), useRouter: () => ({ replace() {}, push() {} }) },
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
    "./material-cards.module.css": { __esModule: true, default: new Proxy({}, { get: (_target, key) => String(key) }) },
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/lib/job-return.js": jobReturn,
    "@/lib/job-return": jobReturn,
    "@/lib/matching-funnel": matchingFunnel,
    "@/lib/portfolio-upload": portfolioUpload,
    "@/lib/material-upload": materialUpload,
    "@/lib/api/client": client,
  };
  const source = readFileSync(new URL("../src/app/portfolio/page.tsx", import.meta.url), "utf8");
  const mod = { exports: {} };
  new Function("require", "module", "exports",
    transform(`${source}\nexport { PortfolioWorkspace };`, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code
  )(id => { assert.ok(id in modules, `unexpected import ${id}`); return modules[id]; }, mod, mod.exports);

  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalFrame = globalThis.requestAnimationFrame;
  const frames = [];
  globalThis.window = { location: { search: "" }, sessionStorage, confirm: () => true };
  globalThis.document = { getElementById: () => null };
  globalThis.requestAnimationFrame = callback => { frames.push(callback); return frames.length; };
  const settle = async () => {
    let tree;
    for (let round = 0; round < 60; round++) {
      dirty = false;
      effects = [];
      cursor = 0;
      tree = mod.exports.PortfolioWorkspace({ userId: "owner" });
      while (effects.length) effects.shift()();
      while (frames.length) frames.shift()();
      await nextTurn();
      await nextTurn();
      if (!dirty && !effects.length) return tree;
    }
    throw new Error("workspace did not settle");
  };
  return {
    calls, settle,
    unmount() {
      globalThis.window = originalWindow;
      globalThis.document = originalDocument;
      globalThis.requestAnimationFrame = originalFrame;
    },
  };
}

test("one management area keeps preview accessible, history collapsed, and the newer version on the existing project", async () => {
  const data = {
    resumes: [{ id: "r1", title: "求职简历", createdAt: "2026-11-30T00:00:00Z", versions: [version("rv1", 1, "2026-11-30T00:00:00Z")] }],
    projects: [{
      id: "p1", name: "报名服务", description: "订单项目", version: 2, createdAt: "2026-12-01T00:00:00Z",
      versions: [version("v1", 1, "2026-12-01T00:00:00Z"), version("v2", 2, "2026-12-02T00:00:00Z")],
    }],
  };
  const h = mount(data);
  try {
    let tree = await h.settle();

    // The register only selects materials; every management control lives in the single detail pane.
    const rows = flat(tree).filter(node => node.type === "button" && node.props?.["data-material-row"]);
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(flat(row).some(node => node.props?.href?.startsWith("/materials/")), false);
      assert.doesNotMatch(textOf(row), /上传新版|查看内容|查看此版本|删除/);
    }
    const panes = flat(tree).filter(node => node.props?.item && typeof node.props?.onArchive === "function");
    assert.equal(panes.length, 1, "only one management pane is rendered");

    const card = panes[0].type(panes[0].props);
    assert.equal(card.props["aria-label"], "所选材料");
    assert.doesNotMatch(textOf(card), /参考资料|个人作品/);
    const cardNodes = flat(card);
    assert.equal(cardNodes.filter(node => node.type?.name === "MaterialOverflowMenu").length, 1);
    assert.equal(cardNodes.filter(node => node.type === "button" && textOf(node) === "上传新版").length, 1);
    const currentPreview = cardNodes.find(node => node.props?.href?.startsWith("/materials/project/v2?"));
    assert.ok(currentPreview);
    assert.match(currentPreview.props.href, /materialVersion=v2/);
    assert.match(currentPreview.props["aria-label"], /报名服务.*第 2 版/);
    const historyVersion = cardNodes.find(node => node.props?.item?.versionId === "v1" && node.props?.historical === true);
    assert.ok(historyVersion);
    const oldCardNodes = flat(historyVersion.type(historyVersion.props));
    const oldPreview = oldCardNodes.find(node => node.props?.href?.startsWith("/materials/project/v1?"));
    assert.ok(oldPreview);
    assert.match(oldPreview.props["aria-label"], /报名服务.*第 1 版/);
    assert.equal(oldCardNodes.some(node => node.type === "button" && textOf(node) === "上传新版"), false);
    assert.equal(oldCardNodes.some(node => node.type?.name === "MaterialOverflowMenu"), false);
    assert.equal(cardNodes.find(node => node.type === "details").props.open, undefined, "history starts collapsed");
    assert.match(textOf(cardNodes.find(node => node.type === "details")), /历史版本（1）/);

    // Uploading a newer version targets the existing project rather than a new one.
    const uploadButton = cardNodes.find(node => node.type === "button" && textOf(node) === "上传新版");
    uploadButton.props.onClick({ currentTarget: {} });
    tree = await h.settle();
    const heading = flat(tree).find(node => node.type === "h2" && node.props?.id === "upload-workspace-title");
    assert.equal(textOf(heading), "上传新版本");
    assert.equal(flat(tree).some(node => node.props?.name === "material-role"), false);
    const targetSummary = flat(tree).find(node => node.type === "p" && textOf(node).includes("当前第 2 版"));
    assert.ok(targetSummary);
    assert.match(textOf(targetSummary), /报名服务/);
    assert.equal(flat(tree).some(node => node.type === "input" && node.props?.name === "projectName"), false);
    const targetRow = flat(tree).find(node => node.type === "button" && node.props?.["data-material-row"] === "p1");
    assert.equal(targetRow.props["data-upload-target"], true);
    assert.match(textOf(targetRow), /当前上传目标/);
    const activePane = flat(tree).find(node => node.props?.item?.versionId === "v2" && typeof node.props?.onArchive === "function");
    assert.equal(activePane.props.isTarget, true);
    assert.equal(activePane.type(activePane.props).props["data-upload-target"], true);

    const dropzone = flat(tree).find(node => node.props?.id === "project-file");
    assert.ok(dropzone);
    dropzone.props.onChange({ name: "报名服务-v3.zip", size: 2048, type: "application/zip", lastModified: 1 });
    tree = await h.settle();
    const form = flat(tree).find(node => node.type === "form");
    assert.ok(form);
    await form.props.onSubmit({ preventDefault() {} });
    tree = await h.settle();
    assert.equal(h.calls.createProject, 0);
    assert.equal(h.calls.uploadProjectVersion.length, 1);
    const [projectId, file, , materialRole] = h.calls.uploadProjectVersion[0];
    assert.equal(projectId, "p1");
    assert.equal(file.name, "报名服务-v3.zip");
    assert.equal(materialRole, "portfolio");
  } finally { h.unmount(); }
});

test("a resume previews exact versions in place and appends only to the selected record", async () => {
  const data = {
    resumes: [{
      id: "r1", title: "求职简历", createdAt: "2026-12-01T00:00:00Z",
      versions: [version("rv1", 1, "2026-12-01T00:00:00Z"), version("rv2", 2, "2026-12-02T00:00:00Z")],
    }],
    projects: [],
  };
  const h = mount(data);
  try {
    const tree = await h.settle();
    const rows = flat(tree).filter(node => node.type === "button" && node.props?.["data-material-row"]);
    assert.equal(rows.length, 1);
    assert.doesNotMatch(textOf(rows[0]), /上传新版|查看内容|查看此版本|删除/);
    const panes = flat(tree).filter(node => node.props?.item && typeof node.props?.onArchive === "function");
    assert.equal(panes.length, 1);
    const cardNodes = flat(panes[0].type(panes[0].props));
    assert.equal(cardNodes.some(node => node.props?.href?.startsWith("/materials/")), false);
    const preview = cardNodes.find(node => node.type?.name === "ResumeContentPreview");
    assert.equal(preview.props.item.versionId, "rv2");
    const upload = cardNodes.find(node => node.type === "button" && textOf(node) === "上传新版");
    assert.ok(upload);
    const details = cardNodes.find(node => node.type === "details");
    assert.ok(details);
    assert.equal(details.props.open, undefined);
    assert.match(textOf(details), /历史版本（1）/);
    const history = flat(details).find(node => node.props?.item?.versionId === "rv1");
    const old = flat(history.type(history.props)).find(node => node.type?.name === "ResumeContentPreview");
    assert.equal(old.props.historical, true);
    assert.equal(old.props.item.versionId, "rv1");
    upload.props.onClick({ currentTarget: {} });
    const form = await h.settle();
    assert.match(textOf(form), /上传简历新版/);
    assert.equal(flat(form).find(node => node.props?.name === "resumeTitle"), undefined);
    const target = flat(form).find(node => node.props?.["data-material-row"]);
    assert.equal(target.props["data-upload-target"], true);
    const zone = flat(form).find(node => node.props?.id === "resume-file");
    zone.props.onChange(new File(["new"], "更新简历.txt", { type: "text/plain", lastModified: 2 }));
    const ready = await h.settle();
    await flat(ready).find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
    const result = await h.settle();
    assert.equal(h.calls.uploadResumeVersion.length, 1);
    const [resumeId, filename, key] = h.calls.uploadResumeVersion[0];
    assert.equal(resumeId, "r1");
    assert.equal(filename, "更新简历.txt");
    assert.match(key, /^[0-9a-f-]{36}$/);
    assert.ok(flat(result).find(node => node.props?.item?.versionId === "rv3"));
  } finally { h.unmount(); }
});

const projectFile = { name: "演示项目.zip", size: 2038, type: "application/zip", lastModified: 1 };
async function submitProject(h, tree) {
  flat(tree).find(n => n.props?.id === "project-file").props.onChange(projectFile);
  tree = await h.settle();
  await flat(tree).find(n => n.type === "form").props.onSubmit({ preventDefault() {} });
  return h.settle();
}

test("首次上传只提供未勾选的参考资料选项，默认个人作品并支持切换", async () => {
  for (const selected of [false, true]) {
    const h = mount({resumes:[],projects:[]}, { allowCreate:true });
    try {
      let tree = await h.settle();
      flat(tree).find(n => n.type === "button" && textOf(n) === "添加材料").props.onClick({ currentTarget:{} });
      tree = await h.settle();
      flat(tree).find(n => n.type === "button" && textOf(n) === "上传项目").props.onClick();
      tree = await h.settle();
      assert.doesNotMatch(textOf(tree), /材料归属|个人作品/);
      assert.match(textOf(tree), /这是参考资料/);
      const choices = flat(tree).filter(n => n.props?.name === "material-role");
      assert.equal(choices.length, 1);
      assert.equal(choices[0].props.type, "checkbox");
      assert.equal(choices[0].props.checked, false);
      flat(tree).find(n => n.props?.name === "projectName").props.onChange({target:{value:"演示项目"}});
      if (selected) choices[0].props.onChange({target:{checked:true}});
      await submitProject(h, await h.settle());
      assert.equal(h.calls.createProject, 1);
      assert.equal(h.calls.uploadProjectVersion[0][3], selected ? "reference" : "portfolio");
    } finally { h.unmount(); }
  }
});

test("更新参考项目时隐藏归属，上传失败后刷新重试仍发原归属及原请求编号", async () => {
  const data = { resumes:[], projects:[{ id:"p1", name:"原始资料", description:"参考", version:2,
    createdAt:"2026-12-01T00:00:00Z", versions:[
      version("v2", 2, "2026-12-02T00:00:00Z", {materialRole:"reference"}),
      version("v1", 1, "2026-12-01T00:00:00Z", {materialRole:"portfolio"}),
    ] }] };
  const sessionStorage = storage();
  const h = mount(data, { failFirst:true, sessionStorage });
  let request;
  try {
    let tree = await h.settle();
    const pane = flat(tree).find(n => n.props?.item?.versionId === "v2" && n.props?.onArchive);
    const detail = pane.type(pane.props);
    assert.match(textOf(detail), /参考资料/);
    assert.doesNotMatch(textOf(detail), /个人作品|第三方参考/);
    flat(detail).find(n => n.type === "button" && textOf(n) === "上传新版").props.onClick({currentTarget:{}});
    tree = await h.settle();
    assert.equal(flat(tree).some(n => n.props?.name === "material-role"), false);
    tree = await submitProject(h, tree);
    assert.match(textOf(tree), /重试上传/);
    assert.equal(h.calls.uploadProjectVersion[0][3], "reference");
    request = h.calls.uploadProjectVersion[0][2];
  } finally { h.unmount(); }
  const restored = mount(data, {sessionStorage});
  try {
    const tree = await restored.settle();
    assert.equal(flat(tree).some(n => n.props?.name === "material-role"), false);
    await submitProject(restored, tree);
    assert.equal(restored.calls.createProject, 0);
    assert.deepEqual(restored.calls.uploadProjectVersion, [["p1", projectFile, request, "reference"]]);
  } finally { restored.unmount(); }
});
