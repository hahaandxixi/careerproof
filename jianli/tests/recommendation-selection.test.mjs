import { test } from "node:test";
import assert from "node:assert/strict";
import {
  careerPlanHref,
  jobAnalysisHref,
  recommendationJobReturnHref,
  resolveInitialMaterialSelection,
  unavailableRequestedMaterials,
} from "../src/lib/recommendation-selection.ts";

test("temporary jobs and their return links use the same bounded version selection and exact task", () => {
  const taskId = "70000000-0000-4000-9000-000000000123";
  const origin = {taskId, jobsContext:"q=Python", workbenchOrigin:"workbench"};
  const projects = Array.from({length:12}, (_, i) => "version-" + i);
  const job = new URL(jobAnalysisHref("job/a", "resume-v2", projects, origin), "http://localhost");
  const back = new URL(recommendationJobReturnHref("job/a", "resume-v2", projects, origin), job);
  assert.equal(back.pathname, "/recommendations");
  assert.equal(back.hash, "#plan-job-job%2Fa");
  assert.equal(back.search, job.search);
  assert.deepEqual(back.searchParams.getAll("projectVersionId"), projects.slice(0,10));
  assert.equal(back.searchParams.get("returnTask"), taskId);
  assert.ok(!back.searchParams.has("returnPlan"));
  assert.equal(back.searchParams.get("from"), "workbench");
  assert.equal(back.searchParams.get("jobsContext"), "q=Python");
  assert.equal(recommendationJobReturnHref("job", "", [], {workbenchOrigin:"workbench"}), undefined);
});

test("missing requested versions are reported without replacing valid selections", () => {
  const requested = ["current", "archived", "outside-account", "archived"];
  const selection = resolveInitialMaterialSelection(["resume"], ["current", "newer"], "resume", requested);
  assert.deepEqual(selection, { resumeVersionId: "resume", projectVersionIds: ["current"] });
  assert.deepEqual(unavailableRequestedMaterials(selection, "resume", requested), ["2 个项目版本"]);
  assert.deepEqual(unavailableRequestedMaterials(selection, "", []), []);
  const missingResume = resolveInitialMaterialSelection(["resume"], ["current"], "removed", []);
  assert.deepEqual(unavailableRequestedMaterials(missingResume, "removed", []), ["简历版本"]);
});

test("growth continuation carries its exact material versions without starting AI", () => {
  const url = new URL(careerPlanHref("resume-v2", ["project-v2", "project-v3"]), "http://careerproof.local");
  assert.equal(url.pathname, "/recommendations");
  assert.equal(url.searchParams.get("resumeVersionId"), "resume-v2");
  assert.deepEqual(url.searchParams.getAll("projectVersionId"), ["project-v2", "project-v3"]);
  assert.deepEqual(resolveInitialMaterialSelection(["resume-v1"], ["project-v2"],
    url.searchParams.get("resumeVersionId"), url.searchParams.getAll("projectVersionId")),
    { resumeVersionId: "", projectVersionIds: ["project-v2"] });
});

test("career recommendation carries the exact selected material versions to the job", () => {
  const href = jobAnalysisHref("job 1", "resume-2", ["project-3", "project-4"]);
  const url = new URL(href, "http://careerproof.local");
  assert.equal(url.pathname, "/jobs/job%201");
  assert.equal(url.searchParams.get("resumeVersionId"), "resume-2");
  assert.deepEqual(url.searchParams.getAll("projectVersionId"), ["project-3", "project-4"]);
});

test("job analysis accepts only completed owned versions and removes duplicates", () => {
  assert.deepEqual(
    resolveInitialMaterialSelection(
      ["resume-1", "resume-2"],
      ["project-1", "project-2"],
      "resume-2",
      ["project-2", "missing", "project-2"],
    ),
    { resumeVersionId: "resume-2", projectVersionIds: ["project-2"] },
  );
});

test("invalid requested resume stays unselected instead of silently replacing materials", () => {
  assert.deepEqual(
    resolveInitialMaterialSelection(["resume-1"], ["project-1"], "missing", ["missing"]),
    { resumeVersionId: "", projectVersionIds: [] },
  );
});

test("direct job entry does not automatically select the newest career case", () => {
  assert.deepEqual(
    resolveInitialMaterialSelection(["CP09-resume", "CP08-resume"], ["CP09-project"], "", []),
    { resumeVersionId: "", projectVersionIds: [] },
  );
});
