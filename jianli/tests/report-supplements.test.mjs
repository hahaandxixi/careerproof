import test from "node:test";
import assert from "node:assert/strict";
import { supplementSelection, toggleRequirement } from "../src/lib/report-supplements.ts";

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
