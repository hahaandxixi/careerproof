import test from 'node:test';
import assert from 'node:assert/strict';
import {reportPairLabel} from '../src/lib/report-pair.ts';
import * as pairLabels from '../src/lib/report-pair.ts';
import {displayJobTitle} from '../src/lib/demo-display-identity.js';
import * as reportDisplay from '../src/lib/report-display.ts';
import * as sourceLabels from '../src/lib/source-label.ts';
import * as evidenceAnchors from '../src/lib/evidence-anchor.ts';
import { readReportListState, reportListHref, reportOrigin, reportVersionHref, reportReturnOrigin, reportBackLink } from '../src/lib/report-navigation.ts';
import { materialReportContext, materialReportReturn } from '../src/lib/material-report-link.ts';

test('workspace origin survives material and report links within the existing allowlist',()=>{
 const target='/applications?q=Python&view=action&page=2#application-app-1';
 const origin=reportReturnOrigin(target);
 const file=materialReportContext('report-1','r2','rule-source-r2-2','all',origin);
 const back=materialReportReturn(Object.fromEntries(file));
 const url=new URL(back,'https://careerproof.invalid');
 assert.equal(url.hash,'#rule-source-r2-2');
 assert.deepEqual(reportBackLink(reportReturnOrigin(url.searchParams.get('from'))),{href:target,label:'求职工作台'});
 assert.equal(new URL(reportVersionHref('other-report',origin),'https://careerproof.invalid').searchParams.get('from'),target);
 assert.equal(reportBackLink(reportReturnOrigin('/applications?view=invalid&unrelated=1#bad')).href,'/applications');
 for (const value of ['//example.invalid/applications','/jobs/mine','/applications/../jobs','https://example.invalid/applications']) {
  assert.equal(reportBackLink(reportReturnOrigin(value)).href,'/reports');
 }
 assert.equal(reportBackLink(reportReturnOrigin('q=SQL&page=3&history=1')).href,'/reports?q=SQL&page=3&history=1');
});
test('report fragment navigation preserves opaque router history state for route-away/back',()=>{
 assert.equal(typeof evidenceAnchors.navigateEvidenceFragment,'function');
 const opaque={routerTree:['reports','saved'],marker:'opaque-router-state'};
 const events=[],view={location:{hash:''},history:{state:opaque,pushState(state,_unused,url){this.state=state;view.location.hash=url;events.push('push');}},dispatchEvent(event){events.push(event.type);return true;}};
 evidenceAnchors.navigateEvidenceFragment('#report-materials',view);
 assert.equal(view.history.state,opaque);assert.equal(view.location.hash,'#report-materials');assert.deepEqual(events,['push','hashchange']);
 evidenceAnchors.navigateEvidenceFragment('#report-materials',view);assert.equal(events.length,2);
 assert.throws(()=>evidenceAnchors.navigateEvidenceFragment('/portfolio',view));
});
test('main text removes only a known frozen material path prefix, keeping unknown identifiers and source text intact',()=>{
 assert.equal(typeof sourceLabels.materialPathReadingText,'function');
 const materials=[{kind:'project',id:'c90a4283-f9ab-4247-8fdc-16ef6e7ae56a',title:'作品',versionNumber:2}];
 const raw='请核对 c90a4283-f9ab-4247-8fdc-16ef6e7ae56a/test_pipeline.py 与 unrelated-id/notes.md';
 assert.equal(sourceLabels.materialPathReadingText(raw,materials),'请核对 test_pipeline.py 与 unrelated-id/notes.md');
 assert.equal(sourceLabels.materialPathReadingText(raw,[]),raw);
});
const saved=(id,extra={})=>({id,jobId:'6c8ad563-ebf8-427c-b4a3-82905f37dbd0',jobTitle:'数据工程实习生 · 合成流程验收',candidateId:'owner',createdAt:'2026-11-05T12:00:00Z',analysisMode:'rules',materials:[{kind:'project',id:'c90a4283-f9ab-4247-8fdc-16ef6e7ae56a',title:'数据清洗 · 本地验收',versionNumber:2}],...extra});
test('selector options expose named fixed materials and exact time before selection',()=>{
 assert.equal(typeof pairLabels.reportPairOptionLabel,'function');
 const value=pairLabels.reportPairOptionLabel(saved('option'));
 assert.match(value,/2026/);assert.match(value,/数据清洗工具 v2/);assert.doesNotMatch(value,/c90a4283|规则分析/);
 const first=saved('first'),second=saved('second',{materials:[{kind:'project',id:'other-version',title:'另一个具名项目',versionNumber:2}]});
 const peers=[first,second];
 assert.notEqual(pairLabels.reportPairOptionLabel(first,peers),pairLabels.reportPairOptionLabel(second,peers));
 assert.match(reportPairLabel(first,peers),/数据清洗工具 v2/);
 assert.match(reportPairLabel(second,peers),/另一个具名项目 v2/);
 assert.equal(second.materials[0].id,'other-version');
});
test('report selector uses natural job, exact time and named fixed versions, never short IDs or analysis jargon',()=>{
 const row=saved('1234abcd-0000-0000-0000-000000000000');const text=reportPairLabel(row);
 assert.match(text,/数据工程实习生/);assert.match(text,/数据清洗工具 v2/);assert.match(text,/2026/);
 assert.doesNotMatch(text,/1234abcd|c90a4283|规则分析|合成流程验收|本地验收/);
});
test('same-time same-version reports retain distinct stable values and understandable duplicate labels',()=>{
 const a=saved('report-a'),b=saved('report-b');const peers=[b,a];
 assert.notEqual(reportPairLabel(a,peers),reportPairLabel(b,peers));
 assert.match(reportPairLabel(a,peers),/报告 report-a/);assert.match(reportPairLabel(b,peers),/报告 report-b/);
 assert.equal(reportPairLabel(a,peers),reportPairLabel(a,[a,b]));
 assert.equal(a.id,'report-a');assert.equal(a.materials[0].id,'c90a4283-f9ab-4247-8fdc-16ef6e7ae56a');
});
test('historical diagnostic aliases win before generic marker removal',()=>{
 const raw='材料证据状态 · 三态合成验收';
 assert.equal(displayJobTitle(raw,'1233f1e2-169f-4ea5-a5a0-542fa940e897'),'材料核查实习生');
 assert.equal(displayJobTitle(raw,'real-job'),'材料证据状态 · 三态');
 assert.equal(displayJobTitle('材料证据状态 · 三态核查','real-job'),'材料证据状态 · 三态核查');
});
test('ordinary source labels distinguish AI success, unrequested analysis and budget-blocked fallback honestly',()=>{
 assert.equal(typeof reportDisplay.reportReadingStatus,'function');
 assert.equal(reportDisplay.reportReadingStatus(saved('x')),null);
 const blocked=reportDisplay.reportReadingStatus(saved('x',{analysisMode:'ai_evidence',aiFallbackUsed:true,items:[{aiStatus:'rules_only'}]}));
 assert.equal(blocked.label,'AI 分析未完成');assert.equal(blocked.reason,'');
 const budgetBlocked=reportDisplay.reportReadingStatus(saved('x',{analysisMode:'rules',aiFallbackUsed:true,aiProcess:{fallbackReason:'budget_admission'},items:[{aiStatus:'fallback'}]}));
 assert.equal(budgetBlocked.label,'本次 AI 用量检查未通过');

 const invalid=reportDisplay.reportReadingStatus(saved('x',{analysisMode:'ai_evidence',aiFallbackUsed:true,aiProcess:{fallbackReason:'invalid_output_or_config'},items:[{aiStatus:'rules_only'}]}));
 assert.equal(invalid.label,'AI 结果未通过校验');assert.equal(invalid.reason,'');
 assert.equal(reportDisplay.reportReadingStatus(saved('x',{analysisMode:'ai_evidence',aiFallbackUsed:true})).label,'暂无可用分析结果');
 assert.equal(reportDisplay.reportReadingStatus(saved('x',{analysisMode:'ai_evidence',aiFallbackUsed:false,items:[{aiStatus:'validated'}]})).label,'AI 分析完成');
});

test("reports preserve a validated list origin across detail and historical links",()=>{
 const jobId="6c8ad563-ebf8-427c-b4a3-82905f37dbd0";
 const state=readReportListState(new URLSearchParams({q:"SQL",jobId,page:"2",history:"1",scope:"all"}));
 const detail=new URL(reportVersionHref("history",reportListHref(state).split("?")[1]),"http://localhost");
 assert.equal(reportListHref(reportOrigin(detail.searchParams.get("from"))),`/reports?q=SQL&jobId=${jobId}&page=2&history=1`);
 assert.equal(reportListHref({...state,q:"",jobId:"",page:1}),"/reports?history=1");
 assert.equal(reportListHref(reportOrigin("jobId=https://example.invalid&page=-5&scope=external")),"/reports");
 assert.equal(reportListHref(reportOrigin(`q=SQL&jobId=${jobId}&page=2&scope=all`)),`/reports?q=SQL&jobId=${jobId}&page=2`);
 assert.equal(reportListHref({...state,includeHistory:false}),`/reports?q=SQL&jobId=${jobId}&page=2`);
});
test("visible option times separate different seconds within a minute",()=>{
 const a=saved("first",{createdAt:"2026-11-05T12:00:05Z"});
 const b=saved("second",{createdAt:"2026-11-05T12:00:45Z"});
 assert.notEqual(pairLabels.reportPairOptionLabel(a,[a,b]),pairLabels.reportPairOptionLabel(b,[a,b]));
});

test("report card origin survives nested reading, preserving its control and ignoring unknown destinations", () => {
 const anchor = "report-card-compare-original";
 const source = new URLSearchParams({ q: "SQL#", history: "1", page: "2", focus: anchor }).toString();
 const detail = new URL(reportVersionHref("other-report", source, "#requirement-r2"), "http://localhost");
 const origin = reportReturnOrigin(detail.searchParams.get("from"));
 assert.equal(detail.hash, "#requirement-r2");
 assert.equal(reportBackLink(origin).href, "/reports?q=SQL%23&page=2&history=1#" + anchor);
 for (const focus of ["report-card-delete-original", "javascript:alert(1)", "report-card-title-" + "x".repeat(201)]) {
   assert.equal(reportBackLink(reportReturnOrigin(new URLSearchParams({ q: "SQL", focus }).toString())).href, "/reports?q=SQL");
 }
 assert.equal(reportBackLink(reportReturnOrigin(null)).href, "/reports");
});

test("the selected version group survives detail and comparison returns without filtering the job list", async () => {
 const { reportCardLink } = await import("../src/lib/report-navigation.ts");
 for (const action of ["open", "compare"]) {
  const link=reportCardLink("report-2",action,"q=Python&page=2&versions=report-1",action==="compare"?"report-4":undefined);
  const url=new URL(link.href,"http://localhost");
  assert.equal(url.searchParams.get("compareBase"),action==="compare"?"report-4":null);
  assert.equal(url.hash,action==="compare"?"#report-comparison":"");
  assert.equal(reportBackLink(reportReturnOrigin(url.searchParams.get("from"))).href,
   `/reports?q=Python&page=2&versions=report-1#report-card-${action}-report-2`);
 }
 assert.equal(reportBackLink(reportReturnOrigin("versions=../../bad")).href,"/reports");
});
