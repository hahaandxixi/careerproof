import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as material from "../src/lib/material-upload.ts";
import * as portfolio from "../src/lib/portfolio-upload.ts";
import { supplementSelection, toggleRequirement } from "../src/lib/report-supplements.ts";

test("选文件时优先使用点击的要求，取消后仍能从当前要求批量添加", () => {
  const require = createRequire(import.meta.url);
  const { transform } = require("sucrase");
  const React = require("react");
  const cells = [];
  let cursor = 0;
  const hooks = {
    useRef(current) { return cells[cursor++] ??= { current }; },
    useState(initial) {
      const i = cursor++;
      return [cells[i] ??= initial, value => cells[i] = typeof value === "function" ? value(cells[i]) : value];
    },
    useEffect() {},
  };
  const modules = {
    react: hooks, "react/jsx-runtime": require("react/jsx-runtime"), "next/link": {}, "@/lib/api/client": {},
    "@/lib/material-upload": material, "@/lib/portfolio-upload": portfolio, "@/lib/report-follow-up": {},
    "@/lib/report-supplements": { supplementSelection, toggleRequirement }, "./ReportSupplementUpload.module.css": {},
  };
  const source = readFileSync(new URL("../src/components/ReportSupplementUpload.tsx", import.meta.url), "utf8");
  const uploadModule = { exports: {} };
  new Function("require", "module", "exports", transform(source, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code)(key => modules[key], uploadModule, uploadModule.exports);
  const items = ["保存", "查询"].map(title => ({ skill: "SQL", requirementId: title, requirementTitle: title }));
  const nodes = node => React.isValidElement(node) ? [node, ...React.Children.toArray(node.props.children).flatMap(nodes)] : [];
  const render = () => {
    cursor = 0;
    return nodes(uploadModule.exports.default({ report: { id: "r", materials: [], items }, items, target: items[0], userId: "me",
      renderItem: (_, button) => button }));
  };
  let controls = render();
  const limits = controls.find(node => node.type === "details");
  assert.equal(limits.props.open, undefined);
  assert.ok(nodes(limits).some(node => node.type === "summary" && node.props.children[0].trim() === "支持格式与大小"));
  assert.ok(nodes(limits).some(node => node.props.children === material.MATERIAL_CONSTRAINTS.project));
  assert.ok(controls.some(node => node.props.children === "每批最多 10 份。原报告与投递不变。"));
  const input = controls.find(node => node.props.type === "file");
  let opens = 0;
  input.props.ref.current = { click() { opens++; }, closest() { return null; } };
  const choose = () => controls.find(node => node.props["aria-label"] === "上传证明 · SQL · 查询").props.onClick();
  const add = name => {
    controls.find(node => node.props.type === "file").props.onChange({ target: { files: [new File(["record"], name)] } });
    controls = render();
  };
  const checked = () => controls.filter(node => node.props.type === "checkbox").map(node => node.props.checked);
  choose();
  add("query.txt");
  assert.deepEqual(checked(), [false, true]);
  choose(); // 取消文件对话框，没有触发 change
  controls.find(node => node.props.children === "继续添加").props.onClick();
  add("save.txt");
  assert.deepEqual(checked(), [false, true, true, false]);
  assert.equal(opens, 3);
  add("empty.exe");
  assert.ok(controls.some(node => node.props.role === "alert" && node.props.children.includes("文件格式不支持")));
  assert.deepEqual(checked(), [false, true, true, false]);
});

test("一个文件关联多项，切换勾选不修改其他项", () => {
  const current = ["sql", "python"];
  assert.deepEqual(toggleRequirement(current, "pytest"), ["sql", "python", "pytest"]);
  assert.deepEqual(toggleRequirement(current, "sql"), ["python"]);
  assert.deepEqual(current, ["sql", "python"]);
});

test("补充多文件重评只带入已解析的最新版本，保留其他项目", () => {
  const base = ["old", "another"];
  const saved = [
    { projectId: "p", projectVersionId: "two", versionNumber: 2, status: "completed" },
    { projectId: "proof", projectVersionId: "tests", versionNumber: 1, status: "completed" },
    { projectId: "p", projectVersionId: "three", versionNumber: 3, status: "completed" },
    { projectId: "p", projectVersionId: "four", versionNumber: 4, status: "failed" },
  ];
  const projects = [{id: "p", versions: [{id: "old"}, {id: "two"}]}];
  assert.deepEqual(supplementSelection(base, saved, projects), ["another", "three", "tests"]);
  assert.deepEqual(base, ["old", "another"]);
});
