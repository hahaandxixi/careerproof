import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const component = name => readFileSync(new URL("../src/components/" + name + ".tsx", import.meta.url), "utf8");

test("opening a report has no AI generation controls, dangling consent link or automatic external request", () => {
  const detail = component("ReportDetail");
  const paper = component("ReportPaperHeader");
  const supplement = component("RequirementSupplement");
  for (const source of [detail, paper, supplement]) {
    assert.doesNotMatch(source, /<ReportExplanation\b|report-explanation|\/explanation\b|externalAiConsent|usePreviousReport|同意发送并生成解读|解读缺口|本次未获得可用的 AI 解读/);
  }
  assert.doesNotMatch(component("TaskView"), /#report-explanation/);
  for (const part of ["ReportRequirementReading", "ReportEvidenceWorkspace", "RequirementSupplementTarget", "ReportSupplementUpload", "ReportAuthorization"]) {
    assert.ok(detail.includes("<" + part), part);
  }
});
