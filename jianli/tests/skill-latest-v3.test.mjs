import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as panorama from "../src/lib/skill-panorama.ts";

const { buildSkillPanorama, currentJobContexts, skillJobMeasure, skillRecordMeasure } = panorama;
const require = createRequire(import.meta.url), React = require("react");
const { renderToStaticMarkup } = require("react-dom/server"), { transform } = require("sucrase");
const modules = {
  react: React, "react/jsx-runtime": require("react/jsx-runtime"), "@/lib/skill-panorama": panorama,
  "./SkillPanorama.module.css": { __esModule: true, default: new Proxy({}, { get: (_, key) => key }) },
};
const compiled = { exports: {} };
new Function("require", "module", "exports", transform(
  readFileSync(new URL("../src/components/SkillRecordScope.tsx", import.meta.url), "utf8"),
  { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true },
).code)(id => modules[id], compiled, compiled.exports);
const SkillRecordScope = compiled.exports.default;

const item = (id, skill, verdict, extra = {}) => ({ requirementId: id, skill, verdict, requirementTitle: id, ...extra });
const report = (id, jobId, createdAt, items, extra = {}) => ({
  id, candidateId: "owner", jobId, jobTitle: "同名岗位", createdAt, materials: [], items, ...extra,
});
const pythonSkill = (reports) => buildSkillPanorama(reports).skills.find(skill => skill.name === "Python");
const markup = skill => renderToStaticMarkup(React.createElement(SkillRecordScope, { skill }));

test("server latest flag wins over a newer unflagged report in the same job", () => {
  const flagged = report("r-old", "job-a", "2026-01-05T00:00:00Z", [item("r1", "Python", "supported")], { isLatestForJob: true });
  const newer = report("r-new", "job-a", "2026-03-05T00:00:00Z", [item("r1", "Python", "gap")], { isLatestForJob: false });
  const other = report("r-other", "job-b", "2026-02-05T00:00:00Z", [item("r1", "python", "claimed_only")]);
  const skill = pythonSkill([newer, flagged, other]);
  const { current, omitted } = currentJobContexts(skill.contexts);
  assert.deepEqual(current.map(context => [context.jobId, context.reportId]), [["job-a", "r-old"], ["job-b", "r-other"]]);
  assert.equal(omitted, 1);
  assert.deepEqual(skillJobMeasure(skill), { supported: 1, total: 2, review: 0, unassessed: 0, jobs: 2, omitted: 1 });
});

test("without flags the newest loaded report per jobId is current, never merged by shared title", () => {
  const older = report("older", "job-x", "2026-01-01T00:00:00Z", [item("a", "Python", "gap")]);
  const newest = report("newest", "job-x", "2026-04-01T00:00:00Z", [item("a", "Python", "supported")]);
  const twin = report("twin", "job-y", "2026-03-01T00:00:00Z", [item("a", "Python", "unsupported")]);
  const skill = pythonSkill([older, twin, newest]);
  const { current } = currentJobContexts(skill.contexts);
  assert.deepEqual(current.map(context => context.reportId), ["newest", "twin"]);
  assert.equal(new Set(skill.contexts.map(context => context.jobId)).size, 2);
  assert.equal(skillJobMeasure(skill).omitted, 1);
});

test("unknown and not-evaluated records have their own count", () => {
  const mixed = report("mixed", "job-u", "2026-01-01T00:00:00Z", [
    item("a", "Python", "supported"), item("b", "Python", "unknown"), item("c", "Python", "not_evaluated"),
  ]);
  assert.deepEqual(skillJobMeasure(pythonSkill([mixed])), { supported: 1, total: 1, review: 0, unassessed: 2, jobs: 1, omitted: 0 });
  const blank = report("blank", "job-v", "2026-01-01T00:00:00Z", [item("a", "Python", "unknown")]);
  assert.equal(skillJobMeasure(pythonSkill([blank])).total, 0);
  const unsupportedOnly = report("only", "job-w", "2026-01-01T00:00:00Z", [item("a", "Python", "unsupported")]);
  assert.equal(skillJobMeasure(pythonSkill([unsupportedOnly])).total, 0);
});

test("several requirements for one skill inside one current report each count once", () => {
  const current = report("r", "job-r", "2026-01-01T00:00:00Z", [
    item("a", "Python", "supported", { confirmationStatus: "rejected" }), item("b", "Python", "gap"),
  ]);
  assert.deepEqual(skillJobMeasure(pythonSkill([current])), { supported: 1, total: 2, review: 1, unassessed: 0, jobs: 1, omitted: 0 });
});

test("per-job counts distinguish latest requirements from all loaded records", () => {
  const old = report("old", "job-l", "2026-01-01T00:00:00Z", [item("a", "Python", "gap")]);
  const current = report("new", "job-l", "2026-02-01T00:00:00Z", [item("a", "Python", "supported")]);
  const other = report("other", "job-o", "2026-01-01T00:00:00Z", [item("a", "Python", "unsupported")]);
  const skill = pythonSkill([old, current, other]);
  assert.equal(skill.contexts.length, 3);
  assert.deepEqual(skillRecordMeasure(skill), { supported: 1, total: 3, review: 0, unassessed: 1 });
  assert.deepEqual(skill.jobMeasure, { supported: 1, total: 1, review: 0, unassessed: 1, jobs: 2, omitted: 1 });
});

test("the selected skill keeps current and older records separate even with multiple jobs", () => {
  const old = report("old", "job-p", "2026-01-01T00:00:00Z", [item("a", "Python", "gap")]);
  const current = report("cur", "job-p", "2026-02-01T00:00:00Z", [item("a", "Python", "supported")]);
  const sql = report("sql", "job-s", "2026-02-01T00:00:00Z", [item("a", "SQL", "supported")]);
  const pytest = report("pytest", "job-t", "2026-02-01T00:00:00Z", [item("a", "pytest", "supported")]);
  const skills = buildSkillPanorama([old, current, sql, pytest]).skills;
  const html = markup(skills.find(skill => skill.key === "python"));
  assert.match(html, /Python · 当前 1 个岗位 · 1 项要求 · 项目里有依据 1 项 · 旧报告另有 1 条/);
  assert.doesNotMatch(html, /%|占比|<svg/);
  assert.doesNotMatch(html, /未识别或未核对 0 条|需复核 0 条/);
});

test("a single skill shows unassessed and review counts without a second indicator", () => {
  const old = report("old", "job-p", "2026-01-01T00:00:00Z", [item("a", "Python", "gap")]);
  const current = report("cur", "job-p", "2026-02-01T00:00:00Z", [item("a", "Python", "supported")]);
  current.items[0].confirmationStatus = "rejected";
  current.items.push(item("b", "Python", "unknown"));
  const html = markup(pythonSkill([old, current]));
  assert.doesNotMatch(html, /<svg|%|占比/);
  assert.match(html, /项目里有依据 1 项 · 未识别或未核对 1 条 · 需复核 1 条 · 旧报告另有 1 条/);
});

test("the scope note states the current-report rule without claiming unloaded history", () => {
  const old = report("old", "job-p", "2026-01-01T00:00:00Z", [item("a", "Python", "gap")]);
  const current = report("cur", "job-p", "2026-02-01T00:00:00Z", [item("a", "Python", "supported")]);
  const html = markup(pythonSkill([old, current]));
  assert.match(html, /优先看标为“最新”的报告/);
  assert.match(html, /旧报告另有 1 条/);
  assert.match(html, /同一项要求只算一次/);
  assert.doesNotMatch(html, /全部历史/);
});

test("a superseded skill remains available as evidence without being treated as current", () => {
  const old = report("old", "job", "2026-01-01T00:00:00Z", [item("a", "Python", "supported")]);
  const fresh = report("new", "job", "2026-02-01T00:00:00Z", [item("b", "SQL", "gap")]);
  const skill = buildSkillPanorama([old, fresh]).skills.find(s => s.key === "python");
  assert.equal(skill.jobMeasure.total, 0);
  assert.equal(skill.jobMeasure.omitted, 1);
  assert.equal(skill.contexts[0].reportId, "old");
});

test("four pytest reports for three jobs yield two supported current requirements", () => {
  const reports = ["gap", "supported", "supported", "gap"].map((verdict, i) =>
    report("r" + i, ["one", "one", "two", "three"][i], "2026-01-0" + (i+1) + "T00:00:00Z",
      [item("a", "pytest", verdict)]));
  const skill = buildSkillPanorama(reports).skills[0];
  assert.equal(skill.jobMeasure.jobs, 3);
  assert.equal(skill.jobMeasure.supported, 2);
  assert.equal(skill.jobMeasure.total, 3);
  assert.equal(skillRecordMeasure(skill).supported, 2);
  assert.equal(skillRecordMeasure(skill).total, 4);
});
