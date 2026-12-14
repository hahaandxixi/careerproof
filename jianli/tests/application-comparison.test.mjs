import { test } from "node:test";
import assert from "node:assert/strict";
import { applicationFilterView, comparableApplicationGroup, filterApplications, mixedComparisonBasis, pairSourceScroll, requirementDifference } from "../src/lib/application-comparison.ts";

test("switching candidates reveals a clipped first line and keeps the active button in view", () => {
  assert.equal(pairSourceScroll(508, 806, 57, 844), 0);
  assert.equal(pairSourceScroll(436, 734, 57, 700), 42);
  assert.equal(pairSourceScroll(510, 835, 105, 740), 103);
  assert.equal(pairSourceScroll(90, 890, 57, 700), 25);
  assert.equal(pairSourceScroll(60, 890, 57, 700), 0);
});

test("expanded pair sources keep the A/B controls when three lines fit, then keep the candidate identity", () => {
  assert.ok(Math.abs(pairSourceScroll(401, 863.9, 105, 740, 523) - 131.9) < 0.01);
  assert.ok(Math.abs(pairSourceScroll(258, 890.4, 129.75, 700, 388) - 198.4) < 0.01);
  assert.equal(pairSourceScroll(205, 996.4, 177.75, 740, 335), 149.25);
  assert.equal(pairSourceScroll(60, 890, 57, 700, 62), 0);
  assert.equal(pairSourceScroll(409, 702.2, 65, 900, 481), 0);
});

const item = (id, score, verdict, basis = "same", at = "2026-09-28T12:00:00Z") => ({
  id, candidateName: id, createdAt: at, comparisonBasis: basis, overallScore: score,fixedRequirementBasisComplete:true,
  dimensions: [{ requirementId: "sql", title: "数据库查询", skill: "SQL", score, verdict }],
});

test("filtering keeps unsupported and claimed-only separate from evidence-backed rows", () => {
  const values = [item("自述", 90, "claimed_only"), item("作品", 40, "partial"), item("不可评", null, "unsupported")];
  assert.deepEqual(filterApplications(values, "sql", "sql", "supported").map(i => i.id), ["作品"]);
  assert.deepEqual(filterApplications(values, "", "sql", "unsupported").map(i => i.id), ["不可评"]);
  assert.deepEqual(filterApplications(values, "", "absent", "supported"), []);
  assert.deepEqual(values.map(i => i.id), ["自述", "作品", "不可评"]);
});

test("incomparable versions sort by submission time rather than implying a score ranking", () => {
  const values = [item("旧要求高分", 99, "supported", "old"), item("新要求低分", 30, "partial", "new", "2026-09-28T13:00:00Z")];
  assert.equal(mixedComparisonBasis(values), true);
  assert.deepEqual(filterApplications(values, "", "sql", "").map(i => i.id), ["新要求低分", "旧要求高分"]);
  assert.equal(mixedComparisonBasis([item("a", 50, "partial", ""), item("b", 60, "partial")]), true);
  assert.equal(mixedComparisonBasis([item("a", 50, "partial")]), false);
});

test("equal criteria use saved scores with unassessed values last", () => {
  const values = [item("未评", null, "unsupported"), item("低", 20, "partial"), item("高", 50, "supported")];
  assert.deepEqual(filterApplications(values, "", "sql", "").map(i => i.id), ["高", "低", "未评"]);
});

test("missing fixed comparison fields are unknown and cannot imply score-based ranking",()=>{
 const values=[{...item("旧记录",99,"supported"),fixedRequirementBasisComplete:undefined},{...item("新记录",20,"partial","same","2026-10-01T00:00:00Z"),fixedRequirementBasisComplete:false}];
 assert.equal(mixedComparisonBasis(values),true);
 assert.deepEqual(filterApplications(values,"","","").map(i=>i.id),["新记录","旧记录"]);
});

test("2+1 panel keeps the same-basis pair comparable and isolates the unlike/incomplete report", () => {
  const a = item("A", 60, "supported", "same");
  const b = item("B", 55, "partial", "same");
  const c = item("C", 99, "supported", "other");
  const grouped = comparableApplicationGroup([a, b, c]);
  assert.deepEqual(grouped.comparable.map(value => value.id), ["A", "B"]);
  assert.deepEqual(grouped.excluded.map(value => value.id), ["C"]);
  const missing = { ...item("C-missing", 99, "supported", "same"), fixedRequirementBasisComplete: false };
  assert.deepEqual(comparableApplicationGroup([a, b, missing]).excluded.map(value => value.id), ["C-missing"]);
  assert.deepEqual(comparableApplicationGroup([a, b]).excluded, []);
});

test("filter view reports empty results and selected reports outside the current filter", () => {
  const values = [item("甲", 50, "partial"), item("乙", 60, "supported")];
  const outside = applicationFilterView(values, "甲", "", "", "乙");
  assert.deepEqual(outside.visible.map(i => i.id), ["甲"]);
  assert.equal(outside.empty, false);
  assert.equal(outside.selectedOutside, true);
  const empty = applicationFilterView(values, "不存在", "", "", "乙");
  assert.deepEqual(empty.visible, []);
  assert.equal(empty.empty, true);
  assert.equal(empty.selectedOutside, true);
  assert.equal(applicationFilterView(values, "", "", "", "甲").selectedOutside, false);
});

test("pair summary distinguishes displayed differences without identifying sources by count", () => {
  const a = { verdict: "supported", finalScore: 65, evidenceList: [{filePath:"one.py"}] };
  const sameCount = { verdict: "supported", finalScore: 65, evidenceList: [{filePath:"other.py"}] };
  assert.match(requirementDifference(a, sameCount, true), /相同，仍需分别核对来源/);
  const missing = { verdict: "claimed_only", finalScore: 10, evidenceList: [] };
  const difference = requirementDifference(a, missing, true);
  for (const name of ["判断状态", "来源数量", "材料支持度指数"]) assert.ok(difference.includes(name));
  const unknown = requirementDifference({...a, finalScore:null}, sameCount, false);
  assert.ok(!unknown.includes("材料支持度指数"));
  assert.match(unknown, /仍需分别核对来源/);
  assert.match(requirementDifference({...a, finalScore:0}, {...sameCount, finalScore:10}, true), /材料支持度指数不同/);
});
