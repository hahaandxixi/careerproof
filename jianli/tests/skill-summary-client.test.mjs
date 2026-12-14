import test from "node:test";
import assert from "node:assert/strict";
import { api, setApiSessionUser } from "../src/lib/api/client.ts";

const response = (data, status = 200) => new Response(JSON.stringify({code:status===200?0:status,data}), {status});
const row = { id:"report1", candidateId:"student", jobId:"job1" };
const item = { requirementId:"r1", requirementTitle:"接口测试", skill:"pytest", verdict:"supported", confirmationStatus:null };
const materials = [{kind:"project",id:"p2",title:"测试",versionNumber:2,contentHash:"hash"}];
const expected = { ...row, reviewRevision:2, items:[item], materials };
const page = entry => ({items:[entry],page:1,pageSize:12,total:1});
const url = "/backend/api/v1/match-reports/skill-panorama/summary?page=1&pageSize=12";

function mock(t, handle) {
  setApiSessionUser("student");
  const before=globalThis.fetch, calls=[];
  globalThis.fetch=async path=>{ calls.push(path); return handle(path); };
  t.after(()=>{globalThis.fetch=before;setApiSessionUser(null);});
  return calls;
}
test("技能首屏只读所属账号的汇总页",async t=>{
  const calls=mock(t,()=>response(page(expected)));
  const {listSkillPanorama} = api;
  assert.deepEqual(await listSkillPanorama(1),page(expected));
  assert.deepEqual(calls,[url]);
});
test("旧接口仅投影汇总字段，不带原文与解释",async t=>{
  const calls=mock(t,path=>path===url?response(null,404):path.includes("?page=")?response(page(row)):
    response({...expected,items:[{...item,evidenceList:[{excerpt:"raw"}],aiExplanation:"raw"}]}));
  assert.deepEqual(await api.listSkillPanorama(),page(expected));
  assert.deepEqual(calls,[url,"/backend/api/v1/match-reports?page=1&pageSize=12&scope=product","/backend/api/v1/match-reports/report1?scope=product"]);
});
test("权限、请求参数和服务器异常不降级为逐份读取",async t=>{
  let status;
  const calls=mock(t,()=>response(null,status));
  for (status of [403,422,500]) await assert.rejects(api.listSkillPanorama(),{status});
  assert.deepEqual(calls,[url,url,url]);
});
test("新接口拒绝跨账号的报告",async t=>{
  mock(t,()=>response(page({...expected,candidateId:"other"})));
  await assert.rejects(api.listSkillPanorama(),{status:409});
});
test("旧接口拒绝串岗的详情",async t=>{
  mock(t,path=>path===url?response(null,405):path.includes("?page=")?response(page(row)):response({...expected,jobId:"job2"}));
  await assert.rejects(api.listSkillPanorama(),{status:409});
});
