import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { EVIDENCE_FILTERS, verdictLabel, VERDICT_LABELS, reviewVerdictLabel } from "../src/lib/verdict-display.js";
import { evidenceWorkspaceSummary } from "../src/lib/evidence-workspace.ts";
import { answerAssistant, assistantCommands } from "../src/lib/bubble-assistant.ts";

const owned = [
  "lib/applicant-workbench.ts",
  "lib/evidence-workspace.ts",
  "lib/bubble-assistant.ts",
  "components/SkillRecordScope.tsx",
  "components/SkillPanorama.tsx",
  "components/ReportEvidenceTimeline.tsx",
  "components/ReportRequirementReader.tsx",
  "components/ReportHistoryCard.tsx",
  "components/ReportEvidenceWorkspace.tsx",
  "components/RecommendationResults.tsx",
  "components/ProjectExploration.tsx",
  "components/RecommendationCitations.tsx",
  "components/CareerRequirementsComparison.tsx",
];

const source = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

test("verdict labels use plain jobseeker wording without certifying ability", () => {
  assert.equal(verdictLabel("supported"), "材料里有依据");
  assert.equal(verdictLabel("verified"), "材料里有依据");
  assert.equal(verdictLabel("claimed_only"), "简历提过，项目佐证不足");
  assert.equal(verdictLabel("unsupported"), "暂未自动识别");
  assert.equal(verdictLabel("not_evaluated"), "尚未评估");
  assert.doesNotMatch(Object.values(VERDICT_LABELS).join(" "), /仅简历声明|规则暂未支持|有证据支持/);
});

test("enterprise filters and saved reviews retain their vocabulary", () => {
  assert.equal(reviewVerdictLabel("claimed_only"), "仅简历声明");
  assert.deepEqual(EVIDENCE_FILTERS.map(([, label]) => label), [
    "有证据支持", "材料待补充", "仅简历声明", "规则暂未支持",
  ]);
});

test("report workspace summary keeps caution while using plain labels", () => {
  const items = [
    { requirementId: "a", verdict: "supported", weight: 1 },
    { requirementId: "b", verdict: "claimed_only", weight: 5, requirementTitle: "Python" },
    { requirementId: "c", verdict: "supported", weight: 5, confirmationStatus: "rejected" },
  ];
  const summary = evidenceWorkspaceSummary(items);
  assert.match(summary, /3 项要求：1 项材料里有依据、1 项待补充（含简历提过，项目佐证不足）、1 项未覆盖或需复核/);
  assert.ok(!summary.includes("有证据支持"));
  assert.ok(!evidenceWorkspaceSummary([items[0]]).includes("先补"));
});

test("assistant links to project proof and report without stale pre-choice advice", async () => {
  const supplement = assistantCommands("/reports/report-1", "student")
    .find((command) => command.id === "supplement");
  assert.equal(supplement?.label, "本报告 · 补充项目证明");
  assert.equal(supplement?.href, "/reports/report-1#report-supplement");

  const readReport = async () => ({
    materials: [],
    supported: [{ requirementId: "req-0", requirementTitle: "接口", verdict: "supported" }],
    gaps: [{ requirementId: "req-1", requirementTitle: "数据库", verdict: "gap" }],
    other: [],
  });
  const answer = await answerAssistant("这份报告还缺哪些材料？", {
    pathname: "/reports/report-1", role: "student", readReport,
    searchSources: async () => { throw new Error("not expected"); },
  });
  assert.match(answer.text, /2 项要求中，1 项项目里有依据，1 项待补充（含简历提过，项目佐证不足）/);
  assert.match(answer.text, /「补充项目证明」/);
  assert.equal(answer.actions?.[0]?.actionLabel, "去补充证明");
  assert.equal(answer.actions?.[0]?.href, "/reports/report-1#report-supplement");
  assert.equal(answer.actions?.[1]?.label, "优先补充项");
  assert.equal(answer.actions?.[1]?.href, "/reports/report-1#requirement-req-1");

  const noReport = await answerAssistant("这份报告还缺哪些材料？", {
    pathname: "/reports", role: "student",
    readReport: async () => { throw new Error("not expected"); },
    searchSources: async () => { throw new Error("not expected"); },
  });
  assert.match(noReport.text, /「补充项目证明」/);
  assert.doesNotMatch(noReport.text, /按需补证|先选|规则|AI/);
  assert.deepEqual(noReport.actions?.map(({ id, href }) => [id, href]), [["reports", "/reports"]]);
});

test("owned surfaces use the new copy and keep chart labels concise", () => {
  for (const file of owned) {
    const text = source(file);
    assert.doesNotMatch(text, /按需补证|仅简历声明|规则暂未支持|有证据支持/, file);
  }
  assert.match(source("lib/applicant-workbench.ts"), /材料里有依据/);
  assert.match(source("components/ReportHistoryCard.tsx"), /简历提过，项目佐证不足/);
  assert.match(source("components/ReportHistoryCard.tsx"), /title=\{spokenLabel\(row\)\}/);
  assert.match(source("components/ReportRequirementReader.tsx"), /材料里有依据/);
  for (const file of ["ReportRequirementReader", "RequirementSupplement", "SkillPanoramaTable"]) {
    assert.match(source(`components/${file}.tsx`), /applicantRequirementLabel\(item\)/);
  }
  assert.match(source("lib/report-workspace.ts"), /case "unsupported": return "暂未自动识别"/);
  assert.match(source("components/ReportEvidenceWorkspace.tsx"), /暂未自动识别，请人工核对岗位要求和已保存材料/);
  assert.match(source("components/ReportEvidenceTimeline.tsx"), /简历提过，项目佐证不足/);
  assert.match(source("components/RecommendationResults.tsx"), /简历提过，项目佐证不足/);
  assert.match(source("components/RecommendationResults.tsx"), /暂未自动识别/);
  assert.match(source("components/ProjectExploration.tsx"), /项目里有依据/);
  assert.match(source("components/RecommendationCitations.tsx"), /项目里有依据/);
  assert.match(source("components/CareerRequirementsComparison.tsx"), /项目里有依据/);
  assert.match(source("components/SkillRecordScope.tsx"), /项目里有依据/);
  const panorama = source("components/SkillPanorama.tsx");
  assert.match(panorama, /<SkillRecordScope skill=\{selectedSkill\}/);
  assert.match(panorama, /claimed_only: "简历写过"/);
  assert.match(panorama, /unsupported: "未识别"/);
  assert.doesNotMatch(panorama, /缺项目佐证|缺项目经验|可定位引用/);
  assert.match(panorama, /说说你在哪个项目里用过、做了什么/);
  assert.match(panorama, /第三方参考，不计评级/);
  assert.match(source("components/ProjectExploration.tsx"), /参考材料与图片不计入/);
});
