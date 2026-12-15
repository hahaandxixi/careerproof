/// <reference types="node" />
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { extname } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

registerHooks({
  resolve(id, context, next) {
    return next(id.startsWith(".") && !extname(id) ? id + ".ts" : id, context);
  },
});
const { createWorkbenchSummary, skippedProjectNotice } = await import("../src/lib/applicant-workbench.ts");

/** @typedef {Pick<import("../src/lib/api/domain.ts").JobRecommendationResult, "skippedProjectCount">} Recommendation */
/** @typedef {Pick<import("../src/lib/api/domain.ts").CareerPlanResult, "skippedProjectCount">} Plan */

test("legacy recommendations and plans keep missing and null skipped counts unknown", () => {
  /** @type {Recommendation[]} */
  const legacy = [{}, { skippedProjectCount: null }];
  /** @type {Plan[]} */
  const plans = legacy;
  for (const result of plans) assert.equal(skippedProjectNotice(result.skippedProjectCount), "");
  assert.equal(skippedProjectNotice(), "");
});

test("fresh results only show a notice for projects actually skipped", () => {
  assert.equal(skippedProjectNotice(0), "");
  assert.equal(skippedProjectNotice(2), "已跳过 2 份不可用的项目材料");
});

test("the workbench preserves unknown counts separately from an explicit zero", async () => {
  const createdAt = "2026-12-12T00:00:00Z";
  const version = {
    id: "v", versionNumber: 1, status: "completed", createdAt, originalFilename: null,
    sizeBytes: null, taskId: null, progress: null, currentStep: null, errorMessage: null,
  };
  for (const count of [{}, { skippedProjectCount: null }, { skippedProjectCount: 0 }, { skippedProjectCount: 2 }]) {
    const payload = { primaryDirection: null, summary: "", materials: [], recommendations: [], ...count };
    const workbench = createWorkbenchSummary({
      listResumes: async () => [], listProjects: async () => [],
      listReports: async () => ({ items: [], total: 0, page: 1, pageSize: 1 }),
      recommendJobs: async () => payload,
    }, new AbortController().signal);
    await workbench.setMaterials([{ id: "r", title: "履历", createdAt, versions: [version] }], []);
    const result = workbench.getSnapshot().recommendation;
    assert.ok(result);
    assert.equal(Object.hasOwn(result, "skippedProjectCount"), Object.hasOwn(count, "skippedProjectCount"));
    assert.equal(result.skippedProjectCount, count.skippedProjectCount);
  }
});

test("both result types and the notice accept these cases with strict null checks", () => {
  const file = fileURLToPath(import.meta.url);
  const program = ts.createProgram([file], {
    allowJs: true, checkJs: true, strictNullChecks: true, noEmit: true, skipLibCheck: true,
    module: ts.ModuleKind.Preserve, target: ts.ScriptTarget.ES2022, allowImportingTsExtensions: true,
  });
  const diagnostics = program.getSemanticDiagnostics(program.getSourceFile(file));
  assert.deepEqual(diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), []);
});
