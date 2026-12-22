import test from "node:test";
import assert from "node:assert/strict";
import { skillIdentity, buildSkillPanorama, compareJobSkills } from "../src/lib/skill-panorama.ts";
import { careerRequirementRows } from "../src/lib/career-plan-display.ts";

const req = (requirementId, skill, verdict = "gap") => ({ requirementId, skill, verdict, requirementTitle: requirementId });
const report = (jobId, items, extra = {}) => ({ jobId, jobTitle: "同名岗位", id: "report-" + jobId,
  createdAt: "2026-01-01", isLatestForJob: true, items, materials: [], ...extra });

test("whole-label spellings converge without guessing from shared text", () => {
  for (const [name, ...variants] of [
    ["JavaScript", "JS", "ｊＳ"], ["Node.js", "NODEJS", "Node JS"],
    ["Vue", "VueJS", "vue.js"], ["React", "react.js"], ["Spring Boot", "SpringBoot", "Ｓｐｒｉｎｇ　Boot"],
    ["Kubernetes", "K8s"], ["数据清洗", "Data  Cleaning"], ["PostgreSQL", "Postgres"],
  ]) {
    for (const variant of variants) assert.deepEqual(skillIdentity(variant), { name, key: name.toLowerCase() });
  }
  const names = ["SQL", "MySQL", "数据库设计", "C", "C#", "C++", "Java", "JS", "React", "React Native",
    "Vue", "Vue 3", "JS / TS", "统计", "数据分析", "数据清洗", "活动策划", "运营策划"];
  assert.equal(new Set(names.map(name => skillIdentity(name).key)).size, names.length);
});

test("shared name never transfers evidence between jobs or drops independent requirements", () => {
  const a = report("a", [req("1", "JS", "supported"), req("2", "JavaScript"), req("3", "SQL"), req("4", "")]);
  const b = report("b", [req("1", "JavaScript", "claimed_only"), req("2", "MySQL", "unsupported")]);
  const old = report("b", [req("old", "SQL", "supported")], { id: "old", isLatestForJob: false });
  const source = [old, a, b, a];
  const snapshot = structuredClone(source);
  const view = buildSkillPanorama(source);
  const result = compareJobSkills(view.skills, "a", "b");
  assert.deepEqual(result.shared.map(row => row.skill.name), ["JavaScript"]);
  const [js] = result.shared;
  assert.deepEqual(js.a.map(row => row.item.verdict), ["supported", "gap"]);
  assert.deepEqual(js.b.map(row => row.item.verdict), ["claimed_only"]);
  assert.deepEqual(js.a.map(row => row.item.skill), ["JS", "JavaScript"]);
  assert.equal(js.skill.jobMeasure.jobs, 2);
  assert.equal(js.skill.jobMeasure.supported, 1);
  assert.equal(js.skill.jobMeasure.total, 3);
  assert.deepEqual(result.onlyA.map(row => row.skill.name), ["SQL"]);
  assert.deepEqual(result.onlyB.map(row => row.skill.name), ["MySQL"]);
  assert.equal(view.unclassified.length, 1);
  assert.equal(view.contextCount, 7);
  assert.deepEqual(source, snapshot);
});

test("no intersection and no false promotion when latest report is unavailable", () => {
  const view = buildSkillPanorama([
    report("a", [req("1", "JS")]), report("b", [req("1", "SQL")]),
    report("c", [req("1", "JS")], { isLatestForJob: false }),
  ]);
  assert.equal(view.currentReports.length, 2);
  assert.equal(view.skills[0].jobMeasure.jobs, 1);
  assert.equal(view.skills[0].jobMeasure.omitted, 1);
  assert.equal(compareJobSkills(view.skills, "a", "b").shared.length, 0);
});

test("career plan aligns aliases but requires equal text, weight, mandatory status and verdict for exact equality", () => {
  const role = (jobId, skill, changes = {}) => ({ jobId, requirementCount: 1, requirements: [
    { skill, text: "找出异常记录", weight: 2, isRequired: true, ruleVerdict: "gap", ...changes },
  ] });
  const a = role("a", "Postgres");
  const rows = changes => careerRequirementRows([a, role("b", "PostgreSQL", changes)]);
  assert.equal(rows().length, 1);
  assert.equal(rows()[0].shared, true);
  for (const delta of [{ isRequired: false }, { ruleVerdict: "supported" }, { text: "索引优化" }, { weight: 5 }]) {
    const [row] = rows(delta);
    assert.equal(row.shared, false);
    assert.equal(row.requirements.get("a")[0].skill, "Postgres");
  }
  assert.equal(careerRequirementRows([a, { ...role("b", "PostgreSQL"), requirementsTruncated: true }])[0].shared, false);
});
