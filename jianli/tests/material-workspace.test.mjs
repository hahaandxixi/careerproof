import * as demoPresentation from "../src/lib/demo-display-identity.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as upload from "../src/lib/portfolio-upload.ts";
import * as contract from "../src/lib/material-upload.ts";
import * as jobReturn from "../src/lib/job-return.js";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const runtime = require("react/jsx-runtime");

// Exercise the real form submit handler with controlled hook state and an
// offline API. This is not a browser file-picker or drag-and-drop test.
function workspace(file, kind, state = {}) {
  let index = 0;
  const calls = [];
  const resumeVersions = [];
  const errors = [];
  const initial = { 1: kind === "resume" ? file : null, 2: "报名服务", 5: kind === "project" ? file : null, 17:true, 18:kind, ...state };
  const modules = { "@/lib/demo-display-identity.js":demoPresentation,
    "@/components/OverflowMenu": { __esModule: true, default: () => null },
    "./material-cards.module.css": { __esModule: true, default: {
      versionItem: "version-item", currentVersion: "current-version", historyRow: "history-row",
    } },

    react: {
      Suspense: props => props.children,
      useCallback: fn => fn, useEffect() {}, useMemo: fn => fn(),
      useRef: value => ({ current: value }),
      useState: value => {
        const key = index++;
        return [key in initial ? initial[key] : value, next => { if (key === 8 || key === 9) errors.push(next); }];
      },
    },
    "react/jsx-runtime": runtime,
    "next/link": { __esModule: true, default: props => runtime.jsx("a", props) },
    "next/navigation": { useSearchParams: () => new URLSearchParams() },
    "@/lib/job-return": jobReturn, "@/lib/job-return.js": jobReturn,
    "@/components/PortfolioJobReturnBanner": { __esModule: true, default: () => null },
    "@/components/GrowthUploadReturn": { __esModule: true, default: () => null },
    "@/components/ReportUploadReturn": { __esModule: true, default: () => null },
    "@/components/MaterialUploadIntent": { __esModule: true, default: () => null },
    "@/components/WorkbenchTabs": { __esModule: true, default: () => null },
    "@/components/ListPagination": { __esModule: true, default: () => null },
    "@/components/MaterialFileDropzone": { __esModule: true, default: () => null },
    "@/components/LoginLink": { __esModule: true, default: () => null },
    "@/components/AuthProvider": { useAuth: () => ({}) },
    "@/components/AccessGate": { ErrorNotice: () => null },
    "@/lib/portfolio-upload": upload,
    "@/lib/material-upload": contract,
    "@/lib/api/client": { errorMessage: String, api: {
      uploadResume: async (_title, selected) => { calls.push(selected); return { versionId: "v", taskId: "t" }; },
      uploadResumeVersion: async (id, title, selected, requestId) => { resumeVersions.push({ id, title, selected, requestId }); return { versionId: "v2", taskId: "t2" }; },
      createProject: async () => ({ id: "p", name: "报名服务", description: "", version: 1 }),
      uploadProjectVersion: async (_id, selected) => { calls.push(selected); return { versionId: "v", taskId: "t" }; },
      listResumes: async () => [], listProjects: async () => [],
    } },
  };
  const source = readFileSync(new URL("../src/app/portfolio/page.tsx", import.meta.url), "utf8");
  const code = transform(`${source}\nexport { PortfolioWorkspace };`, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
  const tree = mod.exports.PortfolioWorkspace({ userId: "owner" });
  function collect(node, type) {
    if (!node || typeof node !== "object") return [];
    if (Array.isArray(node)) return node.flatMap(item => collect(item, type));
    return [...(node.type === type ? [node] : []), ...collect(node.props?.children, type)];
  }
  return { tree, form: collect(tree, "form")[0], calls, resumeVersions, errors, collect };
}

test("actual upload forms accept supported uppercase image files", async () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  globalThis.window = { location: { search: "" }, sessionStorage: { setItem() {}, removeItem() {} } };
  globalThis.document = { getElementById: () => null };
  try {
    for (const kind of ["resume", "project"]) {
      const file = new File(["synthetic image"], "证明.PNG", { type: "image/png" });
      const value = workspace(file, kind);
      await value.form.props.onSubmit({ preventDefault() {} });
      assert.equal(value.calls.length, 1, `${kind}: ${value.errors.join(";")}`);
      assert.equal(value.calls[0], file);
    }
  } finally { globalThis.window = originalWindow; globalThis.document = originalDocument; }
});

test("unsupported and oversize files stop actual form handlers before API", async () => {
  for (const kind of ["resume", "project"]) {
    for (const file of [new File(["x"], "script.exe"), { name: "screen.JPG", size: 10 * 1024 * 1024 + 1 }]) {
      const value = workspace(file, kind);
      await value.form.props.onSubmit({ preventDefault() {} });
      assert.equal(value.calls.length, 0);
      assert.ok(value.errors.some(message => message.includes("格式不支持") || message.includes("10MB")));
    }
  }
});

test("returning workspace shows one current version and keeps history collapsed", () => {
  const versions = [1, 2].map(n => ({ id: `v${n}`, versionNumber: n, originalFilename: `service-v${n}.zip`, createdAt: `2026-10-${20 + n}`, status: "completed", progress: 100 }));
  const value = workspace(null, "project", { 11: [{ id: "p", name: "报名服务", description: "", versions }], 12: true,17:false });
  assert.equal(value.collect(value.tree,"form").length,0,"returning workspace does not open an upload automatically");
  const all=node=>Array.isArray(node)?node.flatMap(all):!node||typeof node!=="object"?[]:[node,...all(node.props?.children)];
  const detail = all(value.tree).find(node => node.props?.item?.versionId === "v2" && node.props?.onUploadVersion);
  assert.ok(detail);
  assert.equal(detail.props.item.filename, "service-v2.zip");
  const currentRow = all(value.tree).find(node => node.props?.["data-material-version"] === "v2");
  const savedDate = all(currentRow).find(node => node.type === "time");
  assert.equal(savedDate.props.dateTime, versions[1].createdAt);
  assert.match(savedDate.props.children, /10月\d+日/);
  assert.doesNotMatch(JSON.stringify(currentRow), /历史版本/);
  assert.ok(all(value.tree).some(node => node.props?.href === "/demo" && node.props.children === "示例材料库"));
  const card = detail.type(detail.props);
  assert.equal(card.props.id, "material-v2");
  const timeline = all(card).find(node => node.type === "ol" && node.props["aria-label"] === "版本记录");
  assert.ok(timeline);
  assert.ok(all(timeline).some(node => node.props?.["data-current"] === "true"));
  const history = all(card).find(node => node.type === "details");
  assert.ok(history);
  assert.equal(history.props.open, undefined);
  const oldRow = all(history).find(node => node.props?.item?.versionId === "v1");
  assert.ok(oldRow);
  assert.equal(oldRow.props.historical, true);
  const oldElement = oldRow.type(oldRow.props);
  assert.equal(oldElement.props.id, "material-v1");
  assert.equal(oldElement.props["data-historical"], true);
  assert.match(oldElement.props.className, /history-row/);
  for (const [element, id] of [[card, "v2"], [oldElement, "v1"]]) {
    const href = all(element).find(node => node.props?.href?.startsWith("/materials/project/")).props.href;
    assert.equal(new URL(href, "https://local.invalid").searchParams.get("materialVersion"), id);
  }
  assert.equal(all(card).find(node => node.type.name === "MaterialOverflowMenu")?.props.disabled, false);
  assert.ok(!all(oldElement).some(node => node.type.name === "MaterialOverflowMenu"));
});

test("a collapsed historic version keeps its own progress and error fields", () => {
  const versions = [
    { id: "v1", versionNumber: 1, originalFilename: "service-v1.zip", createdAt: "2026-10-21", status: "failed", progress: 42, taskId: null, currentStep: "", errorMessage: "解析超时" },
    { id: "v2", versionNumber: 2, originalFilename: "service-v2.zip", createdAt: "2026-10-22", status: "completed", progress: 100, taskId: null, currentStep: "", errorMessage: null },
  ];
  const value = workspace(null, "project", { 11: [{ id: "p", name: "报名服务", description: "", versions }], 12: true,17:false });
  const all=node=>Array.isArray(node)?node.flatMap(all):!node||typeof node!=="object"?[]:[node,...all(node.props?.children)];
  const detail = all(value.tree).find(node => node.props?.item?.versionId === "v2" && node.props?.onUploadVersion);
  assert.ok(detail);
  const card = detail.type(detail.props);
  const history = all(card).find(node => node.type === "details");
  assert.ok(history); assert.equal(history.props.open, undefined);
  const oldRow = all(history).find(node => node.props?.item?.versionId === "v1");
  assert.ok(oldRow);
  const oldElement = oldRow.type(oldRow.props);
  const progress = all(oldElement).find(node => node.props?.role === "progressbar");
  assert.ok(progress);
  assert.equal(progress.props["aria-valuenow"], 42);
  assert.ok(JSON.stringify(oldElement).includes("解析超时"));
});

test("adding materials first offers a type choice and mounts only the chosen form", () => {
  const value = workspace(null, "resume", { 12: true,18:null });
  const preparation = value.collect(value.tree, "section").find(node => node.props.id === "add-materials");
  assert.ok(preparation);
  assert.equal(value.collect(value.tree, "form").length,0);
  for(const kind of ["resume","project"])assert.equal(workspace(null,kind).collect(workspace(null,kind).tree,"form").length,1);
});

test("preparing an existing project version does not claim an upload has started", () => {
 const project={id:"existing",name:"报名服务",description:""};
 const value=workspace(null,"project",{11:[{...project,versions:[{id:"v1",versionNumber:1,status:"completed",createdAt:"2026-11-05T00:00:00Z"}]}],25:project});
 const headings=value.collect(value.tree,"h2").map(node=>node.props.children);
 assert.ok(headings.includes("上传新版本"));
 const copy=JSON.stringify(value.tree);
 assert.ok(copy.includes("报名服务"));assert.ok(copy.includes("当前第 1 版"));assert.ok(!copy.includes("正在上传到"));
 assert.ok(!copy.includes("上传材料类型"));
 assert.equal(value.calls.length,0);
});

test("an existing resume version keeps its title and submits against its real id", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = { sessionStorage: { setItem() {}, removeItem() {} } };
  try {
    const resume = { id: "resume-b", title: "同名简历", createdAt: "2026-11-05T00:00:00Z", versions: [
      { id: "resume-v1", versionNumber: 1, originalFilename: "resume.txt", status: "completed", createdAt: "2026-11-05T00:00:00Z" },
    ] };
    const file = new File(["new resume"], "resume-v2.txt");
    const value = workspace(file, "resume", { 0: resume.title, 10: [resume], 17: true, 25: resume });
    assert.ok(value.collect(value.tree, "h2").some(node => node.props.children === "上传新版本"));
    const copy = JSON.stringify(value.tree);
    assert.ok(copy.includes("同名简历"));
    assert.ok(copy.includes("当前第 1 版"));
    assert.ok(!copy.includes("简历名称"));
    await value.form.props.onSubmit({ preventDefault() {} });
    assert.equal(value.calls.length, 0, "version upload must not create a resume");
    assert.equal(value.resumeVersions.length, 1, value.errors.join(";"));
    assert.equal(value.resumeVersions[0].id, "resume-b");
    assert.equal(value.resumeVersions[0].title, "同名简历");
    assert.equal(value.resumeVersions[0].selected, file);
    assert.equal(typeof value.resumeVersions[0].requestId, "string");
  } finally { globalThis.window = originalWindow; }
});

test("completed material promotes job comparison while empty and pending work retain add-materials", () => {
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes) : !node || typeof node !== "object" ? [] : [node, ...nodes(node.props?.children)];
  const version = status => ({id:"v",versionNumber:1,originalFilename:"service.zip",createdAt:"2026-11-05T00:00:00Z",status});
  for (const status of ["completed", "pending"]) {
    const value = workspace(null, null, {11:[{id:"p",name:"报名服务",versions:[version(status)]}],12:true,17:false,18:null});
    const actions = nodes(value.tree).filter(node => node.props?.href === "/jobs").filter(node => node.props.children === "选择岗位进行对照");
    assert.equal(actions.length, status === "completed" ? 1 : 0);
    if(actions.length) assert.equal(actions[0].props.href,"/jobs");
    const add=value.collect(value.tree,"button").find(node=>node.props.children==="添加材料");
    assert.equal(add.props.className,"btn");
    assert.equal(value.calls.length,0);
  }
  const empty=workspace(null,null,{12:true,17:false,18:null});
  assert.equal(nodes(empty.tree).filter(node => node.props?.href === "/jobs").filter(node=>node.props.children==="选择岗位进行对照").length,0);
});
