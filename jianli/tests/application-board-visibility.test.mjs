import { applicationAnchorId } from "../src/lib/notification-session.ts";
import * as roundNames from "../src/lib/interview-rounds.ts";
import * as evidenceCounts from "../src/lib/application-evidence-counts.ts";
import * as verdicts from "../src/lib/verdict-display.js";
const { EVIDENCE_FILTERS } = verdicts;
import * as supportIndex from "../src/lib/support-index.js";
import * as heatmap from "../src/lib/heatmap-cell.js";
import * as demoIdentity from "../src/lib/demo-display-identity.js";
// Execute the real Workspace/event handlers with deterministic hooks and API
// promises. These are component behavior tests, not real browser visibility.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { comparableApplicationGroup, comparableRadarAxes, comparisonCandidateIds, mixedComparisonBasis } from "../src/lib/application-comparison.ts";
import { createApplicationBoardSession, initialApplicationBoardState } from "../src/lib/application-board-session.ts";
import { evidenceWorkspace } from "../src/lib/evidence-workspace.ts";
import { createRefreshGate } from "../src/lib/refresh-gate.ts";
import { createApplicationAnchorRevealer } from "../src/lib/application-anchor.ts";
import { invalidNarrativeCitations, readableCitationText } from "../src/lib/report-citations.ts";
import * as boardHistory from "../src/lib/application-board-history.ts";
import * as handoff from "../src/lib/application-handoff.ts";
import { trackReadRetryFocus } from "../src/lib/read-retry-focus.ts";
import * as radar from "../src/lib/skill-radar.ts";
import * as verificationDraft from "../src/lib/verification-reply-draft.ts";
import * as sourceLabel from "../src/lib/source-label.ts";
import * as reportTimestampModule from "../src/lib/report-timestamp.ts";

const require=createRequire(import.meta.url),React=require("react"),{transform}=require("sucrase");
const {renderToStaticMarkup}=require("react-dom/server");
class ApiError extends Error {
 constructor(status){super(`HTTP ${status}`);this.status=status;}
}
const originals=new Map(["window","document","location","requestAnimationFrame","cancelAnimationFrame"].map(k=>[k,globalThis[k]]));
const cleanups=[];
afterEach(()=>{while(cleanups.length)cleanups.pop()();for(const[k,v]of originals){if(v===undefined)delete globalThis[k];else globalThis[k]=v;}});
const walk=node=>!node||typeof node!=="object"?[]:[node,...React.Children.toArray(
  ["CandidateOverview","EvidenceRoster","SingleReadingSwitch"].includes(node.type?.name) ? node.type(node.props) : node.props?.children,
).flatMap(walk)];
const text=node=>typeof node==="string"||typeof node==="number"?String(node):node?.type?.testName==="identity"?demoIdentity.identityLabel(node.props.name,node.props.identityId):React.Children.toArray(node?.props?.children).map(text).join("");

function fixture(count=2,editRow=value=>value,options={}){
 const cells=[],effects=[],frames=new Map();let cursor=0,frame=0;
 const same=(a,b)=>a&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
 const memo=(fn,deps)=>{const i=cursor++;if(!cells[i]||!same(cells[i].deps,deps))cells[i]={deps,value:fn()};return cells[i].value;};
 const hooks={useState(initial){const i=cursor++;if(!(i in cells))cells[i]=initial;return[cells[i],v=>{cells[i]=typeof v==="function"?v(cells[i]):v;}];},
  useRef(initial){const i=cursor++;cells[i]??={current:initial};return cells[i];},useMemo:memo,useCallback:(fn,deps)=>memo(()=>fn,deps),
  useEffect(fn,deps){const i=cursor++;if(!cells[i]||!same(cells[i].deps,deps)){const old=cells[i]?.cleanup;cells[i]={deps};effects.push(()=>{old?.();cells[i].cleanup=fn();});}}};
 hooks.useLayoutEffect = hooks.useEffect;
 const win=new EventTarget(),doc=Object.assign(new EventTarget(),{visibilityState:"visible",getElementById:()=>null});
 win.confirm = () => true;
 const intervals = new Map(), deadlines = new Map();
 let timerId = 0;
 win.setInterval = (fn, ms) => { intervals.set(++timerId, { fn, ms }); return timerId; };
 win.clearInterval = id => intervals.delete(id);
 win.setTimeout = (fn, ms) => { deadlines.set(++timerId, { fn, ms }); return timerId; };
 win.clearTimeout = id => deadlines.delete(id);
 const jobId=options.jobId??"job-a",ownerId=options.ownerId??"enterprise-a";
 win.location={search:options.search??"",pathname:`/jobs/${jobId}/applications`,hash:"",href:`http://localhost/jobs/${jobId}/applications`};
 win.scrollY=0;win.scrollTo=(_x,y)=>{win.scrollY=y;};
 win.history={state:structuredClone(options.historyState??null),replaceState(state){this.state=state;}};
 globalThis.window=win;globalThis.document=doc;globalThis.location=win.location;
 globalThis.requestAnimationFrame=fn=>{frames.set(++frame,fn);return frame;};globalThis.cancelAnimationFrame=id=>frames.delete(id);
 const counts={list:0,open:0,reply:0,detail:0};const queries=[];const interviewCalls=[];let authorized=true,waiter=null,prints=0;
 const reads = {};
 win.print=()=>{prints++;};
 const report={id:"report-a",summary:"合成固定报告",createdAt:"2026-10-27T00:00:00Z",items:[],materials:options.materials??[],aiFallbackUsed:false};
 const row=id=>editRow({id,jobId,candidateId:"user-"+id,reportId:`report-${id}`,candidateName:`候选人${id}`,status:"viewed",replyKind:null,replyText:null,replyReferences:[],overallScore:10,events:[],fixedRequirementBasisComplete:true,comparisonBasis:"same",dimensions:[{requirementId:"r1",title:"Python要求",skill:"Python",score:10,verdict:"claimed_only",weight:1}]});
 const allRows=()=>[...Array.from({length:count},(_,i)=>row(String.fromCharCode(97+i)))].filter(row=>authorized||row.id!=="a");
 const pageResult=requested=>{const rows=allRows();const page=Math.min(requested,Math.max(1,Math.ceil(rows.length/20)));return {items:rows.slice((page-1)*20,page*20),total:rows.length,page,pageSize:20};};
 const projection=filters=>{
  const people=filters.q==="无匹配"?[]:allRows();
  const requirements=new Map(),unplaced=[];
  for(const app of people){
   if(!app.dimensions.length)unplaced.push(app.id);
   for(const dim of app.dimensions){
    const key=app.fixedRequirementBasisComplete===false?app.id+":"+dim.requirementId:dim.requirementId+":"+dim.title;
    if(!requirements.has(key))requirements.set(key,{key,requirementId:dim.requirementId,title:dim.title,basis:app.fixedRequirementBasisComplete===false?"unconfirmed":"current",buckets:Object.fromEntries([...evidenceCounts.primaryEvidenceBuckets,...evidenceCounts.otherEvidenceBuckets].map(bucket=>[bucket,[]]))});
    const review=options.fixedItems?.(app.id)?.find(item=>item.requirementId===dim.requirementId)?.confirmationStatus;
    const verdict=({supported:"supported",verified:"supported",claimed_only:"claimed",partial:"gap",gap:"gap",unsupported:"unsupported"})[dim.verdict];
    const bucket=review==="rejected"||review==="corrected"?review:verdict??"unrecorded";
    requirements.get(key).buckets[bucket].push(app.id);
   }
  }
  return { people, requirements:[...requirements.values()], unplaced };
 };
 const api={listEnterprises:async()=>[{role:options.role??"hr"}],getJob:async()=>({id:jobId,title:"测试岗位"}),jobApplications:async(_job,page,size,filters)=>{counts.list++;queries.push({page,size,...filters});return waiter?waiter:pageResult(page);},jobApplicationEvidenceCounts:async(_job,filters)=>projection(filters),applicationDetail:async id=>{counts.detail++;if(reads.detail)return reads.detail;if(id==="a"&&!authorized){if(options.printRevocation==="status")return {...row(id),status:"withdrawn"};if(options.printRevocation)throw new ApiError(options.printRevocation);throw Error("已撤回授权");}if(counts.reply&&options.confirmedReplyReadFails)throw Error("回执后的读取失败");return row(id);},
  openApplication:async id=>{counts.open++;if(reads.open)return reads.open;return {...row(id),report:{...report,id:`report-${id}`,jobId,items:options.fixedItems?.(id)??[]}};},
  replyApplication:async id=>{counts.reply++;if(options.confirmedReplyReadFails)return {...row(id),status:"replied"};throw Error("test must not send");},downloadApplicationResume:async()=>{throw Error("test must not download");}};
 const stub=name=>Object.assign(()=>null,{testName:name});const Radar=stub("radar");
 const modules={"./ReportMaterialVersions":{__esModule:true,default:stub("materials")},"@/lib/demo-display-identity.js":demoIdentity,"./IdentityName":{__esModule:true,default:Object.assign(({name})=>name,{testName:"identity"})},"@/lib/report-citations":{invalidNarrativeCitations,readableCitationText},react:hooks,"react/jsx-runtime":require("react/jsx-runtime"),"next/dynamic":{default:()=>Radar,__esModule:true},"next/link":{default:stub("link"),__esModule:true},
  "./ReviewQueue":{default:stub("job-queue"),__esModule:true},
  "./TechnicalReview":{ReviewerWorkspace:stub("reviewer-workspace"),default:stub("technical-review"),__esModule:true},
  "./ApplicationReply":{default:stub("reply"),__esModule:true},"./CandidatePairComparison":{default:stub("pair"),PairReadingSwitch:stub("pair-reading-switch"),__esModule:true},"./SourceIdentity":{default:stub("source"),SourceIdentityDetails:stub("source-details"),__esModule:true},"./EvidenceSnippet":{default:stub("evidence"),__esModule:true},"./ListPagination":{default:stub("pagination"),__esModule:true},
  "@/lib/interview-rounds":roundNames,"@/lib/application-evidence-counts":evidenceCounts,"./CandidateOverview.module.css": { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) },
  "./ReviewInterview.module.css": { __esModule: true, default: new Proxy({}, { get: (_, key) => String(key) }) },
  "@/lib/api/client":{api,ApiError,errorMessage:e=>e.message,request:(path,init={},...rest)=>{
    const isScheduling = path === "/workspace/jobs" ||
      path.startsWith("/interview-requests") ||
      /^\/enterprises\/[^/]+\/staff$/.test(path) ||
      (path.startsWith("/applications/") && path.endsWith("/interview-requests"));
    if (!isScheduling) return options.writeHandoff(path, init, ...rest);
    interviewCalls.push({path,method:init?.method??"GET",body:typeof init?.body==="string"?JSON.parse(init.body):undefined});
    return options.interviewRequest
      ? options.interviewRequest(path,init,...rest)
      : Promise.resolve(path === "/interview-requests" || path.startsWith("/interview-requests?") ? [] : path === "/workspace/jobs" ? [] : /^\/enterprises\/[^/]+\/staff$/.test(path) ? [] : {});
  }},"@/lib/notification-session":{applicationAnchorId,clearApplicationAnchor:()=>{},includeApplicationTarget:async rows=>rows},
  "@/lib/application-anchor":{createApplicationAnchorRevealer},"./AccessGate":{default:stub("gate"),__esModule:true},"./AuthProvider":{useAuth:()=>({user:{id:ownerId}})},
  "@/lib/application-comparison":{applicationFilterView:(items)=>({visible:items,empty:false,selectedOutside:false}),mixedComparisonBasis:options.checkMixedBasis?mixedComparisonBasis:()=>false,comparableApplicationGroup,comparableRadarAxes,comparisonCandidateIds},
  "@/lib/support-index.js":supportIndex,"./SupportMeasureDetails":{default:stub("measure-details"),__esModule:true},"@/lib/evidence-workspace":{evidenceWorkspace},"@/lib/evidence-display":{RULE_SCORE_CAP_NOTE:"规则说明",evidenceLevelName:String},"@/lib/report-display":{reportModeLabel:()=>"规则",reportSummaryText:String},
  "@/lib/heatmap-cell.js":heatmap,"@/lib/application-board-session":{createApplicationBoardSession,initialApplicationBoardState},"@/lib/refresh-gate":{createRefreshGate},
  "@/lib/application-board-history":boardHistory,"@/lib/read-retry-focus":{trackReadRetryFocus},
  "./ApplicationVerification":{default:stub("verification"),__esModule:true},"@/lib/skill-radar":radar,"@/lib/verification-reply-draft":verificationDraft,
  "@/lib/verdict-display.js":verdicts,
  "@/lib/source-label":sourceLabel,"react-dom":{createPortal:element=>element,flushSync:fn=>fn()},"@/lib/report-timestamp":reportTimestampModule};
 const loadComponent=name=>{
  const code=transform(readFileSync(new URL(`../src/components/${name}.tsx`,import.meta.url),"utf8"),{transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code;
  const mod={exports:{}};new Function("require","module","exports",code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
  return mod.exports;
 };
 modules["./ReportScope"]=loadComponent("ReportScope");
 const fixedReport=loadComponent("ApplicationFixedReport");
 modules["./ApplicationFixedReport"]=fixedReport;
 const access = { exports: {} };
 const accessSource = readFileSync(new URL("../src/lib/recruitment-api.ts", import.meta.url), "utf8");
 const accessCode = transform(accessSource, { transforms: ["typescript", "imports"] }).code;
 new Function("require", "module", "exports", accessCode)(key => {
  if (key === "./recruitment") return {};
  assert.equal(key, "./api/client");
  return { request: options.readAccess, bindApiSession: () => ({ assertCurrent() {} }) };
 }, access, access.exports);
 modules["@/lib/recruitment-api"] = access.exports;
 modules["@/lib/application-handoff"]=handoff;
 const scheduling = { exports: {} };
 const schedulingCode = transform(readFileSync(new URL("../src/lib/scheduling.ts", import.meta.url), "utf8"), { transforms: ["typescript", "imports"] }).code;
 new Function("require", "module", "exports", schedulingCode)(key => {
  assert.ok(key in modules, key);
  return modules[key];
 }, scheduling, scheduling.exports);
 modules["@/lib/scheduling"] = scheduling.exports;
 modules["./ReviewInterview"]=loadComponent("ReviewInterview");
 modules["./ApplicationHandoff"]=loadComponent("ApplicationHandoff");
 modules["./CandidateOverview"]=loadComponent("CandidateOverview");
 modules["./VerificationPrintSheet"]=loadComponent("VerificationPrintSheet");
 const navigation = {exports:{}};
 const navCode = transform(readFileSync(new URL("../src/lib/site-navigation.ts", import.meta.url), "utf8"), {transforms:["typescript","imports"]}).code;
 new Function("require", "module", "exports", navCode)(key => {
  assert.equal(key,"./notification-session");
  return modules["@/lib/notification-session"];
 },navigation,navigation.exports);
 modules["@/lib/site-navigation"] = navigation.exports;
 const board=loadComponent("ApplicationBoard");
 const render=()=>{cursor=0;const outer=board.default({jobId});const shell=outer.props.children.type(outer.props.children.props);
  const entry=shell.type?.testName==="reviewer-workspace"?shell.props.children:shell;
  if(typeof entry.type!=="function"||entry.type.name!=="Workspace")return entry;
  const tree=entry.type(entry.props);tree.props.ref.current={getBoundingClientRect:()=>({height:2400}),querySelector:options.workspaceQuery??(()=>null),querySelectorAll:options.workspaceQueryAll??(()=>[])};return tree;};
 const settle=async()=>{for(let i=0;i<25;i++){render();while(effects.length)effects.shift()();await Promise.resolve();}for(const[id,fn]of frames){frames.delete(id);fn();}return render();};
 function reveal(tree,id){
  const overview=walk(tree).find(node=>node.type?.name==="CandidateOverview");
  const data=overview?.props.evidence;
  const row=data?.requirements.find(row=>Object.values(row.buckets).some(ids=>ids.includes(id)));
  const bucket=row&&Object.keys(row.buckets).find(key=>row.buckets[key].includes(id));
  if(row&&bucket)overview.props.onOpenBucket({key:row.key,bucket});
  else if(data?.unplaced.includes(id))overview.props.onOpenBucket({key:"unplaced",bucket:"unrecorded"});
  return render();
 }
 cleanups.push(()=>cells.forEach(cell=>{cell?.cleanup?.();}));
 return{render,settle,counts,queries,interviewCalls,Radar,nodes:walk,row,reveal,CompleteFixedRequirements:fixedReport.CompleteFixedRequirements,
  poll(){assert.equal(intervals.size,1); for(const {fn,ms} of intervals.values()){assert.equal(ms,15000);fn();}},
  expire(){assert.equal(deadlines.size,1);for(const {fn,ms} of deadlines.values()){assert.equal(ms,10000);fn();}},
  printSheet(tree){return walk(tree).find(node=>node.type===modules["./VerificationPrintSheet"].default);},
  printCount(){return prints;},
  fixedReading(tree){const element=walk(tree).find(node=>node.type===fixedReport.default);return element&&fixedReport.default(element.props);},
  bookmark(){return structuredClone(win.history.state);},unmount(){cells.forEach(cell=>{cell?.cleanup?.();});},
  backTo(state){win.history.state=structuredClone(state);win.dispatchEvent(new Event("popstate"));},
  blur(){win.dispatchEvent(new Event("blur"));return render();},
  focus(){win.dispatchEvent(new Event("focus"));return render();},
  hide(){doc.visibilityState="hidden";doc.dispatchEvent(new Event("visibilitychange"));return render();},
  show(){doc.visibilityState="visible";doc.dispatchEvent(new Event("visibilitychange"));win.dispatchEvent(new Event("focus"));win.dispatchEvent(new Event("pageshow"));return render();},
  revoke(){authorized=false;},waitFor(value){waiter=value;},deferRead(stage,promise){reads[stage]=promise;},button(tree,label){
   const find=root=>walk(root).find(n=>n.type==="button"&&text(n)===label);
   const candidate=/^候选人([a-z])$/.exec(label);
   const found=find(tree)??(candidate&&find(reveal(tree,candidate[1])));
   assert.ok(found,label);return found;
  },
  radar(tree){return walk(tree).find(n=>n.type===Radar);}};
}

const handoffControl = tree => walk(tree).find(node => node.type?.name === "ApplicationHandoff");
const reviewed = row => ({ ...row, jobTitle: "数据工程师", canTransfer: true, workflowVersion: 3, transferredToHr: false });

test("部门直达只取一份投递，管理员与没有目标的部门成员都不读取整份名单", async () => {
  for(const role of ["owner","reviewer"]) {
    const h=fixture(2,value=>value,{role});
    const entry=await h.settle();
    if (role === "reviewer") {
      assert.equal(entry.type.testName,"job-queue");
      assert.equal(entry.props.jobId,"job-a");
      assert.equal(entry.props.workspace.role,"reviewer");
    } else assert.notEqual(entry.type.testName,"job-queue");
    assert.equal(h.counts.list,0);
    assert.equal(h.counts.detail,0);
  }
  const id="a8ca7fea-b85a-40e4-8b65-83493f2ea164";
  const h=fixture(2,row=>({...row,canTransfer:true}),{role:"reviewer",search:"?applicationId="+id});
  const tree=await h.settle();
  assert.equal(h.counts.list,0);
  assert.ok(h.counts.detail>=1);
  assert.equal(h.nodes(tree).some(item=>item.type?.testName==="overview"),false);
});
test("可见岗位页定期复核，权限不变不刷新，失权后关闭已打开的报告", async () => {
 let checks = 0;
 const h = fixture(2, row => ({...reviewed(row), canTransfer:false, transferredToHr:true}), {
  async readAccess(path, init) {
   checks++;
   assert.equal(path, "/jobs/job-a/applications/access");
   assert.equal(init.cache, "no-store");
   return { versions: checks === 1 ? {a:3, b:3} : {b:3}, canTransfer:false };
  },
 });
 h.button(await h.settle(), "候选人a").props.onClick();
 const opened = await h.settle();
 assert.ok(h.fixedReading(opened));
 const lists = h.counts.list;
 h.poll();
 assert.ok(h.fixedReading(await h.settle()));
 assert.equal(h.counts.list, lists, "权限不变时保持原报告和编辑状态");
 h.revoke();
 h.poll();
 const closed = await h.settle();
 assert.equal(h.fixedReading(closed), undefined);
 assert.equal(h.counts.open, 1);
 assert.equal(h.counts.reply, 0);
 assert.equal(h.counts.list, lists + 1);
 assert.ok(walk(closed).some(n => n.props?.role === "alert" && text(n).includes("投递授权已变化")));
});

test("跨页证据名单中已撤回的候选人即使不在当前分页也触发重新读取", async () => {
 const versions = Object.fromEntries(Array.from({length:20}, (_,i) => [String.fromCharCode(97+i),3]));
 const h = fixture(21, reviewed, {readAccess:async () => ({versions, canTransfer:true})});
 const initial = await h.settle();
 const evidence = walk(initial).find(n => n.type?.name === "CandidateOverview").props.evidence;
 assert.equal(evidence.people.length, 21);
 const before = h.counts.list;
 h.poll();
 const refreshed = await h.settle();
 assert.equal(h.counts.list, before + 1);
 assert.ok(walk(refreshed).some(n => n.props?.role === "alert" && text(n).includes("投递授权已变化")));
});

test("切换候选人会取消先前的权限复核，迟到结果不关闭新报告", async () => {
 const pending = Promise.withResolvers();
 let signal;
 const h = fixture(2, reviewed, {readAccess(_path, init) {signal = init.signal; return pending.promise;}});
 h.button(await h.settle(), "候选人a").props.onClick();
 await h.settle();
 h.poll();
 h.button(h.render(), "候选人总览").props.onClick();
 h.button(await h.settle(), "候选人b").props.onClick();
 await h.settle();
 assert.equal(signal.aborted, true);
 pending.resolve({versions:{}, canTransfer:false});
 const report = handoffControl(await h.settle()).props.application;
 assert.equal(report.id, "b");
 assert.equal(h.counts.open, 2);
});

test("可见岗位页复核超时后移除私有信息，迟到成功不得恢复旧报告", async () => {
 const delayed = Promise.withResolvers();
 let signal;
 const h = fixture(1, reviewed, {readAccess(_path, init){signal = init.signal; return delayed.promise;}});
 h.button(await h.settle(), "候选人a").props.onClick();
 assert.ok(h.fixedReading(await h.settle()));
 h.poll();
 h.expire();
 assert.equal(signal.aborted, true);
 const cleared = await h.settle();
 assert.equal(h.fixedReading(cleared), undefined);
 assert.ok(walk(cleared).some(n => n.props?.role === "alert" && text(n).includes("暂时无法确认投递授权")));
 delayed.resolve({versions:{a:3}, canTransfer:true});
 assert.equal(h.fixedReading(await h.settle()), undefined);
 assert.equal(h.counts.open, 1);
});

test("成员降权后即使同一投递仍转交给 HR，也应清除部门操作", async () => {
 const h = fixture(1, reviewed, { readAccess: async () => ({versions:{a:3}, canTransfer:false}) });
 await openHandoff(h);
 h.poll();
 const tree = await h.settle();
 assert.equal(handoffControl(tree), undefined);
 assert.equal(h.fixedReading(tree), undefined);
});

async function openHandoff(h) {
 const tree = await h.settle();
 assert.equal(handoffControl(tree), undefined);
 h.button(tree, "候选人a").props.onClick();
 return handoffControl(await h.settle());
}

test("首次点击交接仅展示收件人与影响，取消不写入", async () => {
 for (const revoke of [false, true]) {
  let writes = 0;
  const h = fixture(1, row => ({ ...reviewed(row), transferredToHr: revoke }), {
   async writeHandoff() { writes++; return h.row("a"); },
  });
  await openHandoff(h);
  const render = () => {
   const control = handoffControl(h.render());
   return control.type(control.props);
  };
  const action = revoke ? "撤销转交" : "仅转交沟通";
  assert.doesNotMatch(text(render()), /确认仅转交|确认撤销/);
  h.button(render(), action).props.onClick();
  const prompt = render();
  assert.match(text(prompt), /候选人a · 数据工程师/);
  assert.match(text(prompt), revoke ? /本企业 HR 将无法继续查看.*面试将取消/ : /本企业 HR 可查看.*不会自动安排面试或发送面试邀请/);
  assert.ok(h.button(prompt, "确认" + action));
  h.button(prompt, "取消").props.onClick();
  assert.doesNotMatch(text(render()), /确认仅转交|确认撤销/);
  assert.equal(writes, 0);
 }
});

test("已回复的投递可确认转交和撤销，重复点击只发一次，重新读取时保留固定报告", async () => {
 const writes = [];
 const first = Promise.withResolvers();
 let workflowVersion = 3, transferredToHr = false;
 const h = fixture(1, row => ({ ...reviewed(row), status: "replied", workflowVersion, transferredToHr }), {
  async writeHandoff(path, init) {
   writes.push([path, init.method, JSON.parse(init.body)]);
   await first.promise;
   workflowVersion++;
   transferredToHr = !transferredToHr;
   return h.row("a");
  },
 });
 const component = await openHandoff(h);
 const report = component.props.application.report;
 const initialLists = h.counts.list;
 assert.equal(writes.length, 0);
 const pending = component.props.onConfirm();
 await component.props.onConfirm();
 assert.equal(handoffControl(h.render()).props.saving, true);
 assert.deepEqual(writes, [["/applications/a/handoff", "PUT", { version: 3, transferred: true }]]);
 first.resolve();
 await pending;
 const updated = handoffControl(await h.settle());
 assert.equal(updated.props.application.report, report);
 assert.equal(updated.props.application.transferredToHr, true);
 assert.equal(updated.props.application.status, "replied");
 assert.equal(updated.props.saving, false);
 await updated.props.onConfirm();
 assert.equal(writes.length, 2);
 assert.deepEqual(writes[1], ["/applications/a/handoff", "PUT", { version: 4, transferred: false }]);
 const revoked = handoffControl(await h.settle());
 assert.equal(revoked.props.application.transferredToHr, false);
 assert.equal(revoked.props.application.report, report);
 assert.equal(h.counts.list, initialLists + 2);
 assert.equal(h.counts.open, 1);
 assert.equal(h.counts.reply, 0);
});

test("交接冲突回读当前授权状态，不自动重试或覆盖另一位审核人的操作", async () => {
 let writes = 0;
 const h = fixture(1, row => ({ ...reviewed(row), workflowVersion: 3 + writes, transferredToHr: writes > 0 }), {
  async writeHandoff() { writes++; throw new ApiError(409); },
 });
 const control = await openHandoff(h);
 await control.props.onConfirm();
 const tree = await h.settle();
 assert.equal(writes, 1);
 assert.equal(handoffControl(tree).props.application.workflowVersion, 4);
 assert.equal(handoffControl(tree).props.application.transferredToHr, true);
 assert.ok(walk(tree).some(n => n.props?.role === "alert" && text(n).includes("交接状态已变化")));
});

test("交接期间求职者撤回，清除旧报告与操作入口", async () => {
 const h = fixture(1, reviewed, { async writeHandoff() { h.revoke(); throw new ApiError(403); } });
 const control = await openHandoff(h);
 await control.props.onConfirm();
 const tree = await h.settle();
 assert.equal(handoffControl(tree), undefined);
 assert.equal(h.fixedReading(tree), undefined);
 assert.ok(walk(tree).some(n => n.props?.role === "alert" && text(n).includes("投递已撤回")));
});

test("迟到的交接拒绝不会关闭另一位候选人的固定报告", async () => {
 const result = Promise.withResolvers();
 const h = fixture(2, reviewed, { writeHandoff: () => result.promise });
 const control = await openHandoff(h);
 const pending = control.props.onConfirm();
 h.button(h.render(), "候选人总览").props.onClick();
 h.button(await h.settle(), "候选人b").props.onClick();
 const current = handoffControl(await h.settle());
 assert.equal(current.props.application.id, "b");
 result.reject(new ApiError(404));
 await pending;
 const after = await h.settle();
 assert.equal(handoffControl(after).props.application.report, current.props.application.report);
 assert.doesNotMatch(text(after), /投递已撤回/);
});

function printableRequirements() {
 return Array.from({length:32},(_,index)=>({
  requirementId:`print-${index}`,requirementTitle:`打印要求 ${index+1}`,verdict:"supported",
  evidenceList:index===31?[]:[{
   filePath:`analysis/${"long-path/".repeat(8)}source-${index+1}.py`,
   lineStart:14+index,lineEnd:17+index,snippet:"PRIVATE_SNIPPET",
  }],
 }));
}

async function openPrintableReport(h) {
 let tree=await h.settle();
 h.button(tree,"候选人a").props.onClick();
 tree=await h.settle();
 assert.equal(h.printSheet(tree),undefined,"平时只显示固定报告，打印时才创建摘要");
 assert.equal(walk(tree).filter(node=>node.type==="button" && text(node)==="打印核验摘要").length,1);
 const print=h.button(tree,"打印核验摘要");
 return async()=>{print.props.onClick({currentTarget:{isConnected:true}});return h.settle();};
}

test("print sheet keeps every requirement and citation in fixed order across pages",async()=>{
 const items=printableRequirements();
 const h=fixture(1,undefined,{fixedItems:()=>items});
 const click=await openPrintableReport(h);
 const tree=await click();
 assert.equal(h.printCount(),1);
 const html=renderToStaticMarkup(h.printSheet(tree));
 const rows=[...html.matchAll(/<li class="verification-print-item">(.+?)<\/li>(?=<li class="verification-print-item">|<\/ol>)/g)];
 assert.equal(rows.length,items.length);
 for(const [index,[,body]] of rows.entries()){
  assert.ok(body.includes(`<span>${String(index+1).padStart(2,"0")}</span> ${items[index].requirementTitle}</h2>`));
  assert.ok(body.includes(index===31 ? "暂无引用" : `>L${14+index}–L${17+index}</span>`));
 }
 assert.doesNotMatch(html,/PRIVATE_SNIPPET|合成固定报告/);
 const printCss=readFileSync(new URL("../src/app/styles/enterprise.css",import.meta.url),"utf8");
 assert.match(printCss,/\.verification-print-item,[^}]+break-inside:\s*avoid/);
 assert.match(printCss,/\.verification-print-lines\s*\{[^}]+white-space:\s*nowrap/);
});

for(const revocation of ["status",403,404,410]){
 test(`print recheck clears the stale report and never prints after revocation (${revocation})`,async()=>{
  const h=fixture(1,undefined,{fixedItems:printableRequirements,printRevocation:revocation});
  const click=await openPrintableReport(h);
  assert.ok(h.printSheet(await click()));
  const before=h.counts.open;
  h.revoke();
  const tree=await click();
  assert.equal(h.printCount(),1);
  assert.equal(h.counts.open,before);
  assert.equal(h.printSheet(tree),undefined);
  assert.equal(h.fixedReading(tree),undefined);
  assert.equal(walk(tree).find(node=>node.props?.role==="alert"&&text(node).includes("该候选人已撤回投递授权，无法导出核验摘要"))?.type,"p");
 });
}

for (const stage of ["detail", "open"]) {
 for (const revocation of ["withdrawn", 403, 404, 410]) {
  test(`a view switch during print ${stage} still clears access (${revocation})`, async () => {
   const h = fixture(1, undefined, { fixedItems: printableRequirements });
   await openPrintableReport(h);
   const source = { isConnected: true };
   const response = Promise.withResolvers();
   h.deferRead(stage, response.promise);
   const calls = h.counts[stage];
   h.button(h.render(), "打印核验摘要").props.onClick({ currentTarget: source });
   const tree = await h.settle();
   assert.equal(h.counts[stage], calls + 1);
   assert.ok(h.fixedReading(tree));
   h.button(tree, "单人核对").props.onClick();
   source.isConnected = false;
   const radarView = await h.settle();
   assert.ok(h.radar(radarView));
   assert.equal(h.fixedReading(radarView), undefined);
   const lists = h.counts.list;
   h.revoke();
   if (revocation === "withdrawn") response.resolve({ ...h.row("a"), status: revocation });
   else response.reject(new ApiError(revocation));
   const after = await h.settle();
   assert.equal(h.fixedReading(after), undefined);
   assert.equal(h.radar(after), undefined);
   assert.equal(h.printSheet(after), undefined);
   assert.equal(h.printCount(), 0);
   assert.ok(h.counts.list > lists);
   assert.equal(walk(after).find(node => node.props?.role === "alert" &&
    text(node).includes("该候选人已撤回投递授权，无法导出核验摘要"))?.type, "p");
  });
 }
}

test("a late print denial does not clear a different selected report", async () => {
 const h = fixture(2, undefined, { fixedItems: printableRequirements });
 const click = await openPrintableReport(h);
 const response = Promise.withResolvers();
 h.deferRead("detail", response.promise);
 const reviewing = await click();
 h.button(reviewing, "候选人总览").props.onClick();
 h.button(await h.settle(), "候选人b").props.onClick();
 const reportOwner = tree => walk(tree).find(node => node.type?.name === "ApplicationFixedReport")?.props.application.id;
 assert.equal(reportOwner(await h.settle()), "b");
 response.reject(new ApiError(404));
 const after = await h.settle();
 assert.equal(reportOwner(after), "b");
 assert.equal(h.printSheet(after), undefined);
 assert.equal(h.printCount(), 0);
});

test("HR can still read authorized reports without mounting technical interview prompts",async()=>{
 for(const canTransfer of [false,true]){
  const h=fixture(2,row=>({...row,canTransfer}));
  let tree=await h.settle();h.button(tree,"候选人a").props.onClick();tree=await h.settle();
  assert.equal(walk(tree).find(node=>node.type?.name==="ApplicationFixedReport")?.props.application.report.id,"report-a");
  assert.ok(!walk(tree).some(node=>node.type?.testName==="verification"));
  assert.doesNotMatch(text(tree),/面试追问与材料依据/);
  h.unmount();
 }
});

test("verification questions preserve the selected reply type and stay with the fixed recipient",async()=>{
 const question={requirementId:"r1",requirementIndex:0,requirementTitle:"Python要求",question:"请说明测试范围。",citationIds:["R1-E1"]};
 const first="a8ca7fea-b85a-40e4-8b65-83493f2ea164",second="b8ca7fea-b85a-40e4-8b65-83493f2ea164";
 const workspace=id=>fixture(2,reviewed,{role:"reviewer",search:"?applicationId="+id,
   fixedItems:()=>[{requirementId:"r1",requirementTitle:"Python要求",skill:"Python",evidenceList:[]}]});
 const h=workspace(first);
 let tree=await h.settle();
 assert.match(text(tree),/面试追问与材料依据/);
 const kind=()=>walk(tree).find(node=>node.type==="select"&&walk(node).some(child=>child.type==="option"&&child.props.value==="continue"));
 const editor=()=>walk(tree).find(node=>node.type==="textarea");
 const confirmation=()=>walk(walk(tree).find(node=>node.type==="label"&&text(node).includes("我已核对正文"))).find(node=>node.type==="input");
 const verification=()=>walk(tree).find(node=>node.type?.testName==="verification");
 function addQuestion(){
  verification().props.onUseQuestion(question);
  tree=h.render();
 }
 function confirm(){
  confirmation().props.onChange({target:{checked:true}});
  tree=h.render();
 }
 assert.equal(kind().props.value,"continue");
 assert.deepEqual(walk(kind()).filter(node=>node.type==="option").map(node=>node.props.value),["continue","declined"]);
 assert.equal(verification().props.report.id,"report-"+first);
 for(const replyKind of ["continue","declined"]){
  kind().props.onChange({target:{value:replyKind}});
  editor().props.onChange({target:{value:"招聘者原稿"}});
  tree=h.render();
  confirm();
  addQuestion();
  const added=editor().props.value;
  assert.equal(kind().props.value,replyKind);
  assert.match(added,/招聘者原稿[\s\S]+【第1项：Python要求】[\s\S]+R1-E1/);
  assert.equal(confirmation().props.checked,false);
  assert.equal(h.button(tree,"确认发送站内回复").props.disabled,true);
  confirm();
  addQuestion();
  assert.equal(kind().props.value,replyKind);
  assert.equal(editor().props.value,added);
  assert.equal(confirmation().props.checked,true);
  assert.ok(walk(tree).some(node=>node.props?.role==="status"&&text(node).includes("已在回复草稿中")));
  const longDraft="长".repeat(2000);
  editor().props.onChange({target:{value:longDraft}});
  tree=h.render();
  confirm();
  addQuestion();
  assert.equal(kind().props.value,replyKind);
  assert.equal(editor().props.value,longDraft);
  assert.equal(confirmation().props.checked,true);
  assert.ok(walk(tree).some(node=>node.props?.role==="status"&&text(node).includes("2000 字上限")));
 }
 h.unmount();
 tree=await workspace(second).settle();
 assert.equal(verification().props.report.id,"report-"+second);
 assert.equal(kind().props.value,"continue");
 assert.equal(editor().props.value,"");
 assert.equal(confirmation().props.checked,false);
 assert.ok(!text(tree).includes("R1-E1"));
 assert.equal(h.counts.reply,0);
});

test("fixed report omits the generic rule follow-up but retains a validated AI gap",()=>{
 const {CompleteFixedRequirements}=fixture();
 const boilerplateEnd="文件存在不代表运行成功；记录真实性、业务覆盖和本人贡献仍未确认。";
 const item={requirementId:"r1",skill:"pytest",verdict:"supported",finalScore:10,formulaVersion:"evidence-v4",evidenceList:[],aiCitationIds:[],explanation:"保留规则解释",evidenceLevelGap:"先对照已有断言的输入、预期结果和未覆盖的异常场景，逐条核对本项岗位要求。已上传测试命名文件：test_pipeline.py。"+boilerplateEnd};
 const render=()=>require("react-dom/server").renderToStaticMarkup(React.createElement(CompleteFixedRequirements,{report:{items:[item],aiFallbackUsed:false}}));
 assert.match(render(),/保留规则解释/);
 assert.doesNotMatch(render(),/待核对：|先对照已有断言/);
 item.evidenceLevelGap="先对照上述函数的输入、条件分支、返回值与异常路径，逐条核对本项岗位要求。"+boilerplateEnd;
 assert.doesNotMatch(render(),/待核对：|先对照上述函数/);
 Object.assign(item,{aiStatus:"validated",aiInformationGap:"尚无失败响应测试记录"});
 assert.match(render(),/待核对：尚无失败响应测试记录/);
 Object.assign(item,{aiStatus:"not_used",evidenceLevelGap:"缺少实际运行环境记录"});
 assert.match(render(),/待核对：缺少实际运行环境记录/);
});

test("tab return reauthorizes the fixed report before showing an unsent draft and requires confirmation again",async()=>{
 const h=fixture();let tree=await h.settle();h.button(tree,"候选人a").props.onClick();tree=await h.settle();
 h.radar(tree).props.onRequirementChange("r1");tree=h.render();
 const fixedSource=walk(h.fixedReading(tree)).find(n=>n.props?.className==="enterprise-fixed-source");
 assert.ok(fixedSource,"fixed report keeps a linked source detail");
 assert.equal(fixedSource.props.children.props.embeddedInReport,true,"fixed report does not link to itself");
 h.nodes(tree).find(n=>n.type==="textarea").props.onChange({target:{value:"未发送的合成回复"}});tree=h.render();
 const confirm=h.nodes(tree).find(n=>n.type==="label"&&text(n).includes("我已核对正文"));h.nodes(confirm).find(n=>n.type==="input").props.onChange({target:{checked:true}});
 let resolve;h.waitFor(new Promise(yes=>{resolve=yes;}));tree=h.hide();assert.equal(h.radar(tree),undefined);assert.equal(tree.props.style.minHeight,2400);
 const reads=h.counts.list;tree=h.show();await Promise.resolve();assert.equal(h.radar(tree),undefined);
 assert.ok(!h.nodes(tree).some(n=>n.type==="textarea"));
 resolve({items:[{id:"a",jobId:"job-a",reportId:"report-a",candidateName:"候选人a",status:"viewed",replyReferences:[],events:[],dimensions:[]}],total:1,page:1,pageSize:20});
 tree=await h.settle();assert.equal(h.radar(tree).props.initialRequirementId,"r1");
 assert.equal(h.counts.open,1);assert.equal(h.counts.list,reads+1);assert.equal(h.counts.reply,0);
 assert.equal(h.nodes(tree).find(n=>n.type==="textarea").props.value,"未发送的合成回复");
 const confirmation=h.nodes(tree).find(n=>n.type==="label"&&text(n).includes("我已核对正文"));assert.equal(h.nodes(confirmation).find(n=>n.type==="input").props.checked,false);
});

test("personal radar prompts for another candidate after losing access, without assuming a layout", async () => {
 const h = fixture();
 let tree = await h.settle();
 h.button(tree, "单人核对").props.onClick();
 tree = await h.settle();
 assert.ok(h.radar(tree));
 h.hide();
 h.revoke();
 h.show();
 tree = await h.settle();
 const region = walk(tree).find(node => node.props?.["aria-label"] === "个人材料支持雷达");
 assert.equal(text(region), "选择一名候选人，查看个人雷达。");
 assert.equal(h.counts.open, 1);
 assert.equal(h.counts.reply, 0);
});

test("single screening keeps judgments distinct and changes one question without opening the report", async () => {
 const verdicts=["supported","partial","gap","unsupported","claimed_only","supported","partial"];
 const h=fixture(1,row=>({...row,status:"submitted",dimensions:verdicts.map((verdict,i)=>({
   ...row.dimensions[0],requirementId:"r"+i,title:"要求"+i,verdict,
 }))}),{fixedItems:()=>[{requirementId:"r5",confirmationStatus:"rejected"},{requirementId:"r6",confirmationStatus:"corrected"}]});
 let tree=await h.settle();
 const rows=()=>h.nodes(tree).filter(n=>n.props?.["data-overview-requirement"]);
 const question=()=>h.nodes(tree).filter(n=>n.props?.className==="question");
 const reason=()=>h.nodes(tree).find(n=>n.props?.id==="screening-reason");
 assert.deepEqual(rows().map(text),["01要求0有证据支持","02要求1部分支持","03要求2证据不足","04要求3未评估",
   "05要求4仅简历声明","06要求5本人已驳回","07要求6本人标记修正"]);
 assert.match(text(reason()),/是否覆盖整项要求仍需核对/);
 assert.match(text(question()[0]), /和同事协调分工/);
 const reads={...h.counts};
 for(const [index,match] of [[1,/一部分/],[2,/不足以确认/],[3,/人工核对/],[5,/驳回/],[6,/修正/]]){
  rows()[index].props.onClick();tree=await h.settle();
  assert.equal(rows().filter(n=>n.props["aria-pressed"]).length,1);
  assert.equal(rows()[index].props["aria-pressed"],true);
  assert.equal(question().length,1);
  assert.ok(text(question()[0]).includes("面试时可以问 · 0"+(index+1)));
  assert.equal(text(question()[0]).split("？").length,2);
  assert.match(text(reason()),match);
  assert.equal(h.fixedReading(tree),undefined);
  assert.deepEqual(h.counts,reads);
 }
});

test("technical review opens only the chosen fixed item and restores its focus and authorized version on return",async()=>{
 const calls=[];
 const trigger={dataset:{overviewRequirement:"r2"},focus:options=>calls.push(options),scrollIntoView:options=>calls.push(options)};
 const h=fixture(1,row=>({...row,status:"replied",replyText:"已收悉",dimensions:["r1","r2"].map(id=>({
  ...row.dimensions[0],requirementId:id,title:id,
 }))}),{
  workspaceQueryAll:selector=>selector==="[data-overview-requirement]"?[trigger]:[],
  materials:[{id:"reference",title:"外部资料",kind:"project",materialRole:"reference",versionNumber:6},
   {id:"fixed",title:"入库练习",kind:"project",versionNumber:2}],
  fixedItems:()=>["r1","r2"].map(requirementId=>({requirementId,verdict:"claimed_only",evidenceList:[]})),
 });
 let tree=await h.settle();
 const profile=()=>h.nodes(tree).find(n=>n.props?.className==="profile");
 const row=()=>h.nodes(tree).find(n=>n.props?.["data-overview-requirement"]==="r2");
 assert.doesNotMatch(text(profile()),/入库练习|外部资料/);
 row().props.onClick();tree=h.render();
 assert.equal(h.counts.open,0);
 h.button(tree,"材料与依据").props.onClick();tree=await h.settle();
 assert.equal(h.button(tree,"材料与依据").props["aria-pressed"],true);
 assert.equal(h.nodes(tree).find(n=>n.type?.name==="ApplicationFixedReport").props.requirementId,"r2");
 h.radar(tree).props.onRequirementChange("r1");tree=h.render();
 h.button(tree,"候选人概览").props.onClick();tree=await h.settle();
 assert.equal(row().props["aria-pressed"],true);
 assert.deepEqual(calls,[{preventScroll:true},{block:"nearest"}]);
 assert.match(text(profile()),/入库练习 · 第 2 版/);
 assert.match(text(profile()),/已收悉/);
 assert.doesNotMatch(text(profile()),/外部资料/);
 h.nodes(tree).find(n=>n.props?.["data-overview-action"]).props.onClick();tree=await h.settle();
 assert.equal(h.nodes(tree).find(n=>n.type?.name==="ApplicationFixedReport").props.requirementId,"r2");
 assert.equal(h.counts.open,1);
 assert.equal(h.counts.reply,0);
 h.button(tree,"返回核对视图").props.onClick();tree=await h.settle();
 h.hide();h.revoke();h.show();tree=await h.settle();
 assert.equal(profile(),undefined);
 assert.equal(h.fixedReading(tree),undefined);
});

test("an unrecorded requirement never opens a different requirement's evidence or radar",async()=>{
 for(const requirementId of ["","missing"]){
  const h=fixture(1,undefined,{fixedItems:()=>[{requirementId:"r1",verdict:"claimed_only",evidenceList:[]}]});
  let tree=await h.settle();
  const overview=h.nodes(tree).find(n=>n.type?.name==="CandidateOverview");
  overview.props.evidence.requirements.push({key:"missing",requirementId,title:"历史要求",basis:"unconfirmed",
   buckets:Object.fromEntries([...evidenceCounts.primaryEvidenceBuckets,...evidenceCounts.otherEvidenceBuckets].map(key=>[key,key==="unrecorded"?["a"]:[]]))});
  const row=h.nodes(tree).find(n=>n.props?.["data-overview-requirement"]===requirementId);
  row.props.onClick();tree=h.render();
  h.button(tree,"材料与依据").props.onClick();tree=await h.settle();
  assert.equal(h.nodes(tree).find(n=>n.type?.name==="ApplicationFixedReport").props.requirementId,requirementId);
  assert.equal(h.radar(tree),undefined);
 }
});

test("return from the single-candidate report restores the original requirement and source control", async () => {
 const focusCalls = [];
 const sourceButton = {
  dataset: { singleReport: "a" },
  focus: options => focusCalls.push(options),
  scrollIntoView: options => focusCalls.push(options),
 };
 const h = fixture(2, row => ({ ...row, dimensions: ["r1", "r2"].map(requirementId => (
  { ...row.dimensions[0], requirementId, title: requirementId }
 )) }), { workspaceQuery: selector => selector === "[data-single-report]" ? sourceButton : null });
 let tree = await h.settle();
 h.button(tree, "单人核对").props.onClick();
 tree = await h.settle();
 h.radar(tree).props.onRequirementChange("r2");
 tree = h.render();
 const source = () => h.nodes(tree).find(node => node.props?.onOpenReport && node.props.application);
 assert.equal(source().props.requirementId, "r2");
 source().props.onOpenReport();
 tree = await h.settle();
 h.radar(tree).props.onRequirementChange("r1");
 tree = h.render();
 const reads = h.counts.list;
 h.button(tree, "返回核对视图").props.onClick();
 tree = await h.settle();
 assert.equal(source().props.application.id, "a");
 assert.equal(source().props.requirementId, "r2");
 assert.deepEqual(focusCalls, [{ preventScroll: true }, { block: "nearest" }]);
 assert.equal(h.counts.list, reads);
 assert.equal(h.counts.open, 1);
 assert.equal(h.counts.reply, 0);
});

test("a focus-only window switch rechecks access and retains the unsent text",async()=>{
 const h=fixture();let tree=await h.settle();
 h.button(tree,"候选人a").props.onClick();tree=await h.settle();
 h.nodes(tree).find(n=>n.type==="textarea").props.onChange({target:{value:"切窗草稿"}});h.render();
 const reads=h.counts.list;
 tree=h.blur();assert.ok(!h.nodes(tree).some(n=>n.type==="textarea"));
 h.focus();tree=await h.settle();
 assert.equal(h.counts.list,reads+1);
 assert.equal(h.nodes(tree).find(n=>n.type==="textarea").props.value,"切窗草稿");
 assert.equal(h.counts.reply,0);
});

for (const change of ["revoked","new-snapshot","already-replied","read-failed"]) {
 test(`tab return drops the unsent draft when authorization is ${change}`,async()=>{
  const h=fixture();let tree=await h.settle();
  h.button(tree,"候选人a").props.onClick();tree=await h.settle();
  h.nodes(tree).find(n=>n.type==="textarea").props.onChange({target:{value:"旧固定报告的未发送回复"}});h.render();
  h.hide();
  if(change==="revoked")h.revoke();
  else if(change==="read-failed"){
   const failed=Promise.reject(Error("授权读取失败"));void failed.catch(()=>{});h.waitFor(failed);
  }
  else h.waitFor(Promise.resolve({items:[{...h.row("a"),...(change==="new-snapshot"?{reportId:"another-report"}:{status:"replied"})},h.row("b")],total:2,page:1,pageSize:20}));
  h.show();tree=await h.settle();
  assert.ok(!h.nodes(tree).some(n=>n.type==="textarea"));
  assert.equal(!!h.radar(tree),change==="already-replied");
  if(change==="read-failed"){
   assert.ok(h.nodes(tree).some(n=>n.props?.error==="授权读取失败"));
   h.waitFor(null);h.blur();h.focus();tree=await h.settle();
  }
  h.button(tree,"候选人总览").props.onClick();tree=h.render();
  h.button(tree,"候选人b").props.onClick();tree=await h.settle();
  assert.equal(h.nodes(tree).find(n=>n.type==="textarea").props.value,"");
  assert.equal(h.counts.reply,0);
 });
}

test("新版团队授权材料只保留继续沟通，HR 有单独的本次投递正式反馈入口",async()=>{
 for (const canTransfer of [false,true]) {
  const h=fixture(2,row=>({...row,canTransfer,consentVersion:"application-team-v3"}));
  let tree=await h.settle();
  h.button(tree,"候选人a").props.onClick();
  tree=await h.settle();
  assert.match(text(tree), /继续沟通 · 求职者可见/);
  assert.equal(h.nodes(tree).some(node=>node.type==="option"&&node.props.value==="declined"), false);
  assert.equal(h.nodes(tree).some(node=>node.props?.href==="/recruitment?applicationId=a#results"), !canTransfer);
  assert.equal(h.counts.reply,0);
 }
});

test("a draft involved in an unconfirmed send is not restored as a new unsent draft",async()=>{
 const h=fixture();let tree=await h.settle();
 h.button(tree,"候选人a").props.onClick();tree=await h.settle();
 h.nodes(tree).find(n=>n.type==="textarea").props.onChange({target:{value:"等待核对的回复"}});tree=h.render();
 const confirm=h.nodes(tree).find(n=>n.type==="label"&&text(n).includes("我已核对正文"));
 h.nodes(confirm).find(n=>n.type==="input").props.onChange({target:{checked:true}});tree=h.render();
 window.confirm = body => {assert.match(body,/候选人a[\s\S]*等待核对的回复/); return false;};
 await h.button(tree,"确认发送站内回复").props.onClick();tree=await h.settle();
 assert.equal(h.counts.reply,0);
 assert.equal(h.nodes(tree).find(n=>n.type==="textarea").props.value,"等待核对的回复");
 window.confirm = () => true;
 await h.button(tree,"确认发送站内回复").props.onClick();tree=await h.settle();
 assert.ok(h.nodes(tree).some(n=>n.type?.name==="UnconfirmedReplyDraft"&&n.props.text==="等待核对的回复"));
 h.hide();h.show();tree=await h.settle();
 assert.ok(!h.nodes(tree).some(n=>n.type?.name==="UnconfirmedReplyDraft"));
 h.button(tree,"候选人a").props.onClick();tree=await h.settle();
 assert.equal(h.nodes(tree).find(n=>n.type==="textarea").props.value,"");
 assert.equal(h.button(tree,"确认发送站内回复").props.disabled,true);
 assert.equal(h.counts.reply,1,"the one simulated send is never retried");
});

test("return after a confirmed send and failed read does not retain a stale retry",async()=>{
 const h=fixture(2, row=>row,{confirmedReplyReadFails:true});let tree=await h.settle();
 h.button(tree,"候选人a").props.onClick();tree=await h.settle();
 h.nodes(tree).find(n=>n.type==="textarea").props.onChange({target:{value:"已确认送达的合成回复"}});tree=h.render();
 const confirm=h.nodes(tree).find(n=>n.type==="label"&&text(n).includes("我已核对正文"));
 h.nodes(confirm).find(n=>n.type==="input").props.onChange({target:{checked:true}});tree=h.render();
 await h.button(tree,"确认发送站内回复").props.onClick();tree=await h.settle();
 assert.ok(h.nodes(tree).some(n=>n.props?.result?.write==="confirmed"&&n.props.result.refresh==="failed"));
 tree=h.blur();
 assert.ok(!h.nodes(tree).some(n=>n.props?.result?.write==="confirmed"&&n.props.result.refresh==="failed"));
 h.focus();tree=await h.settle();
 assert.ok(!h.nodes(tree).some(n=>n.props?.result?.write==="confirmed"&&n.props.result.refresh==="failed"));
 assert.ok(!h.nodes(tree).some(n=>n.type==="textarea"));
 assert.equal(h.counts.reply,1);
});

function assertNoComparison(tree) {
 assert.doesNotMatch(text(tree),/双人对照|加入对照|对照名单|再选择一位候选人/);
 assert.equal(shortlist(tree),undefined);
 assert.equal(walk(tree).some(node=>node.props?.["aria-label"]?.startsWith("加入对照：")),false);
}

test("单人总览、核对和固定报告隐藏全部对照入口，仍可选择候选人并阅读证据", async()=>{
 const h=fixture(1);
 let tree=await h.settle();
 assertNoComparison(tree);
 assert.ok(h.nodes(tree).some(node=>node.props?.["data-overview-requirement"]==="r1"));
 h.nodes(tree).find(node=>node.props?.["data-overview-action"]==="a").props.onClick();tree=await h.settle();
 assertNoComparison(tree);
 assert.ok(h.fixedReading(tree));
 h.button(tree,"返回核对视图").props.onClick();tree=await h.settle();
 h.button(tree,"单人核对").props.onClick();tree=await h.settle();
 assertNoComparison(tree);
 assert.ok(h.nodes(tree).some(node=>node.props?.["data-candidate-id"]==="a"));
 assert.ok(h.radar(tree));
 assert.ok(h.nodes(tree).some(node=>node.props?.["aria-label"]==="当前要求来源"));
});

test("不兼容的两份报告只能分别核验，展开证据名单也不显示对照入口", async()=>{
 for(const override of [{comparisonBasis:"other"},{fixedRequirementBasisComplete:false},{candidateId:"user-a"}]){
  const h=fixture(2,row=>row.id==="b"?{...row,...override}:row);
  const tree=await h.settle();
  for(const id of ["a","b"]){
   const roster=h.reveal(tree,id);
   assertNoComparison(roster);
   assert.ok(h.nodes(roster).some(node=>node.props?.["data-overview-report"]===id));
  }
  assert.equal(h.counts.open,0);
 }
});

test("末页只有一人也能与其他页的候选人对照", async()=>{
 const h=fixture(21);let tree=await h.settle();
 changePage(h,tree,2);tree=await h.settle();
 for(const id of ["u","a"]){choose(h,tree,id);tree=await h.settle();}
 h.button(tree,"双人对照").props.onClick();tree=await h.settle();
 assert.deepEqual(h.nodes(tree).find(node=>node.type?.testName==="pair").props.candidates.map(c=>c.id),["u","a"]);
 assert.equal(h.counts.open,0);
});

test("comparison selection survives tab return and revoked candidates are pruned",async()=>{
 const h=fixture();let tree=await h.settle();
 for(const id of ["a","b"]){choose(h,tree,id);tree=await h.settle();}
 h.hide();h.show();tree=await h.settle();
 assert.match(text(shortlist(tree)),/2\/4/);
 h.hide();h.revoke();h.show();tree=await h.settle();
 assertNoComparison(tree);
 assert.deepEqual(boardHistory.readApplicationBoardHistory(h.bookmark(),"enterprise-a","job-a").comparisonIds,["b"]);
 assert.equal(h.counts.open,0);
});

test("four selected candidates can still open a two-person comparison",async()=>{
 const h=fixture(4);let tree=await h.settle();
 for(const id of ["a","b","c","d"]){choose(h,tree,id);tree=await h.settle();}
 assert.match(text(shortlist(tree)),/4\/4/);
 h.button(tree,"双人对照").props.onClick();tree=await h.settle();
 assert.equal(h.nodes(tree).find(n=>n.type?.testName==="pair").props.candidates.length,2);
 assert.equal(h.counts.open,0);
});

test("enterprise status and evidence filters apply immediately while retaining cross-page comparison",async()=>{
 const h=fixture();let tree=await h.settle();
 choose(h,tree,"a");tree=await h.settle();
 h.nodes(tree).find(n=>n.type==="input"&&n.props.type==="search").props.onChange({target:{value:"Python"}});tree=h.render();
 h.button(tree,"企业已回复").props.onClick();tree=await h.settle();
 assert.deepEqual(h.queries.at(-1),{page:1,size:20,q:"Python",status:"replied",requirementId:"",verdict:""});
 assert.equal(h.button(tree,"企业已回复").props["aria-pressed"],true);
 h.button(tree,"材料待补充").props.onClick();tree=await h.settle();assert.equal(h.queries.at(-1).verdict,"needs_material");assert.equal(h.queries.at(-1).status,"replied");
 assert.ok(h.nodes(tree).some(n=>n.type==="button"&&n.props["aria-label"]==="移出对照：候选人a"));
 assert.equal(h.counts.open,0);assert.equal(h.counts.reply,0);
 h.button(tree,"重置").props.onClick();await h.settle();assert.deepEqual(h.queries.at(-1),{page:1,size:20,q:"",status:"",requirementId:"",verdict:""});
});

test("counts expose zero and names only when opened, then report return restores the same requirement and candidate",async()=>{
 const focus=[];
 const restored={dataset:{overviewReport:"a"},focus:options=>focus.push(options),scrollIntoView:options=>focus.push(options)};
 const h=fixture(3,row=>({...row,dimensions:[
   {...row.dimensions[0],verdict:"supported"},
   {...row.dimensions[0],requirementId:"r2",title:"SQL",verdict:row.id==="c"?"gap":"claimed_only"},
 ]}),{workspaceQueryAll:selector=>selector==="[data-overview-report]"?[restored]:[]});
 let tree=await h.settle();
 const find=(label)=>h.nodes(tree).find(n=>n.props?.["aria-label"]===label);
 const support=find("Python要求 · 有证据支持 3 人");
 assert.equal(support.type,"button");
 assert.deepEqual(text(support),"3");
 assert.equal(h.nodes(tree).filter(n=>n.props?.["aria-label"]==="证据状态图例").length,1);
 assert.equal(find("Python要求 · 材料待补充 0 人").type,"span");
 assert.equal(find("SQL · 有证据支持 0 人").type,"span");
 assert.ok(!h.nodes(tree).some(n=>n.props?.["data-overview-report"]));
 find("SQL · 仅简历声明 2 人").props.onClick();tree=await h.settle();
 assert.deepEqual(h.nodes(tree).filter(n=>n.props?.["data-overview-report"]).map(n=>n.props["data-overview-report"]),["a","b"]);
 assert.equal(h.counts.open,0);
 h.button(tree,"候选人a").props.onClick();tree=await h.settle();
 assert.equal(h.radar(tree).props.initialRequirementId,"r2");
 h.button(tree,"返回核对视图").props.onClick();tree=await h.settle();
 assert.ok(h.nodes(tree).some(n=>n.props?.["data-overview-report"]==="a"));
 assert.deepEqual(focus,[{preventScroll:true},{block:"nearest"}]);
 h.button(tree,"关闭名单").props.onClick();tree=await h.settle();
 assert.ok(!h.nodes(tree).some(n=>n.props?.["data-overview-report"]));
 assert.equal(h.counts.open,1);
});

const shortlist=tree=>walk(tree).find(n=>n.props?.["aria-label"]==="跨页对照名单");
function choose(h,tree,id){const check=h.nodes(h.reveal(tree,id)).find(n=>n.type==="input"&&n.props["aria-label"]==="加入对照：候选人"+id);assert.ok(check,id);check.props.onChange();}

test("both pair views keep the shortlist available and restore all filters in the overview", async () => {
  const h=fixture(4);
  let tree=await h.settle();
  const filterForm=()=>h.nodes(tree).find(node=>node.type==="form"&&node.props["aria-label"]==="筛选投递");
  const assertFiltersHidden=()=>{
    const form=filterForm();
    assert.ok(!form||form.props.hidden||form.props.className?.split(/\s+/).includes("hidden"));
  };
  const assertOverviewFilters=()=>{
    const form=filterForm();
    assert.ok(form&&!form.props.hidden&&!form.props.className?.split(/\s+/).includes("hidden"));
    return form;
  };
  const search=()=>h.nodes(assertOverviewFilters()).find(node=>node.type==="input"&&node.props.type==="search");
  search().props.onChange({target:{value:"候选人"}});
  tree=h.render();
  assertOverviewFilters().props.onSubmit({preventDefault(){}});
  tree=await h.settle();
  assert.equal(h.queries.at(-1).q,"候选人");
  h.button(assertOverviewFilters(),"企业已查看").props.onClick();
  tree=await h.settle();
  assert.equal(h.queries.at(-1).status,"viewed");
  for (const id of ["a", "b"]) { choose(h,tree,id); tree=await h.settle(); }
  h.button(tree,"双人对照").props.onClick();
  tree=h.render();
  const pair=()=>h.nodes(tree).find(node=>node.type?.testName==="pair").props;
  const assertViewGroup=()=>{
    const controls=h.nodes(tree).find(node=>node.props?.className==="enterprise-review-switcher");
    const views=h.nodes(controls).find(node=>node.type==="nav"&&node.props.className==="enterprise-review-views");
    assert.equal(views.props["aria-label"], "候选人核对视图");
    assert.deepEqual(h.nodes(views).filter(node=>node.type==="button").map(text), ["候选人总览", "单人核对", "双人对照"]);
    assert.ok(!h.nodes(controls).some(node=>node.type?.testName==="pair-reading-switch"));
  };
  assertViewGroup();
  assert.equal(pair().reading.view,"screening");
  assert.equal(h.counts.open,0);
  assertFiltersHidden();
  assert.ok(!h.nodes(tree).some(node=>node.props?.["aria-label"]==="候选人分组与选择"));
  assert.ok(!h.nodes(tree).some(node=>node.type==="input"&&node.props.type==="checkbox"));
  assert.deepEqual(pair().candidates.map(candidate=>candidate.id),["a","b"]);

  pair().onReadingChange({ ...pair().reading, view: "verification" });
  pair().onOpen();
  tree=await h.settle();
  assertViewGroup();
  assert.equal(pair().reading.view,"verification");
  assert.equal(shortlist(tree).props["data-compact"], "true");
  assert.equal(h.nodes(shortlist(tree)).filter(node => node.props?.["aria-label"]?.startsWith("移出对照：")).length, 2);
  assert.equal(h.counts.open,2);
  assertFiltersHidden();
  pair().onReadingChange({view:"verification",sourceSide:1,singleSource:true});
  tree=h.render();
  pair().onReadingChange({ ...pair().reading, view: "screening" });
  tree=h.render();
  assert.deepEqual(pair().reading,{view:"screening",sourceSide:1,singleSource:true});
  assert.equal(shortlist(tree).props["data-compact"], undefined);
  pair().onReadingChange({ ...pair().reading, view: "verification" });
  tree=h.render();
  assert.deepEqual(pair().reading,{view:"verification",sourceSide:1,singleSource:true});
  assert.equal(h.counts.open,2);

  h.button(shortlist(tree),"加入候选人").props.onClick();
  tree=h.render();
  const heading=h.nodes(tree).find(node=>node.type==="h2"&&text(node)==="证据人数");
  assert.equal(h.button(tree,"候选人总览").props["aria-pressed"],true);
  assert.equal(shortlist(tree).props["data-compact"], undefined);
  assert.equal(heading.props.tabIndex,-1);
  let focused=false;
  heading.props.ref({focus:()=>{focused=true;}});
  assert.equal(focused,true);
  assert.equal(search().props.value,"候选人");
  assert.equal(h.button(assertOverviewFilters(),"企业已查看").props["aria-pressed"],true);
  const requirement=h.nodes(assertOverviewFilters()).find(node=>node.type?.name==="RequirementFocusSelect");
  assert.ok(requirement);
  requirement.props.onChange("r1","Python要求");
  tree=await h.settle();
  assert.equal(h.queries.at(-1).requirementId,"r1");
  const verdictLabel=EVIDENCE_FILTERS.find(([value])=>value==="claimed_only")[1];
  h.button(assertOverviewFilters(),verdictLabel).props.onClick();
  tree=await h.settle();
  assert.equal(h.queries.at(-1).verdict,"claimed_only");
  h.button(assertOverviewFilters(),"重置").props.onClick();
  tree=await h.settle();
  assert.deepEqual(h.queries.at(-1),{page:1,size:20,q:"",status:"",requirementId:"",verdict:""});
  choose(h,tree,"c");
  tree=await h.settle();
  h.nodes(shortlist(tree)).filter(node=>node.type==="select")[1].props.onChange({target:{value:"c"}});
  tree=h.render();
  h.button(tree,"双人对照").props.onClick();
  tree=h.render();
  assert.deepEqual(pair().candidates.map(candidate=>candidate.id),["a","c"]);
  assert.ok(!h.nodes(tree).some(node=>node.props?.["aria-label"]==="候选人分组与选择"));
  h.button(tree,"单人核对").props.onClick();
  tree=await h.settle();
  assert.equal(h.button(tree,"单人核对").props["aria-pressed"],true);
  assert.ok(h.nodes(tree).some(node=>node.props?.["aria-label"]==="候选人分组与选择"));
});

test("return from B's fixed report restores the exact ordered pair, requirement and reading mode", async () => {
 const h = fixture(3, row => ({ ...row, dimensions: ["r1", "r2", "r3"].map(requirementId =>
  ({ ...row.dimensions[0], requirementId, title: requirementId })) }), {
  fixedItems: () => ["r1", "r2", "r3"].map(requirementId => ({
   requirementId, skill: "Python", evidenceList: [], aiCitationIds: [], verdict: "supported",
  })),
 });
 let tree = await h.settle();
 for (const id of ["a", "b", "c"]) { choose(h, tree, id); tree = await h.settle(); }
 const selectors = () => h.nodes(shortlist(tree)).filter(node => node.type === "select");
 selectors()[0].props.onChange({ target: { value: "c" } }); tree = h.render();
 selectors()[1].props.onChange({ target: { value: "a" } }); tree = h.render();
 h.button(tree, "双人对照").props.onClick(); tree = h.render();
 const pair = () => h.nodes(tree).find(node => Array.isArray(node.props?.candidates)).props;
 pair().onOpen(); tree = await h.settle();
 assert.deepEqual(pair().candidates.map(row => row.id), ["c", "a"]);
 pair().onRequirementChange("r2", 0); tree = h.render();
 pair().onOpenReport(pair().candidates[1], "r2", { view: "verification", sourceSide: 1, singleSource: true });
 tree = await h.settle();
 h.radar(tree).props.onRequirementChange("r3"); tree = h.render();
 h.button(tree, "返回核对视图").props.onClick(); tree = await h.settle();
 assert.deepEqual(pair().candidates.map(row => [row.id, row.report.id]), [["c", "report-c"], ["a", "report-a"]]);
 assert.equal(pair().initialIds[0], "r2");
  assert.equal(pair().reading.view, "verification");
  assert.equal(pair().reading.sourceSide, 1);
  assert.equal(pair().reading.singleSource, true);
 assert.equal(h.counts.reply, 0);
});
function changePage(h,tree,page){
 const pager=h.nodes(tree).find(n=>n.type?.testName==="pagination");
 if(pager){pager.props.onPage(page);return;}
 const state=h.bookmark();
 const saved=boardHistory.readApplicationBoardHistory(state,"enterprise-a","job-a");
 h.backTo(boardHistory.applicationBoardHistoryState(state,"enterprise-a","job-a",{...saved,page}));
}
const savedHistory=()=>boardHistory.applicationBoardHistoryState({__NA:true},"enterprise-a","job-a",{
 page:2,filters:{q:"Python",status:"viewed",requirementId:"r1",verdict:"claimed_only"},comparisonIds:["a","b","u"],
});

test("leaving and returning restores applied filters, page two and three IDs only after read-only authorization",async()=>{
 const h=fixture(24);let tree=await h.settle();
 for(const id of ["a","b"]){choose(h,tree,id);tree=await h.settle();}
 h.nodes(tree).find(n=>n.type==="input"&&n.props.type==="search").props.onChange({target:{value:"Python"}});tree=h.render();
 h.button(tree,"企业已查看").props.onClick();tree=await h.settle();
 changePage(h,tree,2);tree=await h.settle();choose(h,tree,"u");tree=await h.settle();
 const saved=h.bookmark();assert.equal(boardHistory.readApplicationBoardHistory(saved,"enterprise-a","job-a").page,2);
 assert.deepEqual(boardHistory.readApplicationBoardHistory(saved,"enterprise-a","job-a").comparisonIds,["a","b","u"]);
 h.unmount();
 const returned=fixture(24,value=>value,{historyState:saved});let resolve;
 returned.waitFor(new Promise(yes=>{resolve=yes;}));tree=await returned.settle();
 assert.equal(shortlist(tree),undefined,"history IDs are not sufficient authorization to display candidates");
 assert.equal(returned.radar(tree),undefined);
 resolve({items:["u","v","w","x"].map(returned.row),total:24,page:2,pageSize:20});tree=await returned.settle();
 assert.deepEqual(returned.queries[0],{page:2,size:20,q:"Python",status:"viewed",requirementId:"",verdict:""});
 assert.match(text(shortlist(tree)),/3\/4/);
 assert.deepEqual(boardHistory.readApplicationBoardHistory(returned.bookmark(),"enterprise-a","job-a").comparisonIds,["a","b","u"]);
 assert.equal(returned.counts.open,0);assert.equal(returned.counts.reply,0);assert.equal(returned.counts.detail,2);
 assert.ok(!h.nodes(tree).some(n=>n.type==="textarea"));
});

test("native Back preserves ordered A/B but leaves the revoked B slot empty until explicitly selected", async () => {
 const withOtherBasis=row=>row.id==="x"?{...row,comparisonBasis:"other"}:row;
 const h=fixture(24,withOtherBasis,{checkMixedBasis:true});let tree=await h.settle();
 for(const id of ["a","b"]){choose(h,tree,id);tree=await h.settle();}
 changePage(h,tree,2);tree=await h.settle();
 for(const id of ["u","v"]){choose(h,tree,id);tree=await h.settle();}
 const selectors=()=>walk(shortlist(tree)).filter(node=>node.type==="select");
 selectors()[0].props.onChange({target:{value:"u"}});tree=h.render();
 selectors()[1].props.onChange({target:{value:"a"}});tree=h.render();
 const saved=h.bookmark();
 assert.deepEqual(boardHistory.readApplicationBoardHistory(saved,"enterprise-a","job-a").pairIds,["u","a"]);
 h.unmount();

 const returned=fixture(24,withOtherBasis,{historyState:saved,checkMixedBasis:true});let resolve;
 returned.waitFor(new Promise(yes=>{resolve=yes;}));
 tree=await returned.settle();
 assert.equal(shortlist(tree),undefined);
 assert.ok(!returned.nodes(tree).some(node=>node.type?.testName==="pair"));
 resolve({items:["u","v","w","x"].map(returned.row),total:24,page:2,pageSize:20});
 tree=await returned.settle();
 assert.deepEqual(selectors().map(node=>node.props.value),["u","a"]);
 assert.equal(returned.counts.open,0);
 returned.revoke();
 returned.backTo(saved);tree=await returned.settle();
 assert.deepEqual(selectors().map(node=>node.props.value),["u",""]);
 assert.deepEqual(walk(selectors()[1]).filter(node=>node.type==="option").map(node=>node.props.value),["","b","u","v"]);
 assert.ok(returned.button(tree,"双人对照").props.disabled);
 const state=boardHistory.readApplicationBoardHistory(returned.bookmark(),"enterprise-a","job-a");
 assert.deepEqual(state.comparisonIds,["b","u","v"]);
 assert.deepEqual(state.pairIds,["u",""]);
 assert.equal(returned.counts.open,0);
 returned.backTo(returned.bookmark());tree=await returned.settle();
 assert.deepEqual(selectors().map(node=>node.props.value),["u",""],"a second Back still requires an explicit replacement");

 selectors()[1].props.onChange({target:{value:"b"}});tree=returned.render();
 assert.deepEqual(selectors().map(node=>node.props.value),["u","b"]);
 assert.ok(walk(selectors()[1]).some(node=>node.type==="option"&&node.props.value==="b"),"an off-page replacement stays visible beside a mixed-basis matrix");
 returned.button(tree,"双人对照").props.onClick();tree=returned.render();
 const pair=()=>returned.nodes(tree).find(node=>node.type?.testName==="pair").props;
 assert.deepEqual(pair().candidates.map(candidate=>candidate.id),["u","b"]);
 assert.equal(returned.counts.open,0);
 pair().onOpen();tree=await returned.settle();
 assert.deepEqual(pair().candidates.map(candidate=>candidate.report?.id),["report-u","report-b"]);
 assert.equal(returned.counts.open,2);
 assert.equal(returned.counts.reply,0);
});

test("a revoked A leaves its slot empty even when only two candidates remain", async () => {
 const saved=boardHistory.applicationBoardHistoryState(null,"enterprise-a","job-a",{
  ...boardHistory.readApplicationBoardHistory(savedHistory(),"enterprise-a","job-a"),pairIds:["a","u"],
 });
 const h=fixture(24,value=>value,{historyState:saved});h.revoke();let tree=await h.settle();
 const selectors=()=>walk(shortlist(tree)).filter(node=>node.type==="select");
 assert.deepEqual(selectors().map(node=>node.props.value),["","u"]);
 assert.ok(h.button(tree,"双人对照").props.disabled);
 assert.equal(h.counts.open,0);
 selectors()[0].props.onChange({target:{value:"b"}});tree=h.render();
 assert.equal(selectors().length,0,"the ordinary pair needs no dropdown once both slots are selected");
 assert.ok(!h.button(tree,"双人对照").props.disabled);
 h.button(tree,"双人对照").props.onClick();tree=h.render();
 assert.deepEqual(h.nodes(tree).find(node=>node.type?.testName==="pair").props.candidates.map(candidate=>candidate.id),["b","u"]);
 assert.equal(h.counts.open,0);
});

test("an explicit shortlist removal continues to use the ordinary A/B fallback", async () => {
 const saved=boardHistory.applicationBoardHistoryState(null,"enterprise-a","job-a",{
  ...boardHistory.readApplicationBoardHistory(savedHistory(),"enterprise-a","job-a"),pairIds:["u","a"],
 });
 const h=fixture(24,value=>value,{historyState:saved});let tree=await h.settle();
 const remove=walk(shortlist(tree)).find(node=>node.props?.["aria-label"]==="移出对照：候选人a");
 remove.props.onClick();tree=await h.settle();
 assert.equal(walk(shortlist(tree)).filter(node=>node.type==="select").length,0);
 assert.ok(!h.button(tree,"双人对照").props.disabled);
 h.button(tree,"双人对照").props.onClick();tree=h.render();
 assert.deepEqual(h.nodes(tree).find(node=>node.type?.testName==="pair").props.candidates.map(candidate=>candidate.id),["b","u"]);
 assert.equal(h.counts.open,0);
});

test("a revoked off-page candidate is removed from the restored shortlist and history",async()=>{
 const h=fixture(24,value=>value,{historyState:savedHistory()});h.revoke();const tree=await h.settle();
 assert.match(text(shortlist(tree)),/2\/4/);
 assert.deepEqual(boardHistory.readApplicationBoardHistory(h.bookmark(),"enterprise-a","job-a").comparisonIds,["b","u"]);
 assert.ok(!text(shortlist(tree)).includes("候选人a"));assert.equal(h.counts.open,0);assert.equal(h.counts.reply,0);
});

test("history from another account or job restores no filter, page or comparison selection",async()=>{
 for(const options of [{ownerId:"enterprise-b"},{jobId:"job-b"}]){
  const h=fixture(24,value=>value,{historyState:savedHistory(),...options});const tree=await h.settle();
  assert.deepEqual(h.queries[0],{page:1,size:20,q:"",status:"",requirementId:"",verdict:""});
  assert.equal(shortlist(tree),undefined);assert.equal(h.counts.detail,0);assert.equal(h.counts.open,0);h.unmount();
 }
});

test("popstate reauthorizes the matching history entry and server page clamping updates its bookmark",async()=>{
 const h=fixture(24);let tree=await h.settle();h.backTo(savedHistory());tree=await h.settle();
 assert.equal(h.queries.at(-1).page,2);assert.equal(h.queries.at(-1).requirementId,"r1");assert.match(text(shortlist(tree)),/3\/4/);
 h.button(tree,"重置").props.onClick();await h.settle();assert.equal(h.queries.at(-1).page,1);
 h.backTo(savedHistory());tree=await h.settle();assert.equal(h.queries.at(-1).page,2);assert.match(text(shortlist(tree)),/3\/4/);
 assert.equal(h.counts.open,0);h.unmount();
 for(const count of [1,0]){
  const limited=fixture(count,value=>value,{historyState:boardHistory.applicationBoardHistoryState(null,"enterprise-a","job-a",{page:2,filters:{q:"",status:"",requirementId:"",verdict:""},comparisonIds:[]})});
  await limited.settle();assert.equal(boardHistory.readApplicationBoardHistory(limited.bookmark(),"enterprise-a","job-a").page,1);assert.equal(limited.counts.open,0);limited.unmount();
 }
});

test("reviewed and unsupported frozen outcomes are available separately and do not inflate evidence counts",async()=>{
 const verdicts={a:"supported",b:"claimed_only",c:"gap",d:"unsupported"};
 const h=fixture(4,row=>({...row,dimensions:row.dimensions.map(d=>({...d,verdict:verdicts[row.id]}))}),{
   fixedItems:id=>[{requirementId:"r1",confirmationStatus:({a:"rejected",b:"corrected",c:"pending"})[id]}],
 });
 let tree=await h.settle();
 assert.ok(h.nodes(tree).some(n=>n.props?.["aria-label"]==="Python要求 · 有证据支持 0 人"));
 assert.ok(h.nodes(tree).some(n=>n.props?.["aria-label"]==="Python要求 · 材料待补充 1 人"));
 h.button(tree,"本人已驳回 1 人").props.onClick();tree=await h.settle();
 assert.deepEqual(h.nodes(tree).filter(n=>n.props?.["data-overview-report"]).map(n=>n.props["data-overview-report"]),["a"]);
 assert.equal(h.counts.open,0);
});

test("the evidence segments share the authorized denominator and leave the rest neutral", async () => {
 const h=fixture(3,row=>({...row,dimensions:row.dimensions.map(d=>({...d,verdict:row.id==="b"?"unsupported":"supported"}))}),{
  fixedItems:id=>id==="c"?[{requirementId:"r1",confirmationStatus:"rejected"}]:[],
 });
 let tree=await h.settle();
 const chart=h.nodes(tree).find(n=>n.props?.["data-evidence-distribution"]);
 assert.equal(chart.props["data-scale-maximum"],3);
 const pieces=h.nodes(chart).filter(n=>n.type==="button");
 assert.equal(pieces.length,1);
 assert.equal(pieces[0].props["data-bucket"],"supported");
 assert.equal(pieces[0].props.style.flexGrow,1);
 assert.equal(h.nodes(chart).find(n=>n.type==="span"&&n.props["aria-hidden"]).props.style.flexGrow,2);
 assert.equal(pieces[0].props.tabIndex,-1);
 assert.ok(h.nodes(tree).some(n=>n.props?.["aria-label"]==="Python要求 · 仅简历声明 0 人"));
 const control=h.nodes(tree).find(n=>n.type==="button"&&n.props["data-evidence-bucket"]==="supported");
 assert.notEqual(control.props.tabIndex,-1);
 pieces[0].props.onClick();tree=await h.settle();
 assert.deepEqual(h.nodes(tree).filter(n=>n.props?.["data-overview-report"]).map(n=>n.props["data-overview-report"]),["a"]);
 assert.equal(h.counts.open,0);
});

test("every nonzero evidence count has exactly one keyboard control above its proportional bar", async()=>{
 const h=fixture(3,row=>({...row,dimensions:row.dimensions.map(d=>({...d,verdict:row.id==="c"?"gap":"claimed_only"}))}));
 const tree=await h.settle();
 const overview=h.nodes(tree).find(n=>n.type?.name==="CandidateOverview");
 const nodes=h.nodes(React.createElement(overview.type,overview.props));
 const bar=nodes.find(n=>n.props?.["data-evidence-distribution"]);
 const controls=nodes.filter(n=>n.type==="button"&&n.props["data-evidence-bucket"]);
 assert.deepEqual(controls.map(n=>n.props["aria-label"]),["Python要求 · 仅简历声明 2 人","Python要求 · 材料待补充 1 人"]);
 assert.ok(controls.every(n=>n.props.tabIndex!==-1 && nodes.indexOf(n)<nodes.indexOf(bar)));
 assert.ok(nodes.some(n=>n.props?.["aria-label"]==="Python要求 · 有证据支持 0 人"));
 const segments=h.nodes(bar).filter(n=>n.type==="button");
 assert.deepEqual(segments.map(n=>n.props.style.flexGrow),[2,1]);
 assert.ok(segments.every(n=>n.props.tabIndex===-1));
});

test("going back to the overview from a pair reveals the last checked candidate or the original count",async()=>{
 for(const choiceVisible of [true,false]){
  const calls=[];
  const checkbox={dataset:{overviewChoice:"b"},focus:value=>calls.push(["choice",value]),scrollIntoView:value=>calls.push(["choice",value])};
  const count={dataset:{evidenceRow:"r1:Python要求",evidenceBucket:"claimed"},focus:value=>calls.push(["count",value]),scrollIntoView:value=>calls.push(["count",value])};
  const h=fixture(2,row=>row,{workspaceQueryAll:selector=>selector==="[data-evidence-bucket]"?[count]:choiceVisible?[checkbox]:[]});
  let tree=await h.settle();
  assert.deepEqual(calls,[]);
  for(const id of ["a","b"]){choose(h,tree,id);tree=await h.settle();}
  calls.length=0;
  h.button(tree,"双人对照").props.onClick();tree=await h.settle();
  h.button(tree,"候选人总览").props.onClick();tree=await h.settle();
  const target=choiceVisible?"choice":"count";
  assert.deepEqual(calls,[[target,{preventScroll:true}],[target,{block:"nearest"}]]);
 }
});

test("review switcher explains comparison readiness and uses the fixed report basis", async () => {
 const h=fixture(3,row=>row.id==="b"?{...row,fixedRequirementBasisComplete:false}:row);
 let tree=await h.settle();
 const hint=()=>text(h.nodes(tree).find(n=>n.props?.className==="enterprise-view-hint"));
 const pairButton=()=>h.button(tree,"双人对照");
 const select=id=>choose(h,tree,id);
 assert.match(pairButton().props.title,/勾选两位候选人/);
 assert.equal(pairButton().props.disabled,true);
 select("a");tree=await h.settle();
 assert.match(hint(),/再选择一位候选人/);
 assert.equal(pairButton().props.disabled,true);
 assert.ok(h.nodes(tree).some(n=>n.type==="span"&&text(n)==="依据未确认"));
 select("c");tree=await h.settle();
 assert.equal(pairButton().props.disabled,false);
 pairButton().props.onClick();tree=h.render();
 assert.equal(pairButton().props["aria-pressed"],true);
 assert.equal(h.counts.open,0);
});

test("mixed comparison basis keeps its status and fixed report access when the roster is hidden", async()=>{
  for (const incomplete of [false,true]) {
    const h=fixture(3,row=>row.id==="c"
      ? {...row,comparisonBasis:incomplete?null:"other",fixedRequirementBasisComplete:!incomplete}
      : row, {checkMixedBasis:true});
    let tree=await h.settle();
    for(const id of ["a","b"]) {
      choose(h,tree,id);
      tree=await h.settle();
    }
    const button=h.button(tree,"双人对照");
    assert.equal(button.props.disabled,false);
    button.props.onClick();
    tree=await h.settle();
    const main=h.nodes(tree).find(n=>n.props?.className==="board-main min-w-0 space-y-4");
    const excluded=h.nodes(main).find(n=>n.props?.className?.startsWith("enterprise-uncomparable-list"));
    assert.ok(h.nodes(main).some(n=>n.type?.testName==="pair"));
    assert.doesNotMatch(text(main).replace(text(excluded),""),/比较依据不同|缺少岗位要求信息/);
    assert.ok(!h.nodes(tree).some(n=>n.props?.className==="is-isolated"));
    assert.match(text(excluded),incomplete?/依据未确认/:/不同依据/);
    assert.match(text(excluded),/其他报告 · 逐份核对/);
    assert.doesNotMatch(text(excluded),/以下报告|不进入/);
    assert.match(text(excluded),/候选人c/);
    assert.ok(!h.button(excluded,"打开这份固定报告").props.disabled);
  }
});

test("all filtered candidates contribute even beyond page one, while names stay hidden until a count is opened",async()=>{
 const h=fixture(24);let tree=await h.settle();
 const count=h.nodes(tree).find(n=>n.props?.["aria-label"]==="Python要求 · 仅简历声明 24 人");
 assert.ok(count);
 assert.ok(!h.nodes(tree).some(n=>n.props?.["data-overview-report"]));
 count.props.onClick();tree=await h.settle();
 assert.equal(h.nodes(tree).filter(n=>n.props?.["data-overview-report"]).length,24);
 assert.ok(h.nodes(tree).some(n=>n.props?.["data-overview-report"]==="x"));
 assert.equal(h.counts.open,0);
});

test("two compatible candidates from a separate frozen requirement can still enter a comparison",async()=>{
 const h=fixture(5,row=>({...row,comparisonBasis:["d","e"].includes(row.id)?"v2":"v1",dimensions:row.dimensions.map(d=>
   ({...d,title:["d","e"].includes(row.id)?"第二版要求":"第一版要求"}))}));
 let tree=await h.settle();
 assert.ok(h.nodes(tree).some(n=>n.props?.["aria-label"]==="第一版要求 · 仅简历声明 3 人"));
 assert.ok(h.nodes(tree).some(n=>n.props?.["aria-label"]==="第二版要求 · 仅简历声明 2 人"));
 for(const id of ["d","e"]){choose(h,tree,id);tree=await h.settle();}
 h.button(tree,"双人对照").props.onClick();tree=await h.settle();
 assert.deepEqual(h.nodes(tree).find(n=>n.type?.testName==="pair").props.candidates.map(candidate=>candidate.id),["d","e"]);
 assert.equal(h.counts.open,0);
});

test("an already-open roster removes a candidate when authorization is revoked",async()=>{
 const h=fixture();let tree=await h.settle();
 const count=h.nodes(tree).find(n=>n.props?.["aria-label"]==="Python要求 · 仅简历声明 2 人");
 count.props.onClick();tree=await h.settle();
 assert.ok(h.nodes(tree).some(n=>n.props?.["data-overview-report"]==="a"));
 h.hide();h.revoke();h.show();tree=await h.settle();
 assert.ok(!h.nodes(tree).some(n=>n.props?.["data-overview-report"]==="a"));
 assert.equal(h.counts.open,0);
});
test("the A/B selectors contain only authorized shortlist selections across pages", async()=>{
 const h=fixture(24,row=>({...row,comparisonBasis:["w","x"].includes(row.id)?"current-other":"shared"}));
 let tree=await h.settle();
 for(const id of ["a","b"]){choose(h,tree,id);tree=await h.settle();}
 changePage(h,tree,2);tree=await h.settle();
 choose(h,tree,"u");tree=await h.settle();
 const selectors=h.nodes(shortlist(tree)).filter(n=>n.type==="select");
 assert.equal(selectors.length,2);
 for(const select of selectors)assert.deepEqual(h.nodes(select).filter(n=>n.type==="option").map(n=>n.props.value),["a","b","u"]);
 selectors[1].props.onChange({target:{value:"u"}});tree=await h.settle();
 h.button(tree,"双人对照").props.onClick();tree=await h.settle();
 assert.deepEqual(h.nodes(tree).find(n=>n.type?.testName==="pair").props.candidates.map(c=>c.id),["a","u"]);
});

test("filtering to zero matches does not quietly substitute selected people",async()=>{
 const h=fixture(2);let tree=await h.settle();
 for(const id of ["a","b"]){choose(h,tree,id);tree=await h.settle();}
 h.nodes(tree).find(n=>n.type==="input"&&n.props.type==="search").props.onChange({target:{value:"无匹配"}});tree=h.render();
 h.waitFor(Promise.resolve({items:[],total:0,page:1,pageSize:20}));
 h.nodes(tree).find(n=>n.type==="form"&&n.props["aria-label"]==="筛选投递").props.onSubmit({preventDefault(){}});
 tree=await h.settle();
 const overview=h.nodes(tree).find(node=>node.type?.name==="CandidateOverview");
 assert.equal(overview.props.evidence.people.length,0);
 assert.equal(overview.props.drawer,null);
 assert.match(text(shortlist(tree)),/2\/4/);
 assert.equal(h.counts.open,0);
});
