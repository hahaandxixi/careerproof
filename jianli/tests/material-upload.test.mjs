import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import {
  MATERIAL_ACCEPT, materialFileError, materialFileSize, materialFileType,
  pickMaterialFile, latestMaterialVersions, materialSelectionChanged, materialVersionTime,
  uploadedMaterialFromQuery, growthUploadReturnHref,
} from "../src/lib/material-upload.ts";

test("browser suffix and byte contract matches the backend including uppercase images", () => {
  const allowed = ["pdf", "docx", "txt", "png", "jpg", "jpeg", "webp", "bmp"];
  for (const kind of ["resume", "project"]) {
    assert.deepEqual(MATERIAL_ACCEPT[kind].split(","), (kind === "project" ? ["zip", ...allowed] : allowed).map(ext => `.${ext}`));
    for (const ext of allowed) {
      assert.equal(materialFileError(kind, { name: `proof.${ext.toUpperCase()}`, size: 10 * 1024 * 1024 }), "");
      assert.match(materialFileError(kind, { name: `proof.${ext}`, size: 10 * 1024 * 1024 + 1 }), /10MB/);
    }
    for (const name of ["bad.exe", "bad.png.exe", "no-extension", "bad.", "bad.svg", "bad.gif"]) assert.match(materialFileError(kind, { name, size: 1 }), /格式不支持/);
  }
  assert.match(materialFileError("resume", { name: "proof.ZIP", size: 1 }), /格式不支持/);
  assert.equal(materialFileError("project", { name: "proof.ZIP", size: 30 * 1024 * 1024 }), "");
  assert.match(materialFileError("project", { name: "proof.zip", size: 30 * 1024 * 1024 + 1 }), /30MB/);
});

test("same-name projects keep separate latest roles and histories by stable identity",()=>{
 const rows=[{kind:"project",resourceId:"reference",versionNumber:1,materialRole:"portfolio"},{kind:"project",resourceId:"reference",versionNumber:2,materialRole:"reference"},{kind:"project",resourceId:"personal",versionNumber:1,materialRole:"portfolio"}];
 const latest=latestMaterialVersions(rows);
 assert.equal(latest.find(r=>r.resourceId==="reference").materialRole,"reference");
 assert.equal(latest.find(r=>r.resourceId==="personal").materialRole,"portfolio");
 assert.equal(rows.length,3);
});

test("only valid source timestamps are displayed; missing history never becomes now", () => {
  assert.equal(materialVersionTime(), null);
  assert.equal(materialVersionTime(""), null);
  assert.equal(materialVersionTime("not-a-date"), null);
  assert.match(materialVersionTime("2026-10-22T08:15:00+08:00"), /2026/);
});

test("single file selection rejects multiple files without choosing an arbitrary first one", () => {
  const a = new File(["a"], "A.JPG"); const b = new File(["b"], "B.JPG");
  assert.deepEqual(pickMaterialFile("resume", [a]), { file: a, error: "" });
  assert.equal(pickMaterialFile("resume", [a, b]).file, null);
  assert.match(pickMaterialFile("resume", [a, b]).error, /每次请选择一个/);
  assert.equal(pickMaterialFile("resume", []).file, null);
  assert.match(materialFileType(a), /JPG.*未提供 MIME/);
  assert.equal(materialFileSize(1024), "1.0 KB");
  assert.equal(materialFileSize(2 * 1024 * 1024), "2.0 MB");
});

test("latest upload summaries keep independent resume/project identities and pending newest versions", () => {
  const rows = [{ kind: "project", resourceId: "same", versionNumber: 1 }, { kind: "resume", resourceId: "same", versionNumber: 1 }, { kind: "project", resourceId: "same", versionNumber: 3, status: "pending" }, { kind: "project", resourceId: "same", versionNumber: 2 }];
  const frozen = structuredClone(rows);
  assert.deepEqual(latestMaterialVersions(rows).map(row => [row.kind, row.versionNumber]), [["project", 3], ["resume", 1]]);
  assert.deepEqual(rows, frozen);
});

test("proposed material versions are compared against server-saved identities, not filenames/order", () => {
  const saved = [{ kind: "resume", id: "r1" }, { kind: "project", id: "p1" }, { kind: "project", id: "p2" }];
  assert.equal(materialSelectionChanged(saved, "r1", ["p2", "p1"]), false);
  assert.equal(materialSelectionChanged(saved, "r1", ["p2", "p3"]), true);
  assert.equal(materialSelectionChanged(saved, "r2", ["p1", "p2"]), true);
  assert.equal(materialSelectionChanged([], "r1", []), true);
  assert.equal(materialSelectionChanged([], "", []), false);
});

test("returned upload uses only a validated hint and does not encode selection/save actions", () => {
  const versionId = "22222222-2222-2222-2222-222222222222";
  const value = { kind: "project", versionId };
  assert.deepEqual(uploadedMaterialFromQuery(new URLSearchParams({ uploadedKind: "project", uploadedVersion: versionId })), value);
  assert.equal(uploadedMaterialFromQuery(new URLSearchParams({ uploadedKind: "company", uploadedVersion: versionId })), null);
  assert.equal(uploadedMaterialFromQuery(new URLSearchParams({ uploadedKind: "resume", uploadedVersion: "../../foreign" })), null);
  assert.equal(growthUploadReturnHref("owned-task", value), `/growth/owned-task?uploadedKind=project&uploadedVersion=${versionId}`);
  assert.equal(growthUploadReturnHref("owned-task"), "/growth/owned-task");
});

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const runtime = require("react/jsx-runtime");
const contract = await import("../src/lib/material-upload.ts");
function loadComponent(path, modules) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => { assert.ok(id in modules, id); return modules[id]; }, mod, mod.exports);
  return mod.exports;
}
function find(node, predicate) {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) return node.map(value => find(value, predicate)).find(Boolean);
  return predicate(node) ? node : find(node.props?.children, predicate);
}

test("real dropzone shares chooser/drop validation and retains a native keyboard file input", () => {
  const component = loadComponent("../src/components/MaterialFileDropzone.tsx", {
    react: { useState: value => [value, () => {}], useRef: () => ({ current: null }), useEffect() {} }, "react/jsx-runtime": runtime, "@/lib/material-upload": contract,
    "@/lib/demo-display-identity.js": demoPresentation,
  }).default;
  const changes = []; const errors = [];
  const tree = component({ id: "proof", kind: "project", file: null, target: "报名服务 · 新版本", onChange: value => changes.push(value), onError: value => errors.push(value) });
  const input = find(tree, node => node.type === "input");
  assert.equal(input.props.type, "file"); assert.equal(input.props.disabled, false);
  assert.equal(input.props.tabIndex, undefined);
  assert.match(input.props.className, /\bpeer\b.*\bsr-only\b/);
  assert.equal(input.props["aria-describedby"], "proof-help proof-filename proof-selected");
  const picker = value => find(value, node => node.type === "label" && node.props.className.includes("peer-focus-visible:outline"));
  assert.equal(picker(tree).props.htmlFor, input.props.id);
  assert.ok(find(picker(tree), node => node.props?.children === "选择文件"));
  assert.equal(find(tree, node => node.props?.id === "proof-filename").props.children, "未选择任何文件");
  assert.equal(input.props.required, undefined); // dropping must not be blocked by an empty native FileList
  const file = new File(["pixels"], "proof.WEBP", { type: "image/webp" });
  input.props.onChange({ target: { files: [file] } }); assert.equal(changes.at(-1), file);
  let prevented = 0;
  tree.props.onDrop({ preventDefault() { prevented++; }, dataTransfer: { files: [file] } });
  assert.equal(prevented, 1); assert.equal(changes.at(-1), file);
  tree.props.onDrop({ preventDefault() {}, dataTransfer: { files: [file, file] } });
  assert.equal(changes.at(-1), null); assert.match(errors.at(-1), /每次请选择一个/);
  const disabled = component({ id: "proof", kind: "project", file: null, target: "报名服务", disabled: true, onChange() { assert.fail("disabled drop must not select"); }, onError() { assert.fail("disabled drop must not change errors"); } });
  disabled.props.onDrop({ preventDefault() {}, dataTransfer: { files: [file] } });
  const sample = new File(["resume"], "演示学生（合成演示）.pdf");
  const preview = component({ id: "proof", kind: "resume", file: sample, target: "简历", onChange: assert.fail, onError: assert.fail });
  for (const [zone, kind] of [[tree, "project"], [preview, "resume"]]) {
    const details = find(zone, node => node.type === "details");
    assert.equal(details.props.open, undefined);
    assert.equal(find(details, node => node.type === "summary").props.children[0].trim(), "支持格式与大小");
    assert.equal(find(details, node => node.props?.id === "proof-help").props.children, contract.MATERIAL_CONSTRAINTS[kind]);
  }
  const invalid = component({ id: "proof", kind: "resume", file: null, target: "简历", error: "文件超过 10MB", onChange: assert.fail, onError: assert.fail });
  assert.equal(find(invalid, node => node.props?.role === "alert").props.children, "文件超过 10MB");
  assert.ok(!find(find(invalid, node => node.type === "details"), node => node.props?.role === "alert"));
  const visiblePicker = picker(preview);
  const { renderToStaticMarkup } = require("react-dom/server");
  const html = renderToStaticMarkup(visiblePicker);
  assert.match(html, /重新选择文件.*林知远\.pdf/);
  assert.doesNotMatch(html, /演示学生|合成演示/);
  for (const id of find(preview, node => node.type === "input").props["aria-describedby"].split(" ")) {
    assert.ok(find(preview, node => node.props?.id === id), id);
  }
});

test("real returned-version review highlights only current owned data and never selects or saves", () => {
  const versionId = "22222222-2222-2222-2222-222222222222";
  let calls = 0;
  const projectPicker = () => null; const resumePicker = () => null;
  const review = loadComponent("../src/components/GrowthUploadReturn.tsx", {
    "react/jsx-runtime": runtime,
    "next/link": { __esModule: true, default: props => runtime.jsx("a", props) },
    "next/navigation": { useSearchParams: () => new URLSearchParams({ uploadedKind: "project", uploadedVersion: versionId }) },
    "@/lib/material-upload": contract,
    "@/lib/demo-display-identity.js": demoPresentation,
    "./ResumeVersionPicker": { __esModule: true, default: resumePicker },
    "./ProjectVersionPicker": { __esModule: true, default: projectPicker },
  }).GrowthMaterialReview;
  const projects = [{ id: "p", name: "报名服务（离线合成）", versions: [{ id: versionId, versionNumber: 2, originalFilename: "service.zip", status: "completed", createdAt: "2026-10-22T08:15:00+08:00" }] }];
  const props = { resumes: [], projects, resumeId: "", projectIds: [], onResumeChange() { calls++; }, onProjectsChange() { calls++; } };
  const tree = review(props);
  const picker = find(tree, node => node.type === projectPicker);
  assert.deepEqual(picker.props.selectedIds, []);
  assert.equal(picker.props.highlightedVersionId, versionId);
  const { renderToStaticMarkup } = require("react-dom/server");
  assert.match(renderToStaticMarkup(tree), /刚上传：报名服务 · 第 2 版.*service.zip.*尚未加入当前选择/);
  assert.match(renderToStaticMarkup(tree), /<time dateTime="2026-10-22T08:15:00\+08:00">上传于 .*2026/);
  const foreign = review({ ...props, projects: [] });
  assert.equal(find(foreign, node => node.type === projectPicker).props.highlightedVersionId, undefined);
  assert.match(renderToStaticMarkup(foreign), /尚未在当前账号材料列表中找到/);
  assert.equal(calls, 0);
});

test("project picker highlights returned versions, distinguishes namesakes and only omits the retired diagram", async () => {
  const pickerLogic = await import("../src/lib/material-picker.ts");
  const projects = [{ id: "p", name: "作品", versions: [
    { id: "old", versionNumber: 1, status: "completed", originalFilename: "old.zip" },
    { id: "new", versionNumber: 2, status: "completed", originalFilename: "new.zip", createdAt: "2026-10-22T08:15:00+08:00" },
  ] }];
  function picker(query, selectedIds = [], rows = projects, highlightedVersionId = "new", includeHistory = false) {
    let index = 0;
    const component = loadComponent("../src/components/ProjectVersionPicker.tsx", {
      "./RecommendationMaterialInfo": {},
      "./RecommendationProjectPicker": {},
      react: { useState: () => [index++ === 0 ? query : includeHistory, () => {}] },
      "react/jsx-runtime": runtime, "next/link": { __esModule: true, default: props => runtime.jsx("a", props) },
      "@/lib/material-upload": contract, "@/lib/material-picker": pickerLogic, "@/app/demo/samples.json": { __esModule: true, default: [] },
      "@/lib/demo-display-identity.js": demoPresentation,
    }).default;
    return component({ projects: rows, selectedIds, onChange() { assert.fail("render must not select"); }, highlightedVersionId });
  }
  const { renderToStaticMarkup } = require("react-dom/server");
  const tree = picker("");
  assert.equal(find(tree, node => node.type === "details").props.open, true);
  const html = renderToStaticMarkup(tree);
  assert.match(html, /第 2 版.*刚上传.*尚未选择/);
  assert.doesNotMatch(html, /checked=""/);
  assert.doesNotMatch(html, /new\.zip|已解析/);
  assert.doesNotMatch(renderToStaticMarkup(picker("old.zip")), /第 2 版/);
  const selectedTree = picker("", ["new"]);
  const selectedSummary = renderToStaticMarkup(find(selectedTree, node => node.props?.["aria-label"] === "已选项目版本"));
  assert.match(selectedSummary, /作品 · 第 2 版/);
  assert.doesNotMatch(selectedSummary, /new\.zip|<time|已解析|上传于/);
  const duplicate = { ...projects[0], id: "duplicate", versions: [{ ...projects[0].versions[1], id: "another", originalFilename: "another.zip" }] };
  const sameName = renderToStaticMarkup(picker("", ["new"], [...projects, duplicate]));
  assert.match(sameName, /new\.zip.*2026/);
  assert.match(sameName, /another\.zip.*2026/);
  const diagram = {
    id: "568fe744-0286-4fa1-b7c0-3a6414737b8f", name: "报名服务架构图",
    versions: [{ ...projects[0].versions[0], id: "retired", originalFilename: "architecture.png" }],
  };
  const namesake = { ...diagram, id: "different-project", versions: [{ ...diagram.versions[0], id: "retained" }] };
  const unchanged = structuredClone([diagram, namesake]);
  assert.doesNotMatch(renderToStaticMarkup(picker("architecture.png", [], [diagram], "new", true)), /报名服务架构图/);
  const matching = renderToStaticMarkup(picker("architecture.png", [], [diagram, namesake]));
  assert.match(matching, /选择或更换项目版本 · 1 个项目/);
  assert.equal(matching.match(/报名服务架构图/g)?.length, 1);
  const saved = picker("", ["retired"], [diagram]);
  const savedSelection = find(saved, node => node.props?.["aria-label"] === "已选项目版本");
  assert.match(renderToStaticMarkup(savedSelection), /报名服务架构图 · 第 1 版/);
  assert.ok(find(savedSelection, node => node.type === "button"));
  assert.match(renderToStaticMarkup(picker("", [], [diagram], "retired")), /刚上传 · 尚未选择/);
  assert.deepEqual([diagram, namesake], unchanged);
});

const pickerLogic = await import("../src/lib/material-picker.ts");
const { renderToStaticMarkup } = require("react-dom/server");
const pickerRows = Array.from({ length: 11 }, (_, i) => ({
  id: `project${i}`, name: i < 2 ? "任务管理 API" : `作品${i}`,
  versions: [1, 2, 3].map(n => ({
    id: `p${i}v${n}`, versionNumber: n, originalFilename: `file-${i}-${n}.zip`,
    status: n === 3 ? "running" : "completed", sizeBytes: 213,
    createdAt: `2026-10-${11 + i}T08:15:00+08:00`,
  })),
}));

function recommendationPicker(initialIds, projects = pickerRows) {
  const state = [], changes = [];
  let index = 0;
  const modules = {
    react: { useId: () => "title", useRef(value) { return state[index++] ??= { current: value }; }, useState(value) {
      const slot = index++;
      return [state[slot] ?? value, next => { state[slot] = next; }];
    } },
    "react/jsx-runtime": runtime, "next/link": { __esModule: true, default: "a" },
    "@/lib/material-upload": contract, "@/lib/material-picker": pickerLogic,
    "@/lib/demo-display-identity.js": demoPresentation,
    "@/app/demo/samples.json": { __esModule: true, default: [] },
    "./RecommendationProjectPicker.module.css": {},
  };
  modules["./RecommendationMaterialInfo"] = loadComponent("../src/components/RecommendationMaterialInfo.tsx", {
    ...modules, react: require("react"),
  });
  modules["./RecommendationProjectPicker"] = loadComponent("../src/components/RecommendationProjectPicker.tsx", modules);
  const picker = loadComponent("../src/components/ProjectVersionPicker.tsx", modules).default;
  function render() {
    index = 0;
    const view = picker({ compact: true, recommendation: true, projects,
      selectedIds: changes.at(-1) ?? initialIds, onChange: ids => changes.push(ids) });
    return view.type(view.props);
  }
  function row(id) {
    const item = find(render(), node => node.props?.project?.id === id);
    return item.type(item.props);
  }
  function search(value) {
    find(render(), node => node.props?.type === "search").props.onChange({ target: { value } });
  }
  return { render, row, changes, search };
}

test("recommendation picker uses one searchable list, dates for namesakes and only completed versions", () => {
  const { render, row, changes } = recommendationPicker(["p1v2"]);
  const html = renderToStaticMarkup(render());
  assert.equal(html.match(/<ul /g)?.length, 1);
  assert.equal(html.match(/<li>/g)?.length, 11);
  assert.match(html, /已选 1 \/ 10 个版本/);
  assert.match(html, /任务管理 API 10\/11 v2/);
  assert.match(html, /任务管理 API 10\/12 v2/);
  assert.equal(find(row("project2"), node => node.props?.type === "checkbox").props["aria-label"], "作品2 v2");
  assert.doesNotMatch(renderToStaticMarkup(find(row("project2"), node => node.type === "label")), /10\/13|08:15/);
  assert.doesNotMatch(html, /已选项目版本|可选项目|v3|0\.0 KB/);
  assert.match(html, /213 B/);
  find(render(), node => node.props?.type === "search").props.onChange({ target: { value: "FILE-0-1.zip" } });
  assert.equal(renderToStaticMarkup(render()).match(/<li>/g)?.length, 1);
  const checkbox = find(row("project0"), node => node.props?.type === "checkbox");
  assert.match(checkbox.props["aria-label"], /v1$/);
  assert.deepEqual(changes, []);
  checkbox.props.onChange({ target: { checked: true } });
  assert.deepEqual(changes, [["p1v2", "p0v1"]]);
});

test("a filtered search offers one project action, retains the query and restores focus after the last toggle", t => {
  const frames = [];
  const previous = globalThis.requestAnimationFrame;
  globalThis.requestAnimationFrame = fn => frames.push(fn);
  t.after(() => {
    if (previous === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = previous;
  });
  const { render, row, changes, search } = recommendationPicker(["p0v2", "p1v2"]);
  const doc = { body: {} };
  const group = find(render(), node => node.props?.role === "group");
  group.props.ref.current = { ownerDocument: doc };
  find(group, node => node.key === "未选").props.onClick();
  search("任务管理");
  const empty = () => find(render(), node => node.props?.className === "rec-empty");
  assert.match(renderToStaticMarkup(empty()), /匹配的 2 个项目都已选。/);
  assert.equal(renderToStaticMarkup(empty()).match(/<button/g)?.length, 1);
  assert.equal(frames.length, 0);
  function reveal(filter, query) {
    const action = find(empty(), node => node.type === "button");
    assert.equal(action.props.children, "查看" + filter + "项目");
    action.props.onClick();
    const tree = render();
    assert.equal(find(tree, node => node.props?.type === "search").props.value, query);
    assert.equal(find(tree, node => node.key === filter).props["aria-pressed"], true);
    assert.doesNotMatch(renderToStaticMarkup(tree), /查看已选项目|查看未选项目|清除搜索/);
    doc.activeElement = doc.body;
    const checkbox = { focus() { doc.activeElement = checkbox; } };
    find(tree, node => node.type === "ul").props.ref.current = { ownerDocument: doc, querySelector(selector) {
      assert.match(selector, /input:enabled/);
      return checkbox;
    } };
    frames.shift()();
    assert.equal(doc.activeElement, checkbox);
  }
  reveal("已选", "任务管理");
  search("file-0-1.zip");
  assert.match(renderToStaticMarkup(row("project0")), />匹配 v1 · 已选 v2</);
  assert.deepEqual(changes, []);
  const active = { isConnected: true, ownerDocument: doc };
  doc.activeElement = active;
  find(row("project0"), node => node.props?.type === "checkbox").props.onChange({ target: { checked: false } });
  active.isConnected = false;
  doc.activeElement = doc.body;
  assert.match(renderToStaticMarkup(empty()), /匹配的 1 个项目未选。/);
  const next = { focus() { doc.activeElement = next; } };
  find(empty(), node => node.type === "button").props.ref.current = next;
  frames.shift()();
  assert.equal(doc.activeElement, next);
  reveal("未选", "file-0-1.zip");
  assert.deepEqual(changes, [["p1v2"]]);
});

test("clearing a miss restores just the input and does not add actions for an empty filter without a query", () => {
  const { render, changes, search } = recommendationPicker([]);
  const input = find(render(), node => node.props?.type === "search");
  let focused = 0;
  input.props.ref.current = { focus() { focused++; } };
  find(render(), node => node.key === "已选").props.onClick();
  search("missing.zip");
  const empty = find(render(), node => node.props?.className === "rec-empty");
  assert.equal(find(empty, node => node.props?.role === "status").props.children, "没有找到匹配的项目。");
  assert.equal(renderToStaticMarkup(empty).match(/<button/g)?.length, 1);
  assert.equal(focused, 0);
  find(empty, node => node.props?.children === "清除搜索").props.onClick();
  assert.equal(focused, 1);
  assert.equal(find(render(), node => node.props?.type === "search").props.value, "");
  assert.equal(find(render(), node => node.key === "已选").props["aria-pressed"], true);
  assert.match(renderToStaticMarkup(render()), /没有已选项目。/);
  assert.doesNotMatch(renderToStaticMarkup(render()), /查看已选项目|查看未选项目|清除搜索/);
  assert.deepEqual(changes, []);
});

test("search in an empty library keeps the upload link instead of reporting a miss", () => {
  const { render, search } = recommendationPicker([], []);
  search("missing.zip");
  const html = renderToStaticMarkup(render());
  assert.match(html, /还没有可选项目。.*href="\/portfolio".*上传材料/);
  assert.doesNotMatch(html, /没有找到匹配的项目|清除搜索|查看已选项目|查看未选项目/);
});

test("a filename hit shows the old upload alongside the selected version without switching it", () => {
  const projects = structuredClone(pickerRows);
  projects[0].versions[0].createdAt = "2026-10-09T14:05:00";
  projects[0].versions[0].materialRole = "reference";
  projects[1].versions[0].originalFilename = "file-0-1.zip";
  const { render, row, changes, search } = recommendationPicker(["p0v2"], projects);
  search(" FILE-0-1.ZIP ");
  assert.equal(renderToStaticMarkup(render()).match(/<li>/g)?.length, 2);
  const first = row("project0");
  assert.equal(find(first, node => node.type === "select").props.value, "p0v2");
  assert.equal(find(first, node => node.props?.type === "checkbox").props.checked, true);
  assert.match(renderToStaticMarkup(first), />匹配 v1 · 已选 v2</);
  const info = renderToStaticMarkup(find(first, node => node.props?.detailLabel));
  assert.match(info, /任务管理 API · 10\/11，匹配 v1 · 已选 v2/);
  assert.match(info, /popover="auto".*popoverTargetAction="hide"/i);
  assert.match(info, /v1　匹配搜索.*该版未选.*file-0-1\.zip · 2026\/10\/09 14:05 · 213 B · 第三方参考，不计入个人评级/);
  assert.match(info, /v2<\/b> · 本次已选.*file-0-2\.zip/);
  assert.doesNotMatch(info, /file-1-|10\/12/);
  const second = renderToStaticMarkup(find(row("project1"), node => node.props?.detailLabel));
  assert.match(second, /任务管理 API · 10\/12，匹配 v1 · 未选/);
  assert.doesNotMatch(second, /v2|10\/09|第三方参考/);
  search("第 1 版");
  assert.match(renderToStaticMarkup(row("project0")), />匹配 v1 · 已选 v2</);
  assert.deepEqual(changes, []);
});

test("one matching selection keeps its detail and accessible label without repeating the version in the row", () => {
  const { row, search, changes } = recommendationPicker(["p0v1", "p1v2"]);
  search("file-0-1.zip");
  const html = renderToStaticMarkup(row("project0"));
  assert.doesNotMatch(html, />匹配 v1 · 已选 v1</);
  assert.match(html, /aria-label="查看任务管理 API · 10\/11，匹配 v1 · 已选 v1的材料详情"/);
  assert.match(html, /v1　匹配搜索.*本次已选.*file-0-1\.zip/);
  assert.deepEqual(changes, []);
});

test("an exact filename inside a project title still identifies its upload without narrowing the options", () => {
  const projects = structuredClone(pickerRows.slice(0, 1));
  projects[0].name = "old.zip 重构项目";
  projects[0].versions[0].originalFilename = "old.zip";
  projects[0].versions[1].originalFilename = "new.zip";
  for (const ids of [["p0v2"], []]) {
    const { row, changes, search } = recommendationPicker(ids, projects);
    search(" OLD.ZIP ");
    const result = row("project0");
    const select = find(result, node => node.type === "select");
    assert.equal(select.props.value, ids[0] ?? "p0v1");
    assert.match(renderToStaticMarkup(select), /value="p0v2".*value="p0v1"/);
    assert.equal(find(result, node => node.props?.type === "checkbox").props.checked, !!ids.length);
    const info = renderToStaticMarkup(find(result, node => node.props?.detailLabel));
    assert.match(info, /v1　匹配搜索.*该版未选.*old\.zip/);
    if (ids.length) assert.match(info, /v2<\/b> · 本次已选.*new\.zip/);
    for (const title of ["重构项目", "old"]) {
      search(title);
      assert.doesNotMatch(renderToStaticMarkup(row("project0")), /匹配|本次已选|该版未选/);
    }
    assert.deepEqual(changes, []);
  }
});

test("an unchecked preview outside the filename hits appears once after them and stays unselected", () => {
  const projects = structuredClone(pickerRows.slice(0, 1));
  projects[0].name = "old.zip 重构项目";
  projects[0].versions[0].originalFilename = "old.zip";
  projects[0].versions[1].originalFilename = "new.zip";
  const { row, search, changes } = recommendationPicker([], projects);
  search("old.zip");
  const preview = value => find(row("project0"), node => node.type === "select").props.onChange({ target: { value } });
  const details = () => renderToStaticMarkup(find(row("project0"), node => node.props?.detailLabel));
  preview("p0v2");
  const info = details();
  assert.match(info, /v1　匹配搜索.*该版未选.*old\.zip.*v2<\/b> · 预览中，未选.*new\.zip/);
  assert.equal(info.match(/<p /g)?.length, 2);
  assert.doesNotMatch(info, /本次已选|v3/);
  assert.equal(find(row("project0"), node => node.props?.type === "checkbox").props.checked, false);
  preview("p0v1");
  assert.equal(details().match(/<p /g)?.length, 1);
  assert.doesNotMatch(details(), /预览中|new\.zip|本次已选/);
  assert.deepEqual(changes, []);
});

test("two uploads sharing an exact filename in the title both match once, even when one is selected", () => {
  const projects = structuredClone(pickerRows.slice(0, 1));
  projects[0].name = "任务管理 old.zip 第 1 版";
  for (const version of projects[0].versions) version.originalFilename = "old.zip";
  const { row, changes, search } = recommendationPicker(["p0v2"], projects);
  search("old.zip");
  const result = row("project0");
  assert.match(renderToStaticMarkup(result), />匹配 v2、v1 · 已选 v2</);
  const info = renderToStaticMarkup(find(result, node => node.props?.detailLabel));
  assert.equal(info.match(/匹配搜索/g)?.length, 2);
  assert.match(info, /v2　匹配搜索.*本次已选.*v1　匹配搜索.*该版未选/);
  assert.doesNotMatch(info, /v3/);
  search("第 1 版");
  assert.match(renderToStaticMarkup(row("project0")), />匹配 v1 · 已选 v2</);
  search("任务管理");
  assert.doesNotMatch(renderToStaticMarkup(row("project0")), /匹配|本次已选|该版未选/);
  assert.deepEqual(changes, []);
});

test("matching and selected versions share one project detail, ordinary rows keep their own controls", () => {
  const projects = structuredClone(pickerRows);
  projects[0].versions.push({ ...projects[0].versions[1], id: "p0v4", versionNumber: 4, originalFilename: "latest.zip" });
  const { row, changes, search } = recommendationPicker(["p0v4", "p1v2", "p0v2"], projects);
  search("file-0-");
  const result = row("project0");
  const html = renderToStaticMarkup(result);
  assert.equal(html.match(/checked=""/g)?.length, 2);
  assert.equal(html.match(/popover="auto"/g)?.length, 1);
  assert.match(html, />匹配 v2、v1 · 已选 v4、v2</);
  const info = renderToStaticMarkup(find(result, node => node.props?.detailLabel));
  assert.match(info, /v2　匹配搜索.*本次已选.*v1　匹配搜索.*该版未选.*v4<\/b> · 本次已选/);
  for (const filename of ["file-0-1.zip", "file-0-2.zip", "latest.zip"]) assert.equal(info.split(filename).length, 2);
  assert.doesNotMatch(info, /v3|file-1-|file-0-3/);
  for (const query of ["任务管理 API", "   ", ""]) {
    search(query);
    const normal = renderToStaticMarkup(row("project0"));
    assert.equal(normal.match(/popover="auto"/g)?.length, 2);
    assert.doesNotMatch(normal, /匹配|该版未选|本次已选/);
  }
  assert.deepEqual(changes, []);
});

test("recommendation search uses displayed filenames and excludes hidden and unfinished uploads", () => {
  const projects = structuredClone(pickerRows.slice(0, 2));
  projects[0].id = "568fe744-0286-4fa1-b7c0-3a6414737b8f";
  const longName = "source".repeat(25) + ".zip";
  projects[1].versions[0].originalFilename = "演示学生（合成演示）-" + longName;
  const { render, changes, search } = recommendationPicker(["p0v2"], projects);
  for (const query of ["file-0-1", "file-1-3", "合成演示"]) {
    search(query);
    assert.match(renderToStaticMarkup(render()), /没有找到匹配的项目/);
  }
  search("林知远-");
  const html = renderToStaticMarkup(render());
  assert.ok(html.includes("林知远-" + longName));
  assert.doesNotMatch(html, /演示学生|合成演示|file-0-|file-1-3/);
  assert.deepEqual(changes, []);
});

test("preview, explicit add and in-place replacement preserve unrelated version IDs", () => {
  const { row, changes } = recommendationPicker(["p2v1"]);
  const choose = value => find(row("project0"), node => node.type === "select").props.onChange({ target: { value } });
  choose("p0v1");
  assert.deepEqual(changes, []);
  find(row("project0"), node => node.props?.type === "checkbox").props.onChange({ target: { checked: true } });
  assert.deepEqual(changes.at(-1), ["p2v1", "p0v1"]);
  choose("p0v2");
  assert.deepEqual(changes.at(-1), ["p2v1", "p0v2"]);
  choose("add:p0v1");
  assert.deepEqual(changes.at(-1), ["p2v1", "p0v2", "p0v1"]);
  const both = row("project0");
  assert.equal(renderToStaticMarkup(both).match(/checked=""/g)?.length, 2);
  find(both, node => node.props?.type === "checkbox").props.onChange({ target: { checked: false } });
  assert.deepEqual(changes.at(-1), ["p2v1", "p0v1"]);
});

test("only same-day namesakes need a time and their date stays fixed when previewing an older version", () => {
  const projects = structuredClone(pickerRows);
  projects[0].versions[1].createdAt = "2026-10-17T08:59:00";
  projects[1].versions[1].createdAt = "2026-10-17T14:05:00";
  const { row } = recommendationPicker([], projects);
  const label = id => find(row(id), node => node.props?.type === "checkbox").props["aria-label"];
  assert.equal(label("project0"), "任务管理 API 10/17 08:59 v2");
  assert.equal(label("project1"), "任务管理 API 10/17 14:05 v2");
  find(row("project0"), node => node.type === "select").props.onChange({ target: { value: "p0v1" } });
  assert.equal(label("project0"), "任务管理 API 10/17 08:59 v1");
});

test("namesake minute collisions keep the same filename and ordinal in the filtered replacement dialog", () => {
  const projects = structuredClone(pickerRows);
  projects[1].versions[1].createdAt = projects[0].versions[1].createdAt;
  const { render, row } = recommendationPicker(Array.from({ length: 10 }, (_, i) => `p${i}v2`), projects);
  const labels = ["project0", "project1"].map(id => find(row(id), node => node.props?.type === "checkbox").props["aria-label"]);
  assert.match(labels[0], /file-0-2.zip · 同名项目 1/);
  assert.match(labels[1], /file-1-2.zip · 同名项目 2/);
  find(render(), node => node.props?.type === "search").props.onChange({ target: { value: "作品10" } });
  find(row("project10"), node => node.props?.["aria-label"]?.endsWith("替换一个已选版本")).props.onClick();
  const dialog = renderToStaticMarkup(find(render(), node => node.type === "dialog"));
  for (const label of labels) assert.ok(dialog.includes(label));
});

test("a full selection swaps directly, and a different project replaces only the chosen item", () => {
  const initial = Object.freeze(Array.from({ length: 10 }, (_, i) => `p${i}v2`));
  const { render, row, changes } = recommendationPicker(initial);
  const picker = find(row("project0"), node => node.type === "select");
  assert.doesNotMatch(renderToStaticMarkup(picker), /加选/);
  picker.props.onChange({ target: { value: "p0v1" } });
  assert.deepEqual(changes, [["p0v1", ...initial.slice(1)]]);
  find(render(), node => node.props?.type === "search").props.onChange({ target: { value: "作品10" } });
  const extra = row("project10");
  assert.equal(find(extra, node => node.props?.type === "checkbox").props.disabled, true);
  find(extra, node => node.props?.["aria-label"]?.endsWith("替换一个已选版本")).props.onClick();
  assert.equal(changes.length, 1);
  const dialog = find(render(), node => node.type === "dialog");
  assert.equal(renderToStaticMarkup(dialog).match(/移出并替换/g)?.length, 10);
  find(dialog, node => node.key === "p1v2").props.onClick();
  assert.deepEqual(changes.at(-1), ["p0v1", "p10v2", ...initial.slice(2)]);
});

