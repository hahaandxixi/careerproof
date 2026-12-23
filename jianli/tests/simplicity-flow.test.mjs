import { consentModule, consentRuntime } from "./helpers/consent-field.mjs";
import test, { afterEach } from "node:test";
import * as interviewRounds from "../src/lib/interview-rounds.ts";
import * as applicantGuidance from "../src/lib/applicant-guidance.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { extname } from "node:path";
import { createApplicationListSession } from "../src/lib/application-list-session.ts";
import { createRefreshGate } from "../src/lib/refresh-gate.ts";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import { isMaterialGap } from "../src/lib/verdict-display.js";
const require=createRequire(import.meta.url), React=require("react"), {transform}=require("sucrase");
const oldDocument=globalThis.document,oldWindow=globalThis.window,oldLocation=globalThis.location,oldHistory=globalThis.history;
afterEach(()=>{globalThis.document=oldDocument;globalThis.window=oldWindow;globalThis.location=oldLocation;globalThis.history=oldHistory;});
const nodes=n=>!n||typeof n!=="object"?[]:[n,...React.Children.toArray(n.props?.children).flatMap(nodes)];
const text=n=>typeof n==="string"?n:React.Children.toArray(n?.props?.children).map(text).join("");
function mount(filename, additions, props={}, unwrap=true) {
 const cells=[],effects=[];let cursor=0;
 const same=(a,b)=>a&&a.length===b.length&&a.every((v,i)=>Object.is(v,b[i]));
 const memo=(fn,deps)=>{const i=cursor++;if(!cells[i]||!same(cells[i].deps,deps))cells[i]={deps,value:fn()};return cells[i].value;};
 const hooks={useState(value){const i=cursor++;if(!(i in cells))cells[i]=value;return[cells[i],v=>{cells[i]=typeof v==="function"?v(cells[i]):v;}];},useRef(value){const i=cursor++;return cells[i]??={current:value};},useMemo:memo,useCallback:(fn,deps)=>memo(()=>fn,deps),useEffect(fn,deps){const i=cursor++;if(!cells[i]||!same(cells[i].deps,deps)){const cleanup=cells[i]?.cleanup;cells[i]={deps};effects.push(()=>{cleanup?.();cells[i].cleanup=fn();});}}};
 globalThis.document=Object.assign(new EventTarget(),{visibilityState:"visible"});globalThis.window=new EventTarget();
 const modules={"@/lib/interview-rounds":interviewRounds,"@/lib/demo-display-identity.js":demoPresentation,"./ApplicationReply":{__esModule:true,default:()=>null},"./CandidateMeeting":{__esModule:true,default:()=>null},"./EditorialPageHeader":{__esModule:true,default:()=>null},"./WorkbenchTabs":{__esModule:true,default:()=>null},react:hooks,"react/jsx-runtime":consentRuntime,"./ConsentField":consentModule,"next/link":{__esModule:true,default:p=>React.createElement("a",p)},"./AuthProvider":{useAuth:()=>({status:"authenticated",user:{id:"student",role:"student"}})},"./AccessGate":{__esModule:true,default:()=>null},"./ListPagination":{__esModule:true,default:()=>null},...additions};
 function loadComponent(name) {
   const code=transform(readFileSync(new URL(`../src/components/${name}.tsx`,import.meta.url),"utf8"),{transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code;
   const mod={exports:{}};
   new Function("require","module","exports",code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
   return mod.exports;
 }
 if (filename === "ReportList") modules["./ReportHistoryCard"] = loadComponent("ReportHistoryCard");
 if (filename === "ApplicationList") modules["./ApplicationAppointments"] = loadComponent("ApplicationAppointments");
 const component=loadComponent(filename);
 const render=()=>{cursor=0;const parent=component.default(props);return !unwrap?parent:parent.props.children?.type?parent.props.children.type(parent.props.children.props):parent.type(parent.props);};
 return {render,async settle(){let tree;for(let i=0;i<15;i++){tree=render();while(effects.length)effects.shift()();await Promise.resolve();}return tree;}};
}
test("application status applies immediately with query and pagination reset; search has a stable accurate action name",async()=>{
 const calls=[];
 globalThis.location=new URL("http://localhost/applications?page=3");
 globalThis.history={pushState(_state,_title,url){globalThis.location=new URL(url);}};
 const h=mount("ApplicationList",{
  "@/lib/api/client":{api:{myApplications:async(page,size,_,filters)=>{calls.push({page,...filters});return{items:[],total:0,page,pageSize:size};},withdrawApplication:()=>assert.fail("no mutation")},errorMessage:String},
  "@/lib/notification-session":{applicationAnchorId:()=>null},
  "./CandidateMeeting":{__esModule:true,default:()=>null,useCandidateProgress:items=>{
   assert.deepEqual(items,[]);
   return {progressFor:()=>undefined,setOpened:()=>assert.fail("no meeting in an empty list")};
  }},
  "@/lib/application-list-session":{createApplicationListSession},"@/lib/refresh-gate":{createRefreshGate},
  "@/lib/application-display":{applicationNextAction:String,applicationReplyText:String,applicationStatusText:String},
  "next/navigation":{useSearchParams:()=>location.searchParams},
  "./StudentMessages":{openStudentMessages:()=>{}},
  "./NotificationCenter":{NotificationWorkspace:()=>null},"./NotificationLink":{default:()=>null},
  "./ApplicationList.module.css": { __esModule: true, default: {} },
    "./ApplicationUnread": { useApplicationUnread: () => ({hasUnread: () => false, openUnread() {}}), ApplicationUnreadDot: () => null },
  "@/lib/list-pagination.js":await import("../src/lib/list-pagination.js"),
  "@/lib/report-navigation":await import("../src/lib/report-navigation.ts"),
  "@/lib/verdict-display.js":{isMaterialGap},
 });
 let tree=await h.settle();assert.equal(calls.at(-1).page,3);nodes(tree).find(n=>n.type==="input").props.onChange({target:{value:"Python"}});tree=h.render();
 nodes(tree).find(n=>n.type==="button"&&text(n)==="邀请与反馈").props.onClick();tree=await h.settle();
 assert.deepEqual(calls.at(-1),{page:1,q:"Python",view:"action"});
 assert.equal(nodes(tree).find(n=>n.type==="button"&&text(n)==="邀请与反馈").props["aria-pressed"],true);
 assert.ok(nodes(tree).some(n=>n.type==="button"&&n.props["aria-label"]==="搜索"));assert.ok(!nodes(tree).some(n=>n.type==="select"));
 nodes(tree).find(n=>n.type==="button"&&text(n)==="重置").props.onClick();await h.settle();assert.deepEqual(calls.at(-1),{page:1,q:"",view:"all"});
});
test("投递列表自动选中不读消息，同名岗位快速切换只读取最后打开且详情匹配的一条", async () => {
  const rows = ["a", "b"].map(id => ({
    id, status: "replied", companyName: "同名企业", jobId: "same", jobTitle: "同名岗位",
    reportId: `report-${id}`, replyText: `message-${id}`, events: [], createdAt: "2026-12-24T00:00:00Z",
  }));
  let resolveFirst;
  const firstRead = new Promise(resolve => { resolveFirst = resolve; });
  const opened = [];
  const openUnread = item => opened.push(item.id);
  globalThis.location = new URL("http://localhost/applications?tab=tracking");
  globalThis.history = {
    replaceState(_state, _title, url) { globalThis.location = new URL(url); },
    pushState(_state, _title, url) { globalThis.location = new URL(url); },
  };
  const api = {
    myApplications: async (page, pageSize, _, {view}) => {
      const items = view === "action" ? rows.slice(0,1) : rows;
      return {items, page, pageSize, total:items.length};
    },
    applicationDetail: id => id === "a" ? firstRead : Promise.resolve(rows[1]),
    withdrawApplication: () => assert.fail("no withdrawal"),
  };
  const h = mount("ApplicationList", {
    "@/lib/api/client": { api, errorMessage: String, ApiError: class extends Error {} },
    "@/lib/notification-session": { applicationAnchorId: () => null },
    "./CandidateMeeting": { __esModule:true, default:()=>null,
      useCandidateProgress:()=>({progressFor:()=>undefined, setOpened(){}}) },
    "@/lib/application-list-session": { createApplicationListSession }, "@/lib/refresh-gate": { createRefreshGate },
    "@/lib/application-display": { applicationNextAction:String, applicationStatusText:String },
    "next/navigation": { useSearchParams:()=>location.searchParams },
    "./ApplicationList.module.css": { __esModule:true, default:{} },
    "./ApplicationUnread": { useApplicationUnread:()=>({hasUnread:()=>true, openUnread}), ApplicationUnreadDot:()=>null },
    "@/lib/list-pagination.js": await import("../src/lib/list-pagination.js"),
    "@/lib/report-navigation": await import("../src/lib/report-navigation.ts"),
    "@/lib/verdict-display.js":{ isMaterialGap },
  });
  const active = tree => nodes(tree).find(n => n.props?.item)?.props.item;
  const list = tree => nodes(tree).filter(n => n.type === "button" && n.props["data-status"]);
  let tree = await h.settle();
  assert.equal(active(tree).id, "a");
  assert.deepEqual(opened, []);
  list(tree)[0].props.onClick();
  list(tree)[1].props.onClick();
  tree = await h.settle();
  assert.equal(active(tree).replyText, "message-b");
  assert.deepEqual(opened, ["b"]);
  resolveFirst(rows[0]);
  tree = await h.settle();
  assert.equal(active(tree).id, "b");
  assert.deepEqual(opened, ["b"]);
  nodes(tree).find(n => n.type === "button" && text(n) === "邀请与反馈").props.onClick();
  tree = await h.settle();
  assert.equal(location.hash, "");
  assert.equal(location.searchParams.get("tab"), "tracking");
  assert.equal(active(tree).replyText, "message-a");
  assert.deepEqual(opened, ["b"]);
  api.applicationDetail = () => Promise.resolve(rows[1]);
  list(tree)[0].props.onClick();
  tree = await h.settle();
  assert.equal(active(tree), undefined);
  assert.ok(nodes(tree).some(n => n.props?.role === "alert" && text(n).includes("重试读取")));
  assert.deepEqual(opened, ["b"]);
});
test("report toolbar icons keep accessible names, search submission and refresh loading feedback", async () => {
  const calls = [];
  const invalidations = [];
  globalThis.location = new URL("http://localhost/reports?page=3");
  globalThis.history = { state: null };
  const resolver = registerHooks({
    resolve(id, context, next) {
      return next(id.startsWith(".") && !extname(id) ? id + ".ts" : id, context);
    },
  });
  const workbench = await import("../src/lib/applicant-workbench.ts").finally(() => resolver.deregister());
  const report = {
    id: "report-1", jobId: "job-1", jobTitle: "Python 后端", candidateId: "candidate-1",
    createdAt: "2026-11-20T10:00:00Z", jobReportCount: 2,
  };
  const router = { push(href) { globalThis.location = new URL(href, location); } };
  const view = mount("ReportList", {
    "next/navigation": { useRouter: () => router, useSearchParams: () => location.searchParams },
    "@/lib/api/client": {
      api: {
        async listReports(page, pageSize, { q, view }) {
          assert.equal(view, "jobs");
          calls.push({ page, q });
          const items = q === "Python" ? [report] : [];
          return { items, total: items.length, page, pageSize };
        },
      },
      clearReadCache: (prefix) => invalidations.push(prefix),
      errorMessage: String,
    },
    "@/lib/report-navigation": await import("../src/lib/report-navigation.ts"),
    "@/lib/applicant-workbench": workbench,
    "./IdentityName": { __esModule: true, default: () => null },
    "./ReportMaterialVersions": { reportMaterialCount: () => "" },
    "./ReportVersionHistory": { __esModule: true, default: () => null },
    "./ReportList.module.css": { __esModule: true, default: { toolbarIconButton: "toolbarIconButton" } },
  });
  const button = (tree, name) => nodes(tree).find(node => node.type === "button" && node.props["aria-label"] === name);

  assert.equal(button(view.render(), "刷新").props["aria-busy"], true);
  let tree = await view.settle();
  for (const [name, type] of [["查找", "submit"], ["刷新", "button"]]) {
    const control = button(tree, name);
    assert.equal(control.props.title, name);
    assert.equal(control.props.type, type);
    assert.equal(text(control), "");
    assert.equal(nodes(control).find(node => node.type === "svg").props["aria-hidden"], "true");
  }

  nodes(tree).find(node => node.props?.id === "report-list-search").props.onChange({ target: { value: " Python " } });
  tree = view.render();
  nodes(tree).find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  tree = await view.settle();
  assert.deepEqual(calls, [{ page: 3, q: "" }, { page: 1, q: "Python" }]);
  const card = nodes(tree).find(node => node.props?.report?.id === report.id);
  assert.ok(card, "search result reaches the report card");
  const links = nodes(card.type(card.props)).filter(node => node.props?.href);
  assert.equal(links.length, 1);
  const [open] = links.map(link => new URL(link.props.href, location));
  assert.equal(open.pathname, "/reports/report-1");
  assert.equal(new URLSearchParams(open.searchParams.get("from")).get("q"), "Python");
  assert.ok(!nodes(tree).some(n => n.type === "input" && n.props.type === "checkbox"));
  assert.equal(typeof card.props.onToggle, "function");

  button(tree, "刷新").props.onClick();
  const busy = button(view.render(), "刷新");
  assert.equal(busy.props.disabled, true);
  assert.equal(busy.props["aria-busy"], true);
  const ready = button(await view.settle(), "刷新");
  assert.equal(ready.props.disabled, false);
  assert.equal(ready.props["aria-busy"], false);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.at(-1), { page: 1, q: "Python" });
  assert.deepEqual(invalidations, ["/match-reports"]);
});

test("legacy task URL only reads saved records and clears private content on hide",async()=>{
 const task={id:"t",baseReportId:"r",jobTitle:"Python",requirementId:"q",requirementTitle:"接口",gap:"缺运行记录",originalAction:"运行测试 cf2ad5bb-3c95-4e9c-a8c2-c5b400c90582/test_api.py。文件存在不代表运行成功；记录真实性、业务覆盖和本人贡献仍未确认。",plan:{deliverable:"记录",steps:[],acceptanceChecks:[]},materials:[{id:"resume-v1",kind:"resume",title:"个人简历",versionNumber:1},{id:"project-v2",kind:"project",title:"业务项目",versionNumber:2}],comparison:null};let reads=0;
 const api=new Proxy({growthTask:async()=>{reads++;return task;},getAnswerDraft:async()=>({text:"私人历史草稿"})},{get(target,key){if(key in target)return target[key];assert.fail(`unexpected API ${String(key)}`);}});
 const h=mount("GrowthHistory",{"@/lib/applicant-guidance":applicantGuidance,"@/lib/api/client":{api,errorMessage:String},"./GrowthComparison":{__esModule:true,default:()=>null}},{id:"t"});
 let tree=await h.settle();assert.match(text(tree),/缺运行记录/);assert.match(text(tree),/私人历史草稿/);
 assert.match(text(tree),/运行测试 test_api\.py/);
 assert.doesNotMatch(text(tree),/cf2ad5bb|记录真实性|文件存在不代表/);
 assert.ok(task.originalAction.includes("cf2ad5bb"));
 assert.match(text(tree),/个人简历 · 第 1 版/);
 assert.ok(!nodes(tree).some(n=>n.props?.href?.startsWith("/materials/resume/")));
 assert.ok(nodes(tree).some(n=>n.props?.href==="/materials/project/project-v2"&&text(n)==="业务项目 · 第 2 版"));
 assert.deepEqual(nodes(tree).filter(n=>n.type==="button").map(text),["刷新"]);
 document.visibilityState="hidden";document.dispatchEvent(new Event("visibilitychange"));assert.equal(h.render(),null);
 document.visibilityState="visible";document.dispatchEvent(new Event("visibilitychange"));tree=await h.settle();assert.match(text(tree),/私人历史草稿/);assert.equal(reads,2);
});

test("upload navigation resolves only a currently owned project version and opens a form once",async()=>{
 let query=new URLSearchParams({add:"project",sourceProjectVersion:"version-a"});const opened=[];
 const project = {id:"owned",versions:[{id:"version-a"}]};
 const props={ready:true,projects:[project],resumes:[],onOpen:intent=>{opened.push(intent);return true;}};
 const h=mount("MaterialUploadIntent",{"next/navigation":{useSearchParams:()=>query}},props,false);
 await h.settle();await h.settle();assert.deepEqual(opened,[{kind:"project",project}]);
 query=new URLSearchParams({add:"project",sourceProjectVersion:"foreign"});const tree=await h.settle();
 assert.deepEqual(opened,[{kind:"project",project}]);assert.match(text(tree),/原项目不在当前材料库/);
});
test("workbench upload links open the chooser or an owned resume with its projected name", async () => {
  let query = new URLSearchParams({ add: "material" });
  const opened = [];
  const view = mount("MaterialUploadIntent", { "next/navigation": { useSearchParams: () => query } }, {
    ready: true, projects: [], resumes: [{ id: "mine", title: "个人简历（合成演示）", versions: [{ id: "resume-v1" }] }],
    onOpen(intent) { opened.push(intent); return true; },
  }, false);
  await view.settle();
  query = new URLSearchParams({ add: "resume", sourceResumeVersion: "resume-v1" });
  await view.settle();
  assert.deepEqual(opened, [{ kind: null }, { kind: "resume", resumeId: "mine", title: "个人简历" }]);
  query = new URLSearchParams({ add: "resume", sourceResumeVersion: "unowned" });
  assert.match(text(await view.settle()), /原简历不在当前材料库/);
  assert.equal(opened.length, 2);
});
test("pending uploads are kept instead of being overwritten by a navigation hint",async()=>{
 let opened=0;
 const props={ready:true,projects:[],onOpen:()=>false};
 const h=mount("MaterialUploadIntent",{"next/navigation":{useSearchParams:()=>new URLSearchParams({add:"project"})}},props,false);
 assert.match(text(await h.settle()),/未完成的上传/);
 props.onOpen=()=>{opened++;return true;};
 assert.doesNotMatch(text(await h.settle()),/未完成的上传/);
 await h.settle();
 assert.equal(opened,1);
});
test("reading saved enterprise advice is not presented as generation and only explicit consent can generate",async()=>{
 let publish;const calls={read:0,generate:0};
 const state={task:null,loading:false,error:"",notice:""};
 const session={activate(){},dispose(){},clear(){},load(){calls.read++;publish({...state,loading:true});},generate(consent){assert.equal(consent,true);calls.generate++;publish({...state,loading:true});}};
 const h=mount("ApplicationVerification",{"@/lib/api/client":{api:{},ApiError:Error,errorMessage:String},"./SourceIdentity":{__esModule:true,default:()=>null,SourceIdentityDetails:()=>null},"@/lib/application-verification-session":{initialApplicationVerificationState:state,createApplicationVerificationSession:(_api,set)=>{publish=set;return session;},verificationMatchesReport:()=>true,verificationReadingSources:()=>({cited:false,sources:[]})}},{applicationId:"app",report:{items:[],materials:[]},requirementComparison:{status:"same"},onUnavailable(){}},false);
 let tree=await h.settle();assert.match(text(tree),/正在读取已保存的追问/);assert.doesNotMatch(text(tree),/正在生成面试追问/);assert.equal(calls.generate,0);
 const generate=()=>nodes(tree).find(n=>n.type==="button"&&text(n)==="生成追问");
 publish(state);tree=await h.settle();
 assert.match(text(tree),/同意《AI 核验授权》.*当前和投递时.*逐项判断.*候选人说明.*已授权的材料片段.*DeepSeek.*可能产生费用.*不参与评分/s);
 assert.equal(generate().props.disabled,true);
 nodes(tree).find(n=>n.type==="input").props.onChange({target:{checked:true}});tree=h.render();
 assert.equal(generate().props.disabled,false);
 generate().props.onClick();tree=await h.settle();assert.match(text(tree),/正在生成面试追问/);assert.equal(calls.generate,1);
 publish(state);tree=await h.settle();assert.equal(generate().props.disabled,true);
 nodes(tree).find(n=>n.type==="button"&&text(n)==="刷新结果").props.onClick();tree=await h.settle();assert.match(text(tree),/正在读取已保存的追问/);assert.equal(calls.generate,1);
});

test("图片分析逐次确认，阅读授权书、收起分析或提交失败不保留勾选", async () => {
  const calls = [];
  const api = {
    listProjects: async () => [{ versions: [{ id: "picture", originalFilename: "screen.png" }] }],
    getVisualReview: async () => null,
    observeImage: async id => { calls.push(id); throw new Error("本次分析未完成"); },
  };
  const view = mount("VisualEvidencePanel", { "@/lib/api/client": { api, errorMessage: err => err.message } }, { versionId: "picture" }, false);
  let tree = await view.settle();
  const box = () => nodes(tree).find(n => n.props["aria-label"] === "同意《图片分析授权》");
  const send = () => nodes(tree).find(n => n.type === "button" && text(n) === "分析图片");
  const toggle = () => { box().props.onChange({ target: { checked: true } }); tree = view.render(); };
  assert.match(text(tree), /整张图片会发给 DeepSeek，不会自动遮挡敏感信息/);
  assert.match(text(nodes(tree).find(n => n.type === "dialog")), /图片和文字均计入用量/);
  assert.equal(box().props.checked, false);
  assert.equal(send().props.disabled, true);
  send().props.onClick();
  toggle();
  assert.equal(send().props.disabled, false);
  nodes(tree).find(n => n.type === "details").props.onToggle({ currentTarget: { open: false } });
  tree = view.render();
  assert.equal(box().props.checked, false);
  assert.deepEqual(calls, []);
  toggle();
  send().props.onClick();
  tree = await view.settle();
  assert.deepEqual(calls, ["picture"]);
  assert.equal(box().props.checked, false);
  assert.equal(send().props.disabled, true);
});
