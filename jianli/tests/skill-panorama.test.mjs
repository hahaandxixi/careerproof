import test from "node:test";
import assert from "node:assert/strict";
import { buildSkillPanorama, panoramaStatus, createSkillPanoramaSession, hasAssessedRecord, skillRecordMeasure, skillMaterialRows, PANORAMA_PAGE_SIZE } from "../src/lib/skill-panorama.ts";

const item = (requirementId, skill, verdict = "supported") => ({ requirementId, skill, verdict, requirementTitle: `Original ${requirementId}`, skillPath: ["not a grouping source"] });
const report = (id, items = [], overrides = {}) => ({ id, candidateId: "owner", jobId: `job-${id}`, jobTitle: `Job ${id}`, createdAt: "2026-11-01T10:00:00Z", materials: [{ kind: "project", id: "fixed-version", title: "Project", versionNumber: 1, contentHash: "hash-1" }], items, ...overrides });
const page = (items, total = items.length, n = 1) => ({ items, total, page: n, pageSize: PANORAMA_PAGE_SIZE });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
function harness(overrides = {}) {
  let state; const calls = [];
  const api = { listReports: async n => { calls.push(["list", n]); return page([report("a")]); }, getReport: async id => { calls.push(["detail", id]); return report(id); }, errorMessage: e => e.message, ...overrides };
  const session = createSkillPanoramaSession("owner", api, value => { state = value; }); session.activate();
  return { session, calls, get state() { return state; } };
}

const scored = (id, score, verdict = "supported", extra = {}) => ({
  ...item(id, "SQL", verdict), finalScore: score, formulaVersion: "evidence-v5", weight: 1, ...extra,
});

test("latest support is the mean of job means, with distinct equal-title jobs and no duplicate or historical weight", () => {
  const a = report("a", [scored("a1", 65), scored("a2", 32.5, "partial"), scored("a3", null)],
    { jobTitle: "后端", isLatestForJob: true });
  const b = report("b",[scored("b1", 0, "gap")],{ jobTitle: "后端" });
  const old = report("old",[scored("o1", 65), {...scored("o2",65),skill:"OnlyBefore"}],
    { jobId: a.jobId, isLatestForJob: false });
  const summary = skillMaterialRows(buildSkillPanorama([old, a, b, a]));
  assert.equal(summary.rows.length, 1);
  const [row] = summary.rows;
  assert.deepEqual(row.jobs.map(job => [job.jobId, job.score]), [[a.jobId, 75],[b.jobId, 0]]);
  assert.equal(row.score, 37.5);
  assert.deepEqual([...row.requirementScores.values()], [100, 50, 0]);
  assert.equal(row.status, "missing");
  assert.equal(row.unrecorded, 1);
  assert.equal(row.pendingJobs, 2);
  assert.deepEqual(row.pending.map(c => c.item.requirementId), ["a2", "b1"]);
});

test("valid recorded zeroes stay numeric but absent, invalid, disputed and unassessed values do not become zero", () => {
  const a = report("a", [scored("a1", 66), scored("a2", -1), scored("a3", NaN), scored("a4", undefined),
    scored("a5", 65, "unsupported"), scored("a6", 0, "gap", {confirmationStatus:"corrected"})]);
  const [missing] = skillMaterialRows(buildSkillPanorama([a])).rows;
  assert.equal(missing.score, null);
  assert.equal(missing.unrecorded, 4);
  assert.equal(missing.review, 2);
  assert.equal(missing.status, "review");
  assert.equal(missing.pending.length, 0);
  const b = report("b",[scored("b1", 32.5,"claimed_only")]);
  const [mixed] = skillMaterialRows(buildSkillPanorama([a,b])).rows;
  assert.equal(mixed.score, 50);
  assert.equal(mixed.status, "partial");
  const [zero] = skillMaterialRows(buildSkillPanorama([report("z",[scored("z1",0,"gap")])])).rows;
  assert.equal(zero.score, 0);
});

test("material status follows the saved verdict, scaling follows the entire original report", () => {
  const mixedScale = report("m", [scored("m1", 32.5), { ...scored("m2", 70), skill:"Python", formulaVersion:"legacy" }]);
  const englishAlias = report("a", [scored("a1", 32.5, "verified")]);
  const summary = skillMaterialRows(buildSkillPanorama([mixedScale, englishAlias]));
  assert.equal(summary.rawReports, 1);
  const sql = summary.rows.find(row => row.skill.name === "SQL");
  assert.equal(sql.score, 41.25);
  assert.equal(sql.status, "supported");
  assert.equal(summary.priority, undefined);
});

test("explicit skill names group only by case and whitespace; no fuzzy alias or skillPath merging", () => {
  const result = buildSkillPanorama([report("a", [item("1", " Python "), item("2", "python"), item("3", "Python  3"), item("4", "Py"), item("5", "", "partial")])]);
  assert.deepEqual(result.skills.map(s => s.name), ["Python", "Python 3", "Py"]);
  assert.equal(result.skills[0].contexts.length, 2); assert.equal(result.skills[0].category, "编程语言");
  assert.equal(result.skills[1].category, "其他 / 未分类"); assert.equal(result.unclassified.length, 1);
  assert.equal(result.contextCount, 5);
});
test("same requirement across reports/jobs retains distinct verdicts, fixed material versions and server latest flags", () => {
  const a = report("a", [item("same", "Python", "partial")], { isLatestForJob: false });
  const b = report("b", [item("same", "python", "supported")], { materials: [{ ...a.materials[0], id: "version-2", versionNumber: 2, contentHash: "hash-2" }] });
  const { skills } = buildSkillPanorama([a, b, a]);
  assert.equal(skills.length, 1); const s = skills[0]; assert.equal(s.contexts.length, 2);
  assert.equal(new Set(s.contexts.map(c => c.key)).size, 2);
  assert.deepEqual(s.contexts.map(c => c.item.verdict), ["partial", "supported"]);
  assert.deepEqual(s.contexts.map(c => c.materials[0].versionNumber), [1, 2]);
  assert.deepEqual(s.contexts.map(c => c.isLatestForJob), [false, undefined]);
  assert.equal(s.counts.gap, 1); assert.equal(s.counts.supported, 1);
});
test("all evidence states are counted; unsupported and unknown are not proficiency zero", () => {
  const verdicts = ["supported", "partial", "claimed_only", "gap", "unsupported", "new_server_status", "not_evaluated", "verified"];
  const result = buildSkillPanorama([report("a", verdicts.map((v, i) => item(String(i), "Python", v)))]);
  assert.deepEqual(result.counts, { supported: 2, claimed_only: 1, gap: 2, unsupported: 1, unknown: 2 });
  assert.equal(panoramaStatus(""), "unknown"); assert.equal(result.contextCount, verdicts.length);
});
test("first scope is one page, details concurrency is bounded, load more is explicit, repeated clicks do not duplicate", async () => {
  const reports = Array.from({ length: 14 }, (_, i) => report(String(i)));
  let running = 0, max = 0; const pages = [], details = [];
  const h = harness({ listReports: async (n, size) => { pages.push([n, size]); return page(reports.slice((n - 1) * size, n * size), 14, n); }, getReport: async id => {
    running++; max = Math.max(max, running); details.push(id); await new Promise(r => setTimeout(r, 2)); running--; return reports.find(r => r.id === id);
  } });
  await Promise.all([h.session.loadMore(), h.session.loadMore()]);
  assert.deepEqual(pages, [[1, 12]]); assert.equal(details.length, 12); assert.equal(max, 3);
  assert.equal(h.state.reports.length, 12); assert.equal(h.state.hasMore, true); assert.equal(h.state.total - h.state.summaries.length, 2);
  await h.session.loadMore(); assert.deepEqual(pages, [[1, 12], [2, 12]]); assert.equal(h.state.reports.length, 14); assert.equal(h.state.hasMore, false);
  await h.session.loadMore(); assert.equal(pages.length, 2);
});
test("partial detail failure keeps healthy records; retry only failed details, no older latest substitution", async () => {
  let fail = true; const reads = [];
  const old = report("old", [item("x", "Python")], { jobId: "job", isLatestForJob: false });
  const latest = report("latest", [item("x", "Python", "partial")], { jobId: "job", isLatestForJob: true });
  const h = harness({ listReports: async () => page([latest, old]), getReport: async id => { reads.push(id); if (fail && id === "latest") throw new Error("detail offline"); return id === "old" ? old : latest; } });
  await h.session.loadMore(); assert.equal(h.state.reports[0], old); assert.deepEqual(h.state.failures, { latest: "detail offline" });
  assert.equal(buildSkillPanorama(h.state.reports).skills[0].contexts[0].isLatestForJob, false);
  fail = false; await h.session.retryFailed(); assert.deepEqual(reads, ["latest", "old", "latest"]);
  assert.equal(h.state.reports.length, 2); assert.deepEqual(h.state.failures, {});
});
test("list page failure is retryable on same page and does not clear healthy content", async () => {
  let fail = true; const pages = [];
  const h = harness({ listReports: async n => { pages.push(n); if (n === 2 && fail) throw new Error("list offline"); return page([report(n === 1 ? "a" : "b")], 13, n); } });
  await h.session.loadMore(); await h.session.loadMore();
  assert.equal(h.state.reports.length, 1); assert.equal(h.state.listError, "list offline");
  fail = false; await h.session.loadMore(); assert.deepEqual(pages, [1, 2, 2]); assert.equal(h.state.reports.length, 2);
});
test("disposing while list pending never starts details or publishes stale data", async () => {
  const wait = deferred(); const h = harness({ listReports: () => wait.promise });
  const loading = h.session.loadMore(); const state = h.state; h.session.dispose(); wait.resolve(page([report("a")])); await loading;
  assert.equal(h.state, state); assert.deepEqual(h.calls, []);
});
test("disposing during details stops queued reads and ignores late result", async () => {
  const waits = Array.from({ length: 3 }, deferred), reads = [];
  const h = harness({ listReports: async () => page(Array.from({ length: 8 }, (_, i) => report(String(i)))), getReport: id => { reads.push(id); return waits[Number(id)].promise; } });
  const loading = h.session.loadMore(); await Promise.resolve(); assert.equal(reads.length, 3);
  h.session.dispose(); waits.forEach((w, i) => w.resolve(report(String(i)))); await loading;
  assert.equal(reads.length, 3); assert.equal(h.state.reports.length, 0);
});
test("strict effect cleanup/reactivation clears busy and rejects the previous generation", async () => {
  const waits = [deferred(), deferred()]; let calls = 0;
  const h = harness({ listReports: () => waits[calls++].promise });
  const first = h.session.loadMore(); h.session.dispose(); h.session.activate(); const second = h.session.loadMore();
  waits[1].resolve(page([report("new")])); await second; waits[0].resolve(page([report("stale")])); await first;
  assert.equal(h.state.busy, false); assert.deepEqual(h.state.reports.map(r => r.id), ["new"]);
});
test("foreign summary blocks before any detail; foreign detail or mismatched report ID clears all", async () => {
  const summary = harness({ listReports: async () => page([report("a", [], { candidateId: "other" })]) }); await summary.session.loadMore();
  assert.equal(summary.state.blocked, true); assert.deepEqual(summary.calls, []); assert.equal(summary.state.summaries.length, 0);
  for (const overrides of [{ candidateId: "other" }, { id: "other-report" }, { jobId: "other-job" }]) {
    const h = harness({ getReport: async id => report(id, [], overrides) }); await h.session.loadMore();
    assert.equal(h.state.blocked, true); assert.equal(h.state.reports.length, 0); assert.equal(h.state.summaries.length, 0);
  }
});
test("401 clears healthy content and in-flight generation; other detail errors remain local", async () => {
  let expire = false;
  const h = harness({ listReports: async n => page([report(n === 1 ? "a" : "b")], 13, n), getReport: async id => { if (expire) throw Object.assign(new Error("expired"), { status: 401 }); return report(id); } });
  await h.session.loadMore(); expire = true; await h.session.loadMore();
  assert.equal(h.state.reports.length, 0); assert.equal(h.state.summaries.length, 0); assert.equal(h.state.blocked, true);
});
test("empty account does not request detail or render artificial categories", async () => {
  const h = harness({ listReports: async () => page([]) }); await h.session.loadMore();
  assert.equal(h.state.total, 0); assert.equal(h.state.hasMore, false); assert.equal(h.state.busy, false); assert.deepEqual(h.calls, []);
  assert.deepEqual(buildSkillPanorama([]).skills, []);
});

test('skill history requests product scope explicitly even though the backend defaults to product',async()=>{ const scopes=[]; const h=harness({ listReports: async (_n,_size,filters)=>{ scopes.push(filters); return page([]); } }); await h.session.loadMore(); assert.deepEqual(scopes,[{ scope: 'product' }]); assert.deepEqual(h.calls,[]); });

test('skill history requests product scope explicitly even though the backend defaults to product',async()=>{ const scopes=[]; const h=harness({ listReports: async (_n,_size,filters)=>{ scopes.push(filters); return page([]); } }); await h.session.loadMore(); assert.deepEqual(scopes,[{ scope: 'product' }]); assert.deepEqual(h.calls,[]); });

test("list metadata survives detail retry and is refreshed without writing frozen reports", async () => {
 let listing=[report("a",[],{isLatestForJob:true,jobReportCount:3}),report("b",[],{isLatestForJob:false,jobReportCount:3}),report("c")];
 const frozen=Object.freeze(report("a",[item("1","SQL")]));
 let fail=true;
 const h=harness({listReports:async()=>page(listing),getReport:async id=>{
  if(id==="a"&&fail)throw Error("offline");
  return id==="a"?frozen:report(id,[item("1","SQL")]);
 }});
 await h.session.loadMore();
 fail=false;
 await h.session.retryFailed();
 const context=()=>Object.fromEntries(buildSkillPanorama(h.state.reports).skills[0].contexts.map(c=>[c.reportId,[c.isLatestForJob,c.jobReportCount]]));
 assert.deepEqual(context(),{a:[true,3],b:[false,3],c:[undefined,undefined]});
 assert.equal(frozen.isLatestForJob,undefined);
 listing=[report("a",[],{isLatestForJob:false,jobReportCount:2}),report("c",[],{isLatestForJob:true,jobReportCount:2})];
 await h.session.refresh();
 assert.deepEqual(context(),{a:[false,2],c:[true,2]});
});

test("a duplicate offset page advances and a failed page retries before reaching the end", async () => {
 const original=Array.from({length:24},(_,i)=>report("old-"+i));
 let rows=original, fail=true; const visited=[];
 const h=harness({listReports:async n=>{
  visited.push(n);
  if(n===3&&fail){fail=false;throw Error("retry page 3");}
  return page(rows.slice((n-1)*12,n*12),rows.length,n);
 },getReport:async id=>rows.find(r=>r.id===id)});
 await h.session.loadMore();
 rows=[...Array.from({length:12},(_,i)=>report("new-"+i)),...rows];
 await h.session.loadMore();
 assert.equal(h.state.reports.length,12);
 assert.equal(h.state.hasMore,true);
 await h.session.loadMore();
 assert.match(h.state.listError,/retry page 3/);
 await h.session.loadMore();
 assert.deepEqual(visited,[1,2,3,3]);
 assert.equal(h.state.reports.length,24);
 assert.equal(h.state.total,36);
 assert.equal(h.state.hasMore,false);
 rows=rows.slice(0,8);
 await h.session.refresh();
 assert.equal(h.state.reports.length,8);
 assert.equal(h.state.total,8);
 assert.equal(h.state.hasMore,false);
});

test("detail counts use unique loaded records and keep unknown and review separate", () => {
 const a=report("a",[{...item("1","Python","supported"),confirmationStatus:"rejected"},item("2","Python","unsupported")]);
 const b=report("b",[item("1","python","gap")]);
 const skill=buildSkillPanorama([a,b,a]).skills[0];
 assert.deepEqual(skillRecordMeasure(skill),{supported:1,total:3,review:1,unassessed:1});
 const unknown=buildSkillPanorama([report("c",[item("3","SQL","unknown")])]).skills[0];
 assert.equal(hasAssessedRecord(unknown),false);
 const gap=buildSkillPanorama([report("d",[item("4","SQL","gap")])]).skills[0];
 assert.equal(hasAssessedRecord(gap),true);
 assert.equal(skillRecordMeasure(gap).supported,0);
});


test("published testing skill names use engineering grouping without changing saved verdicts",()=>{
  const skills=["测试用例","接口测试","缺陷记录","测试报告"];
  const panorama=buildSkillPanorama([report("testing",skills.map((skill,i)=>item(String(i),skill,"gap")))]);
  assert.equal(panorama.skills.length,4);
  for (const skill of panorama.skills) {
    assert.ok(skills.includes(skill.name));
    assert.equal(skill.category,"工程与协作");
    assert.equal(skill.counts.gap,1);
    assert.equal(skill.counts.supported,0);
  }
});
