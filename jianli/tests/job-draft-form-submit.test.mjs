import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { transform } from "sucrase";
import { quoteStillMatches } from "../src/lib/job-draft.ts";

// Exercise the real submit function with a recording API, never a business request.
const source = fs.readFileSync(new URL("../src/components/JobForm.tsx", import.meta.url), "utf8");
const start = source.indexOf("  async function submit(");
const end = source.indexOf("  function updateRequirement(", start);
assert.ok(start >= 0 && end > start, "JobForm submit boundary must be explicit");
const body = transform(source.slice(start, end), { transforms: ["typescript"] }).code;
const prose = "负责开发企业业务接口并编写测试，能够使用Python分析数据和维护服务。";
const quote = "能够使用Python分析数据和维护服务";

for (const prefix of ["", "\uFEFF", "🚀"]) {
  for (const edit of [false, true]) {
    test(`actual ${edit ? "update" : "create"} preserves canonical text prefix ${JSON.stringify(prefix)}`, async () => {
      // U+FEFF is retained by the server's Pydantic/Python normalization, but JS trim removes it.
      const description = prefix + prose;
      const sourceStart = Array.from(description.slice(0, description.indexOf(quote))).length;
      const row = { rawText: quote, skillName: "Python", weight: 3, isRequired: true,
        sourceQuote: quote, sourceStart, sourceEnd: sourceStart + Array.from(quote).length };
      let sent;
      const errors = [];
      const context = { submitting: {current:false}, setError: e=>errors.push(e), setBusy: ()=>{},
        requirements:[row], description, enterpriseId:"synthetic-org", title:"synthetic-job",
        category:"software", city:"不限", employmentType:"internship", jobStatus:"draft",
        originalRequirements:{current:[row]}, requirementsLocked:false, needsRequirementRestore:false,
        jobId:edit ? "synthetic-job" : undefined,
        organizations:[{id:"synthetic-org",name:"synthetic-company"}], quoteStillMatches,
        api:{createJob:async payload=>{sent=payload;return{id:"synthetic-job"};},
          updateJob:async (_id,payload)=>{sent=payload;return{id:"synthetic-job"};}},
        router:{push:()=>{},refresh:()=>{}}, errorMessage:e=>String(e) };
      const submit = Function(...Object.keys(context), `${body}; return submit;`)(...Object.values(context));
      await submit({preventDefault:()=>{}});
      assert.deepEqual(errors, [""]);
      assert.ok(sent, "real form submit must reach recording API");
      assert.equal(sent.description, description, "do not renormalize the canonical source on save");
      assert.equal(quoteStillMatches(sent.description, row), true);
    });
  }
}

test("编辑关闭岗位要确认并保留团队在办投递入口", async () => {
  const row = { rawText: "Python", skillName: "Python", weight: 3, isRequired: true };
  let allow = false;
  const prompts = [], writes = [];
  const context = { submitting: { current: false }, setError() {}, setBusy() {},
    requirements: [row], description: "", enterpriseId: "org", title: "产品开发", category: "software",
    city: "不限", employmentType: "internship", jobStatus: "closed", savedStatus: "published",
    originalRequirements: { current: [row] }, requirementsLocked: false, needsRequirementRestore: false,
    jobId: "job", quoteStillMatches: () => true,
    window: { confirm(value) { prompts.push(value); return allow; } },
    api: { async updateJob(id, update) { writes.push([id, update.status]); return { id }; } },
    router: { push() {}, refresh() {} }, errorMessage: String };
  const submit = Function(...Object.keys(context), `${body}; return submit;`)(...Object.values(context));
  await submit({ preventDefault() {} });
  assert.equal(writes.length, 0);
  assert.match(prompts[0], /确认关闭【产品开发】.*在办投递/);
  allow = true;
  await submit({ preventDefault() {} });
  assert.deepEqual(writes, [["job", "closed"]]);
  assert.match(source, /recruitment\?jobId=.*#preview.*查看团队在办投递/);
});

test("successful create keeps the submit lock until navigation unmounts the form", async () => {
  const row = { rawText: "Python", skillName: "Python", weight: 3, isRequired: true };
  let calls = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const context = { submitting: { current: false }, setError: () => {}, setBusy: () => {},
    requirements: [row], description: "", enterpriseId: "org", title: "岗位", category: "software",
    city: "不限", employmentType: "internship", jobStatus: "draft",
    originalRequirements: { current: [] }, requirementsLocked: false, needsRequirementRestore: false, jobId: undefined,
    organizations: [{ id: "org", name: "企业" }], quoteStillMatches: () => true,
    api: { createJob: async () => { calls += 1; await gate; return { id: "job" }; } },
    router: { push: () => {}, refresh: () => {} }, errorMessage: String };
  const submit = Function(...Object.keys(context), `${body}; return submit;`)(...Object.values(context));
  const first = submit({ preventDefault() {} });
  const second = submit({ preventDefault() {} });
  assert.equal(calls, 1);
  release();
  await first; await second;
  await submit({ preventDefault() {} });
  assert.equal(calls, 1, "successful navigation must not unlock duplicate creation");
});

test("发布时提交所选部门，稍后分工或已有分工都返回岗位详情", async () => {
  const row = { rawText: "SQL 查询", skillName: "SQL", weight: 3, isRequired: true };
  const routes = [];
  for (const staffingStatus of ["pending_assignment", "ready"]) {
    const departmentId = staffingStatus === "ready" ? "d1" : "";
    const context = { submitting: { current: false }, setError() {}, setBusy() {}, user: { role: "enterprise" },
      requirements: [row], description: "", enterpriseId: "org", title: "分析师", category: "software",
      city: "不限", employmentType: "internship", jobStatus: "published", savedStatus: "draft", departmentId,
      originalRequirements: { current: [row] }, requirementsLocked: false, needsRequirementRestore: false,
      jobId: "new-job", quoteStillMatches: () => true,
      api: { async updateJob(id, body) { assert.equal(body.departmentId, departmentId || undefined); return { id, staffingStatus }; } },
      router: { push(url) { routes.push(url); }, refresh() {} }, errorMessage: String };
    const submit = Function(...Object.keys(context), `${body}; return submit;`)(...Object.values(context));
    await submit({ preventDefault() {} });
  }
  assert.deepEqual(routes, ["/jobs/new-job", "/jobs/new-job"]);
});
