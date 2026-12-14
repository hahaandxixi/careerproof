import test from "node:test";
import assert from "node:assert/strict";
import { buildSkillPanorama, createSkillPanoramaSession, panoramaReader } from "../src/lib/skill-panorama.ts";

const makeReport = (id, versionNumber = 1) => ({
  id, jobId: "backend", jobTitle: "Python 后端开发实习生", candidateId: "owner", reviewRevision: 3,
  materials: [{id: "fixed-" + versionNumber, kind: "project", versionNumber, contentHash: "hash-" + versionNumber}],
  items: [{requirementId:"req-5",requirementTitle:"读写或缓存",skill:"Redis",verdict:"claimed_only",confirmationStatus:"pending"}],
});
const full = summary => ({ ...summary, items: summary.items.map(item => ({...item, evidenceList: []})) });
const batch = (items, page = 1, total = items.length) => ({items, total, page, pageSize:12});
const harness = (listSkillPanorama, getReport) => {
  let state;
  const client = { listSkillPanorama, getReport, listReports: () => assert.fail("旧列表不应再读取") };
  const session = createSkillPanoramaSession("owner", { ...panoramaReader(client), errorMessage: e => e.message }, next => {state=next;});
  session.activate();
  return { session, get state(){ return state; }, context: index => buildSkillPanorama(state.reports).skills[0].contexts[index] };
};

test("one summary request per explicit page, no prefetch, only the chosen old record requests details", async () => {
  const reports = Array.from({length:13}, (_,i) => makeReport("r"+i, i+1));
  const calls=[];
  const h=harness(async(page,size)=>{ calls.push([page,size]);return batch(reports.slice((page-1)*size,page*size),page,13); },
    async id=>{calls.push(id);return full(reports.find(r=>r.id===id));});
  await Promise.all([h.session.loadMore(),h.session.loadMore()]);
  assert.deepEqual(calls,[[1,12]]);
  assert.equal(h.state.reports.length,12);
  assert.equal(h.context(3).item.evidenceList,undefined);
  await h.session.loadMore();
  const old=h.context(3);
  await Promise.all([h.session.loadReport(old),h.session.loadReport(old)]);
  await h.session.loadReport(old);
  assert.deepEqual(calls,[[1,12],[2,12],"r3"]);
  assert.deepEqual(h.context(3).item.evidenceList,[]);
  assert.equal(h.context(2).item.evidenceList,undefined);
  assert.deepEqual(h.state.reports.map(r=>r.id),reports.map(r=>r.id));
});

test("mixed accounts, jobs and report IDs clear the entire view even if other records matched", async () => {
  const record=makeReport("r");
  for(const overrides of [{jobId:"alias"}, {candidateId:"other"}, {id:"r2"}]){
    const h=harness(async()=>batch([record]), async()=>({...full(record),...overrides}));
    await h.session.loadMore();await h.session.loadReport(h.context(0));
    assert.equal(h.state.blocked,true);assert.equal(h.state.reports.length,0);
  }
  const h=harness(async()=>batch([{...record,candidateId:"other"}]), async()=>assert.fail());
  await h.session.loadMore();
  assert.equal(h.state.blocked,true);assert.equal(h.state.summaries.length,0);
});

test("unmatched revisions, verdicts, requirements and fixed materials never replace the row", async () => {
  const record=makeReport("r");
  for(const changed of [makeReport("r",2),{...record,reviewRevision:4},
    {...record,evidenceContextVersion:"source-context-v2"},
    {...record,items:[{...record.items[0],verdict:"supported"}]},
    {...record,items:[{...record.items[0],requirementId:"req-6"}]},
    {...record,materials:[{...record.materials[0],contentHash:"other"}]}]){
    const h=harness(async()=>batch([record]),async()=>full(changed));
    await h.session.loadMore(); await h.session.loadReport(h.context(0));
    assert.match(h.state.failures.r,/版本/);
    assert.equal(h.context(0).item.evidenceList,undefined);
    assert.equal(h.context(0).item.verdict,"claimed_only");
    assert.equal(h.state.loadingReportId,undefined);
  }
});

test("detail failure can be retried without dropping the chart or re-reading unrelated records", async () => {
  const r=makeReport("r");let tries=0;
  const h=harness(async()=>batch([r,makeReport("other")]),async id=>{assert.equal(id,"r");if(!tries++)throw Error("offline");return full(r);});
  await h.session.loadMore(); await h.session.loadReport(h.context(0));
  assert.equal(h.state.failures.r,"offline");assert.equal(h.state.reports.length,2);
  await h.session.retryFailed();
  assert.deepEqual(h.state.failures,{});assert.equal(tries,2);
  assert.equal(h.context(1).item.evidenceList,undefined);
});

test("summary rejection never silently fans out to individual reports", async () => {
  let attempt = 0;
  const h=harness(async page=>{
    assert.equal(page,1);
    if (!attempt++) throw Error("读取失败");
    return batch([makeReport("x")]);
  },async()=>assert.fail("不应读取详情"));
  await h.session.loadMore();
  assert.equal(h.state.listError,"读取失败");
  assert.equal(h.state.reports.length,0);
  await h.session.loadMore();
  assert.equal(h.state.reports.length,1);
  assert.equal(h.state.listError,"");
});

test("out-of-order detail responses preserve the saved chart order and metadata", async () => {
  const rows=[{...makeReport("x"),isLatestForJob:true},makeReport("y")];
  const waits=rows.map(()=>Promise.withResolvers());
  const h=harness(async()=>batch(rows),id=>waits[Number(id==="y")].promise);
  await h.session.loadMore();
  const first=h.session.loadReport(h.context(0)),second=h.session.loadReport(h.context(1));
  waits[1].resolve(full(rows[1]));await second;
  assert.equal(h.state.loadingReportId,"x");
  assert.equal(h.context(0).reportId,"x");
  assert.equal(h.context(0).item.evidenceList,undefined);
  waits[0].resolve(full(makeReport("x")));await first;
  assert.equal(h.context(0).isLatestForJob,true);
  assert.deepEqual(h.state.reports.map(r=>r.id),["x","y"]);
});

test("late detail after refresh cannot overwrite a newer chart", async () => {
  let finish;const first=makeReport("old");const fresh=makeReport("fresh");let count=0;
  const h=harness(async()=>batch([count++?fresh:first]),()=>new Promise(resolve=>{finish=resolve;}));
  await h.session.loadMore();const loading=h.session.loadReport(h.context(0));
  assert.equal(h.state.loadingReportId,"old");await h.session.refresh();finish(full(first));await loading;
  assert.equal(h.context(0).reportId,"fresh");assert.equal(h.state.blocked,false);
  assert.equal(h.state.loadingReportId,undefined);
});
