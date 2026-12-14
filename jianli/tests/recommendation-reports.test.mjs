import assert from "node:assert/strict";
import test from "node:test";
import { recommendationReports, recommendationVersions } from "../src/lib/recommendation-reports.ts";
import { reportBackLink, reportVersionHref } from "../src/lib/report-navigation.ts";
import { recommendationJobReturnHref } from "../src/lib/recommendation-selection.ts";

const materials = [
  { kind: "resume", id: "resume", versionNumber: 1, contentHash: "resume-hash" },
  { kind: "project", id: "project", versionNumber: 2, contentHash: "project-hash", materialRole: "portfolio" },
];
const requirements = [
  { text: "写查询", skill: "SQL", weight: 2, isRequired: true },
  { text: "写统计", skill: "SQL", weight: 1, isRequired: false },
];

function fixture() {
  const calls = [];
  const result = { materials: structuredClone(materials), recommendations: [
    { jobId: "job", jobTitle: "测试岗位", requirements: structuredClone(requirements), requirementCount: 2 },
  ] };
  const live = { id: "job", requirements: requirements.map((row, index) => ({
    id: "r" + index, rawText: row.text, skillName: row.skill, weight: row.weight, isRequired: row.isRequired,
  })).reverse() };
  const summary = { id: "current", jobId: "job", jobTitle: "测试岗位", materials: structuredClone(materials).reverse() };
  const report = { ...structuredClone(summary), items: requirements.map((row, index) => ({
    requirementId: "r" + index, requirementTitle: row.text, skill: row.skill, weight: row.weight,
  })) };
  const pages = [[{ ...summary, jobId: "other" }, { ...summary, materials: [materials[0]] }],
    [summary, { ...summary, id: "older" }]];
  const controller = new AbortController();
  const readers = {
    async listReports(page, size, filters) {
      assert.equal(size, 100);
      assert.deepEqual(filters, { scope: "product", view: "reports" });
      calls.push("history-" + page);
      return { items: pages[page - 1], pageSize: 2, page, total: 4 };
    },
    async getJob(id) { calls.push("job-" + id); return live; },
    async getReport(id) { calls.push("report-" + id); return report; },
  };
  return { result, summary, live, report, calls, readers, controller,
    read: () => recommendationReports(result, readers, controller.signal) };
}

test("old recommendation without IDs joins every requirement through the job and reads one exact report", async () => {
  const f = fixture();
  assert.deepEqual([...await f.read()], [["job", "current"]]);
  assert.deepEqual(f.calls, ["history-1", "history-2", "job-job", "report-current"]);
});

test("a different version, role, hash, duplicate project or partial material list cannot be substituted", async () => {
  for (const patch of [{ id: "other" }, { materialRole: "reference" }, { contentHash: "other" }, { versionNumber: 1 }]) {
    const f = fixture();
    Object.assign(f.result.materials[1], patch);
    assert.equal((await f.read()).size, 0);
    assert.deepEqual(f.calls, ["history-1", "history-2"]);
  }
  for (const invalid of [[], [materials[1]], [...materials, materials[1]], [...materials, materials[0]]]) {
    assert.equal(recommendationVersions(invalid), null);
  }
});

test("changed, duplicated, truncated or ambiguous requirements never inherit a report", async () => {
  for (const change of [
    job => { job.requirementsTruncated = true; },
    job => { job.requirementCount = 3; },
    job => { job.requirements[1] = job.requirements[0]; },
    job => { job.requirements[1].requirementId = "other"; },
    job => { job.requirements[0].text += " "; },
    job => { job.requirements[0].skill = "other"; },
    job => { job.requirements[0].weight++; },
    job => { job.requirements[0].isRequired = false; },
  ]) {
    const f = fixture();
    change(f.result.recommendations[0]);
    assert.equal((await f.read()).size, 0);
    assert.ok(!f.calls.some(call => call.startsWith("report-")));
  }
});

test("the actual report must still have identical IDs, materials and requirement fields", async () => {
  for (const change of [
    report => { report.jobId = "other"; },
    report => { report.id = "other"; },
    report => { report.materials[1].id = "other"; },
    report => { report.items[1].requirementId = "r0"; },
    report => { report.items[1].requirementTitle = "changed"; },
    report => { report.items[1].weight++; },
    report => { report.items.pop(); },
  ]) {
    const f = fixture();
    change(f.report);
    assert.equal((await f.read()).size, 0);
  }
  const f = fixture();
  f.readers.getJob = async () => { f.controller.abort(); return f.live; };
  assert.equal((await f.read()).size, 0);
  assert.ok(!f.calls.includes("report-current"));
});

test("report back link accepts only bounded recommendation list or saved plan origins", () => {
  for (const origin of [{ currentRecommendations: true }, { planId: "saved" }, { taskId: "aabbccdd-aaaa-aaaa-aaaa-aaaaaaaaaaaa" }]) {
    const from = recommendationJobReturnHref("job", "resume", ["project"], {
      ...origin, jobsContext: "q=Python", workbenchOrigin: "/applications?q=SQL#workspace-career-plan",
    });
    const report = new URL(reportVersionHref("report", from), "http://localhost");
    assert.deepEqual(reportBackLink(report.searchParams.get("from")), { href: from, label: "推荐岗位" });
  }
  for (const bad of ["https://other.invalid/recommendations?resumeVersionId=cv#recommendation-job-job",
    "/recommendations?resumeVersionId=cv&from=https://other.invalid#recommendation-job-job",
    "/recommendations?resumeVersionId=cv&returnPlan=a&returnTask=b#plan-job-job",
    "/recommendations?resumeVersionId=cv#plan-job-job", "/recommendations?resumeVersionId=cv&next=x#recommendation-job-job"]) {
    assert.equal(reportBackLink(bad).href, "/reports");
  }
});
