import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { extname } from "node:path";

// Resolve the same extensionless TypeScript imports as the workbench entry point.
registerHooks({
  resolve(id, context, next) {
    return next(id.startsWith(".") && !extname(id) ? id + ".ts" : id, context);
  },
});
const { recommendationCoverage } = await import("../src/lib/applicant-workbench.ts");

test("the workbench counts the first five saved judgments, including repeated skills", () => {
  const requirements = ["supported", "partial", "partial", "gap", "unsupported", "supported"]
    .map(ruleVerdict => ({ skill: "SQL", ruleVerdict, text: ruleVerdict === "gap" ? "检查重复预约" : "查询预约" }));
  assert.equal(
    recommendationCoverage({ requirements, supportedCount: 2, partialCount: 2, requirementCount: 6, gaps: [] }),
    "已覆盖 1/5 项核心要求 · 2 项部分支持 · 还需说明「检查重复预约」",
  );
});

test("saved details keep partially supported requirements out of the full count even on legacy plans", () => {
  const requirements = [{ skill: "SQL", ruleVerdict: "partial" }, { skill: "Go", ruleVerdict: "unsupported" }];
  assert.equal(
    recommendationCoverage({ requirements, supportedCount: 1, requirementCount: 2, gaps: [] }),
    "已覆盖 0/2 项核心要求 · 1 项部分支持 · 有要求暂未自动识别",
  );
});

test("a zero partial count signals a new summary and is distinct from an unknown legacy count", () => {
  const summary = { requirements: [], supportedCount: 1, requirementCount: 3, gaps: [] };
  assert.equal(recommendationCoverage({ ...summary, partialCount: 0 }), "已覆盖 1/3 项要求");
  assert.equal(recommendationCoverage({ ...summary, partialCount: 2 }), "已覆盖 1/3 项要求 · 2 项部分支持");
  for (const legacy of [summary, { ...summary, partialCount: null }]) {
    assert.match(recommendationCoverage(legacy), /1\/3 项材料里有依据（未区分完整与部分支持）/);
    assert.doesNotMatch(recommendationCoverage(legacy), /已覆盖/);
  }
});
