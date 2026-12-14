import test from "node:test";
import assert from "node:assert/strict";
import { practiceBridge } from "./practice-bridge-modules.mjs";

const { practiceHref, readPracticeEntry, validatedSkillOrigin, practiceSessionHref } = practiceBridge;
const old = { jobId: "job-1", reportId: "report-1", requirementId: "req-5",
  from: "/skills?report=report-1&requirement=req-5&skill=redis&filter=claimed_only&pages=2&source=2" };
const query = href => new URL(href, "https://careerproof.invalid").searchParams;

test("skill to interview to saved practice retains the precise version, filter, page and source", () => {
  const entry = readPracticeEntry(query(practiceHref(old)));
  assert.deepEqual(entry, old);
  const session = { ...old, id: "practice-1" };
  const href = practiceSessionHref(session, entry.from);
  assert.equal(href.split("?")[0], "/interview/practice-1");
  assert.equal(validatedSkillOrigin(query(href).get("from"), session), old.from);
});

test("a different report or requirement cannot inherit the original skill link", () => {
  for (const change of [{ reportId: "report-2" }, { requirementId: "req-3" }]) {
    const target = { ...old, ...change, id: "practice-2" };
    assert.equal(practiceHref(target), "/interview");
    assert.equal(practiceSessionHref(target, old.from), "/interview/practice-2");
    assert.equal(validatedSkillOrigin(old.from, target), null);
  }
});

test("only known skill parameters survive, with safe relative paths and encoded skill names", () => {
  const custom = old.from.replace("redis", "c%2B%2B");
  const entry = readPracticeEntry(query(practiceHref({ ...old, from: custom + "&answer=private&consent=true&next=external" })));
  assert.equal(entry.from, custom);
  for (const from of ["//outside.invalid", "/interview?report=report-1", "/skills?report=report-1", old.from+"#unexpected", old.from+"x".repeat(2049)]) {
    assert.equal(readPracticeEntry(new URLSearchParams({ job: old.jobId, from })), null);
    assert.equal(validatedSkillOrigin(from, old), null);
  }
  assert.equal(readPracticeEntry(new URLSearchParams({ job: "../", from: old.from })), null);
  assert.equal(practiceSessionHref({ ...old, id: "s" }), "/interview/s");
});
