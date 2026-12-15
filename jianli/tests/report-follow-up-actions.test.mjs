import * as demoPresentation from "../src/lib/demo-display-identity.js";
import * as jobReturn from "../src/lib/job-return.js";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire, registerHooks } from "node:module";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
const require=createRequire(import.meta.url), React=require("react"), {renderToStaticMarkup}=require("react-dom/server"), {transform}=require("sucrase");
registerHooks({resolve(id,context,next){
 if(id.startsWith(".")&&!/\.[a-z]+$/i.test(id)) {try{return next(new URL(id+".ts",context.parentURL).href,context);}catch{}}
 return next(id,context);
},load(url,context,next){
 if(url.endsWith(".ts"))return{format:"module",shortCircuit:true,source:transform(readFileSync(fileURLToPath(url),"utf8"),{transforms:["typescript"]}).code};
 return next(url,context);
}});
const helpers=await import("../src/lib/report-follow-up.ts");
const taskNavigation=await import("../src/lib/task-navigation.ts");
const reportId="11111111-1111-1111-1111-111111111111", requirementId="22222222-2222-2222-2222-222222222222";
const query=()=>new URLSearchParams({sourceReport:reportId,sourceRequirement:requirementId});
const deferred=()=>{let resolve,reject;const promise=new Promise((yes,no)=>{resolve=yes;reject=no;});return{promise,resolve,reject};};
const nodes=tree=>!tree||typeof tree!=="object"?[]:[tree,...React.Children.toArray(tree.props?.children).flatMap(nodes)];

/** Controlled production hooks/handlers, not a real clipboard, browser navigation or API permission test. */
function fixture(filename, initialProps={}, environment={}, component="default") {
 const slots=[],effects=[],pending=[],cleanup=[],requests=[],calls=[];
 let index=0,props=initialProps,tree;
 const react={
  useState(initial){const i=index++;if(!(i in slots))slots[i]=initial;return[slots[i],value=>{slots[i]=typeof value==="function"?value(slots[i]):value;}];},
  useRef(initial){const i=index++;return slots[i]??={current:initial};},
  useEffect(fn,deps){const i=index++;if(!effects[i]||deps.some((v,j)=>!Object.is(v,effects[i][j])))pending.push(()=>{cleanup[i]?.();cleanup[i]=fn();});effects[i]=deps;},
 };
 const modules={"@/lib/demo-display-identity.js":demoPresentation,react,"react/jsx-runtime":require("react/jsx-runtime"),"next/link":{__esModule:true,default:props=>React.createElement("a",props)},
  "next/navigation":{useSearchParams:()=>environment.query??new URLSearchParams()},
  "@/lib/job-return":jobReturn,"@/lib/job-return.js":jobReturn,"@/components/PortfolioJobReturnBanner":{__esModule:true,default:()=>null},
  "@/lib/report-follow-up":helpers,"@/lib/api/client":{errorMessage:error=>error.message,api:{getReport(id){calls.push(id);const request=deferred();requests.push(request);return request.promise;},listResumes(){return environment.lists?environment.lists():Promise.resolve(environment.resumes??[])},listProjects(){return environment.lists?environment.lists():Promise.resolve(environment.projects??[])}}}};
 const code=transform(readFileSync(new URL(`../src/components/${filename}.tsx`,import.meta.url),"utf8"),{transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code;
 const mod={exports:{}};new Function("require","module","exports",code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
 function commit(){index=0;tree=mod.exports[component](props);while(pending.length)pending.shift()();index=0;tree=mod.exports[component](props);}
 commit();
 return{requests,calls,commit,tree:()=>tree,html(){commit();return renderToStaticMarkup(tree);},
  button(label){const button=nodes(tree).find(node=>node.type==="button"&&(node.props["aria-label"]===label||node.props.children===label));assert.ok(button,label);return button.props.onClick();},
  props(value){props={...props,...value};commit();},
  async settle(request,value,error=false){request[error?"reject":"resolve"](value);await Promise.resolve();await Promise.resolve();commit();},
  cleanup(){cleanup.forEach(fn=>fn?.());},
 };
}

test("copy and upload work with no task/API access, clipboard success is truthful, and failure offers manual copy",async()=>{
 const prior=Object.getOwnPropertyDescriptor(globalThis,"navigator");const writes=[],request=deferred();
 Object.defineProperty(globalThis,"navigator",{configurable:true,value:{clipboard:{writeText(text){writes.push(text);return request.promise;}}}});
 const f=fixture("ReportFollowUpActions",{reportId,requirementId,text:"保存的指导与提醒"});
 const copyControl=nodes(f.tree()).find(node=>node.type?.name==="CopySupplementAdvice");
 assert.equal(copyControl.props.scope,`${reportId}:${requirementId}`);
 const copy=fixture("ReportFollowUpActions",copyControl.props,{},"CopySupplementAdvice");
 try{
  const upload=nodes(f.tree()).find(node=>node.props?.href?.startsWith("/portfolio?"));
  assert.ok(upload,"upload is a navigation link, not a task creation or analysis action");
  assert.equal(new URL(upload.props.href,"http://local.test").searchParams.get("sourceRequirement"),requirementId);
  assert.ok(f.html().includes("sourceReport="+reportId));
  assert.ok(!f.html().includes("已复制"));
  copy.button("复制补证建议");await copy.settle(request,null);
  assert.deepEqual(writes,["保存的指导与提醒"]);const copied=copy.html();assert.match(copied,/role="status"[^>]*>已复制</);assert.ok(copied.includes('aria-label="复制补证建议"'));assert.equal(f.calls.length+copy.calls.length,0);
  globalThis.navigator.clipboard.writeText=async()=>{throw Error("denied");};
  copy.button("复制补证建议");await Promise.resolve();await Promise.resolve();copy.commit();
  assert.ok(copy.html().includes("可手动复制的补证建议"));assert.equal(nodes(copy.tree()).find(node=>node.type==="textarea").props.readOnly,true);
 }finally{copy.cleanup();f.cleanup();if(prior)Object.defineProperty(globalThis,"navigator",prior);else delete globalThis.navigator;}
});

test("late copy receipts cannot label a different identity/requirement's guidance as copied",async()=>{
 const prior=Object.getOwnPropertyDescriptor(globalThis,"navigator"),request=deferred();
 Object.defineProperty(globalThis,"navigator",{configurable:true,value:{clipboard:{writeText:()=>request.promise}}});
 const f=fixture("ReportFollowUpActions",{scope:`${reportId}:${requirementId}`,text:"两项建议原文相同"},{},"CopySupplementAdvice");
 try{
  f.button("复制补证建议");f.props({scope:`${reportId}:${reportId}`});
  await f.settle(request,null);assert.ok(!f.html().includes("已复制补证建议"));
 }finally{f.cleanup();if(prior)Object.defineProperty(globalThis,"navigator",prior);else delete globalThis.navigator;}
});
test("planning copy uses a matching success message",async()=>{
 const prior=Object.getOwnPropertyDescriptor(globalThis,"navigator"),request=deferred();
 Object.defineProperty(globalThis,"navigator",{configurable:true,value:{clipboard:{writeText:()=>request.promise}}});
 const f=fixture("ReportFollowUpActions",{scope:"plan:job",text:"规划内容",subject:"规划建议"},{},"CopySupplementAdvice");
 try{
  f.button("复制规划建议");
  await f.settle(request,null);
  const html=f.html();
  assert.match(html,/role="status"[^>]*>已复制规划建议。/);
  assert.doesNotMatch(html,/已复制补证建议|mt-2/);
 }finally{f.cleanup();if(prior)Object.defineProperty(globalThis,"navigator",prior);else delete globalThis.navigator;}
});

test("reanalysis preselection replaces only the matching version and carries the original comparison base",()=>{
 const report={id:reportId,jobId:"33333333-3333-3333-3333-333333333333",materials:[
  {kind:"resume",id:"44444444-4444-4444-4444-444444444444"},
  {kind:"project",id:"55555555-5555-5555-5555-555555555555"},
  {kind:"project",id:"66666666-6666-6666-6666-666666666666"},
 ]};
 const resume=helpers.reportReanalysisHref(report,{kind:"resume",versionId:"77777777-7777-7777-7777-777777777777"});
 assert.ok(resume);const rq=new URLSearchParams(resume.split("?")[1]);
 assert.equal(rq.get("compareTo"),reportId);assert.equal(rq.get("resumeVersionId"),"77777777-7777-7777-7777-777777777777");
 assert.deepEqual(rq.getAll("projectVersionId"),["55555555-5555-5555-5555-555555555555","66666666-6666-6666-6666-666666666666"]);
 const replaced=helpers.reportReanalysisHref(report,{kind:"project",versionId:"88888888-8888-8888-8888-888888888888"},{versionIds:["55555555-5555-5555-5555-555555555555","88888888-8888-8888-8888-888888888888"]});
 assert.ok(replaced);const pq=new URLSearchParams(replaced.split("?")[1]);
 assert.deepEqual(pq.getAll("projectVersionId"),["88888888-8888-8888-8888-888888888888","66666666-6666-6666-6666-666666666666"]);
 assert.equal(helpers.reportReanalysisHref(report,{kind:"project",versionId:"88888888-8888-8888-8888-888888888888"}),null,"a URL hint cannot replace the missing owned project history");
});

test("a first or different project is added without replacing a prior report selection",()=>{
 const resume="44444444-4444-4444-4444-444444444444";
 const previous="55555555-5555-5555-5555-555555555555";
 const uploaded={kind:"project",versionId:"88888888-8888-8888-8888-888888888888"};
 const report={id:reportId,jobId:"33333333-3333-3333-3333-333333333333",materials:[{kind:"resume",id:resume}]};
 const project={versionIds:[uploaded.versionId],sourceVersionId:previous};
 for(const projectIds of [[],[previous]]){
  const base={...report,materials:[...report.materials,...projectIds.map(id=>({kind:"project",id}))]};
  const url=new URL(helpers.reportReanalysisHref(base,uploaded,project,requirementId),"http://local.test");
  assert.equal(url.searchParams.get("compareTo"),reportId);
  assert.equal(url.searchParams.get("sourceRequirement"),requirementId);
  assert.equal(url.searchParams.get("resumeVersionId"),resume);
  assert.deepEqual(url.searchParams.getAll("projectVersionId"),[...projectIds,uploaded.versionId]);
 }
});

test("ambiguous same-project history and a full project selection retain the original form context",()=>{
 const first="55555555-5555-5555-5555-555555555555", second="66666666-6666-6666-6666-666666666666";
 const uploaded={kind:"project",versionId:"88888888-8888-8888-8888-888888888888"};
 const resume={kind:"resume",id:"44444444-4444-4444-4444-444444444444"};
 const report={id:reportId,jobId:"33333333-3333-3333-3333-333333333333",materials:[resume,...[first,second].map(id=>({kind:"project",id}))]};
 assert.equal(helpers.reportReanalysisHref(report,uploaded,{versionIds:[first,second,uploaded.versionId]}),null);
 const confirmed=new URL(helpers.reportReanalysisHref(report,uploaded,{versionIds:[first,second,uploaded.versionId],sourceVersionId:second},requirementId),"http://local.test");
 assert.deepEqual(confirmed.searchParams.getAll("projectVersionId"),[first,uploaded.versionId]);
 const full={...report,materials:[resume,...Array.from({length:10},(_,i)=>({kind:"project",id:`existing-${i}`}))]};
 assert.equal(helpers.reportReanalysisHref(full,uploaded,{versionIds:[uploaded.versionId]}),null);
 const manual=new URL(helpers.reportJobHref(full,requirementId),"http://local.test");
 assert.equal(manual.searchParams.get("compareTo"),reportId);
 assert.equal(manual.searchParams.get("sourceRequirement"),requirementId);
 assert.deepEqual(manual.searchParams.getAll("projectVersionId"),full.materials.slice(1).map(item=>item.id));
});
test("report upload hints accept only UUID context, never return URLs or version selection instructions",()=>{
 assert.deepEqual(helpers.reportFollowUpContext(query()),{reportId,requirementId});
 for(const bad of ["https://evil.test","../../other","javascript:alert(1)","bad#fragment"]) {
  assert.equal(helpers.reportFollowUpContext(new URLSearchParams({sourceReport:bad,sourceRequirement:requirementId})),null);
  assert.equal(helpers.reportUploadHref(bad,requirementId),"/portfolio");
 }
 const href=helpers.reportUploadHref(reportId,requirementId);
 assert.ok(href.startsWith("/portfolio?"));assert.ok(!href.includes("selected")&&!href.includes("analyze"));
});

test("upload return verifies the saved report and exposes navigation only, preserving existing materials",async()=>{
 const env={query:query()};const f=fixture("ReportUploadReturn",{},env);
 const report={id:reportId,jobId:"33333333-3333-3333-3333-333333333333",jobTitle:"原岗位",items:[{requirementId,requirementTitle:"原要求"}],materials:[{id:"fixed-old-version"}]};const before=JSON.stringify(report);
 try{
  assert.deepEqual(f.calls,[reportId]);await f.settle(f.requests[0],report);
  const html=f.html();assert.ok(html.includes(`/reports/${reportId}#requirement-${requirementId}`));assert.ok(html.includes(`/jobs/${report.jobId}`));
  assert.ok(!html.includes("本次上传已保存"));
  f.props({uploaded:{kind:"project",versionId:"new-version"}});
  assert.ok(f.html().includes("本次上传仍在处理中")||f.html().includes("尚未找到本次上传版本")||f.html().includes("正在核对本次上传状态"));
  assert.equal(f.calls.length,1);assert.equal(JSON.stringify(report),before);
 }finally{f.cleanup();}
});

test("ready state is bound to the current report/kind/version and a delayed B never borrows A's completion",async()=>{
 const versionA="aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",versionB="bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
 const env={query:new URLSearchParams({sourceReport:reportId,sourceRequirement:requirementId})};
 const f=fixture("ReportUploadReturn",{},env);const report={id:reportId,jobId:"33333333-3333-3333-3333-333333333333",items:[{requirementId,requirementTitle:"原要求"}],materials:[{id:"44444444-4444-4444-4444-444444444444",kind:"resume",versionNumber:1}]};
 try{
  await f.settle(f.requests[0],report);
  f.props({uploaded:{kind:"resume",versionId:versionA},uploads:[{kind:"resume",versionId:versionA,status:"completed",resourceId:"a-resume"}]});
  assert.ok(f.html().includes("使用新版材料重新分析"),f.html().slice(0,500));
  f.props({uploaded:{kind:"resume",versionId:versionB},uploads:[{kind:"resume",versionId:versionA,status:"completed",resourceId:"a-resume"},{kind:"resume",versionId:versionB,status:"processing",resourceId:"b-resume"}]});
  assert.ok(!f.html().includes("使用新版材料重新分析"),"B must not inherit A's ready state");
  assert.ok(f.html().includes("仍在处理中"));
  f.props({uploaded:{kind:"resume",versionId:versionB},uploads:[{kind:"resume",versionId:versionB,status:"completed",resourceId:"b-resume"}]});
  assert.ok(f.html().includes("使用新版材料重新分析"),"B opens only after its own completion");
 }finally{f.cleanup();}
});test("completed upload offers a version-replacing reanalysis link that keeps the original report as comparison base",async()=>{
 const oldProject="77777777-7777-7777-7777-777777777777", otherProject="88888888-8888-8888-8888-888888888888";
 const env={query:new URLSearchParams({sourceReport:reportId,sourceRequirement:requirementId,sourceProjectVersion:oldProject}),projects:[{id:"project-resource",name:"项目",versions:[{id:oldProject,versionNumber:1,status:"completed"},{id:"99999999-9999-9999-9999-999999999999",versionNumber:3,status:"completed",createdAt:"2026-11-07T00:00:00Z",originalFilename:"new.zip"}]}]};
 const f=fixture("ReportUploadReturn",{},env);
 const report={id:reportId,jobId:"33333333-3333-3333-3333-333333333333",jobTitle:"原岗位",items:[{requirementId,requirementTitle:"原要求"}],materials:[{id:"44444444-4444-4444-4444-444444444444",kind:"resume",versionNumber:1},{id:oldProject,kind:"project",versionNumber:1},{id:otherProject,kind:"project",versionNumber:2}]};
 try{
  await f.settle(f.requests[0],report);
  f.props({uploaded:{kind:"project",versionId:"99999999-9999-9999-9999-999999999999"},uploads:[{kind:"project",versionId:oldProject,status:"completed",resourceId:"project-resource"},{kind:"project",versionId:"99999999-9999-9999-9999-999999999999",status:"completed",resourceId:"project-resource"}]});
  const html=f.html();assert.ok(html.includes("使用新版材料重新分析"));assert.ok(!html.includes("本次上传仍在处理中"));
  const link=html.match(/href="([^"]*\/jobs\/[^"]*)"/)?.[1]??"";
  const url=new URL(link.replaceAll("&amp;","&"),"http://local.test");
  assert.equal(url.searchParams.get("compareTo"),reportId);
  assert.equal(url.searchParams.get("sourceRequirement"),requirementId);
  assert.equal(url.searchParams.get("resumeVersionId"),"44444444-4444-4444-4444-444444444444");
  assert.deepEqual(url.searchParams.getAll("projectVersionId"),["99999999-9999-9999-9999-999999999999",otherProject]);
 }finally{f.cleanup();}
});
test("denied, missing requirements and late upload-context replies never expose another report's navigation",async()=>{
 const env={query:query()},f=fixture("ReportUploadReturn",{},env);
 try{
  await f.settle(f.requests[0],Error("无权访问原报告"),true);
  assert.ok(f.html().includes("无权访问原报告"));assert.ok(!f.html().includes("到原岗位选择"));
  f.button("重试读取原报告");f.commit();
  env.query=new URLSearchParams({sourceReport:requirementId,sourceRequirement:reportId});f.commit();
  await f.settle(f.requests[2],{jobTitle:"新报告",jobId:reportId,items:[]});
  await f.settle(f.requests[1],{jobTitle:"旧回执",jobId:requirementId,items:[{requirementId,requirementTitle:"旧要求"}]});
  assert.ok(f.html().includes("未找到对应要求"));assert.ok(!f.html().includes("旧回执"));
 }finally{f.cleanup();}
});

test("invalid context or the existing growth-task path causes no report lookup or new return workflow",()=>{
 for(const params of [new URLSearchParams(),new URLSearchParams({sourceReport:"bad",sourceRequirement:requirementId}),new URLSearchParams({...Object.fromEntries(query()),growthTask:reportId})]){
  const f=fixture("ReportUploadReturn",{}, {query:params});try{assert.equal(f.tree(),null);assert.equal(f.calls.length,0);}finally{f.cleanup();}
 }
});

function matchFormFixture(){
 const values=[],sent=[],navigated=[],refs=[{current:false},{current:true}];let index=0,refIndex=0;
 const resumes=[{id:"resume",title:"简历",versions:[{id:"new-resume",versionNumber:2,status:"completed"}]}];
 const projects=[{id:"project",name:"项目",versions:[{id:"old-project",versionNumber:1,status:"completed"},{id:"new-project",versionNumber:2,status:"completed"}]}];
 const ResumePicker=()=>null,ProjectPicker=()=>null;
 const modules={"@/lib/demo-display-identity.js":demoPresentation,
  react:{useEffect(){},useMemo:fn=>fn(),useRef(initial){const i=refIndex++;return refs[i]??={current:initial};},useState(initial){const i=index++;if(!(i in values))values[i]=i===0?resumes:i===1?projects:i===6?false:initial;return[values[i],value=>{values[i]=typeof value==="function"?value(values[i]):value;}];}},
  "react/jsx-runtime":require("react/jsx-runtime"),"next/link":{__esModule:true,default:()=>null},
  "next/navigation":{useRouter:()=>({push:value=>navigated.push(value)})},
  "@/lib/api/client":{errorMessage:String,api:new Proxy({async createMatch(payload){sent.push(payload);return{taskId:"new-analysis"};}},{get(target,key){if(key in target)return target[key];return()=>{throw Error(`unexpected API ${String(key)}`);};}})},
  "@/lib/api/domain":{},"@/lib/application-display":{},
  "@/lib/job-application-status":{createJobApplicationStatusSession:()=>({})},
  "@/lib/recommendation-selection":{},"@/lib/task-navigation":taskNavigation,"./AuthProvider":{},"./AccessGate":{__esModule:true,default:()=>null,ErrorNotice:()=>null},
  "./PublicMatchExample":{__esModule:true,default:()=>null},"./ProjectVersionPicker":{__esModule:true,default:ProjectPicker},"./ResumeVersionPicker":{__esModule:true,default:ResumePicker},"./ScenarioMaterials":{__esModule:true,default:()=>null},
 };
 const source=readFileSync(new URL("../src/components/JobDetailView.tsx",import.meta.url),"utf8");
 const code=transform(source+"\nexport { MatchForm };",{transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code;
 const mod={exports:{}};new Function("require","module","exports",code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
 const render=(context={})=>{index=0;refIndex=0;return mod.exports.MatchForm({job:{id:reportId,requirements:[{id:requirementId}]},initialResumeVersionId:"",initialProjectVersionIds:[],...context});};
 const submit=tree=>nodes(tree).find(node=>node.type==="form").props.onSubmit({preventDefault(){}});
 return {render,submit,sent,navigated,resumes,projects,ResumePicker,ProjectPicker};
}

test("the original job form explicitly submits chosen new versions without creating or binding a growth task",async()=>{
 const {render,submit,sent,navigated,resumes,projects,ResumePicker,ProjectPicker}=matchFormFixture();
 const frozen=JSON.stringify({resumes,projects});
 let tree=render();await submit(tree);assert.equal(sent.length,0,"no matching request before choosing a resume");
 nodes(tree).find(node=>node.type===ResumePicker).props.onChange("new-resume");
 nodes(tree).find(node=>node.type===ProjectPicker).props.onChange(["new-project"]);
 tree=render();assert.equal(sent.length,0,"changing selections must not start analysis");
 await submit(tree);
 assert.deepEqual(sent,[{jobId:reportId,resumeVersionId:"new-resume",projectVersionIds:["new-project"],externalAiConsent:false,usePreviousReport:false}],"local rules mode submits without external consent");
 assert.deepEqual(navigated,["/tasks/new-analysis"]);
 await submit(render({compareTo:reportId,sourceRequirement:"another-requirement"}));
 await submit(render({compareTo:reportId,sourceRequirement:requirementId}));
 assert.deepEqual(navigated.slice(1),[`/tasks/new-analysis?compareTo=${reportId}`,`/tasks/new-analysis?compareTo=${reportId}&sourceRequirement=${requirementId}`]);
 assert.equal(JSON.stringify({resumes,projects}),frozen);
 for(const route of ["portfolio/page.tsx","jobs/[id]/page.tsx","reports/[id]/page.tsx","tasks/[id]/page.tsx","growth/page.tsx","growth/[id]/page.tsx"]){
  assert.ok(existsSync(new URL(`../src/app/${route}`,import.meta.url)),route);
 }
});

test("local rules mode is the default, keeps the form keyboard-operable and requires a resume before submitting",async()=>{
 const {render,submit,sent,navigated,ResumePicker}=matchFormFixture();
 const inputs=(tree,type)=>nodes(tree).filter(node=>node.type==="input"&&node.props.type===type);
 const submitButton=tree=>nodes(tree).find(node=>node.type==="button"&&node.props.type==="submit");
 let tree=render();
 const radios=inputs(tree,"radio");
 assert.equal(radios.length,2,"two native radio inputs");
 assert.deepEqual(radios.map(input=>[input.props.name,input.props.value,input.props.checked]),[["match-mode","local",true],["match-mode","ai",false]],"radios share one group and default to local rules");
 const group=nodes(tree).find(node=>node.props?.role==="radiogroup");
 assert.ok(group);assert.equal(group.props["aria-labelledby"],"match-mode-label");
 assert.ok(nodes(tree).find(node=>node.props?.id==="match-mode-label"),"radiogroup has an accessible label");
 assert.deepEqual(inputs(group,"radio").map(r=>r.props.value),["local","ai"],"radios live in the same group");
 assert.equal(inputs(tree,"checkbox").length,0,"history reference is not offered in local mode");
 let html=renderToStaticMarkup(tree);
 assert.ok(html.includes("仅用站内规则")&&html.includes("使用 DeepSeek 辅助解释"));
 assert.ok(html.includes("仅使用站内规则，不向外部 AI 发送任何内容。"));
 assert.ok(!html.includes("查看发送范围")&&!html.includes("同时参考同岗位上份报告"));
 assert.equal(submitButton(tree).props.disabled,true,"no resume disables submit");
 assert.equal(submitButton(tree).props.children,"生成本地规则报告");
 await submit(tree);assert.equal(sent.length,0,"no matching request before choosing a resume");
 nodes(tree).find(node=>node.type===ResumePicker).props.onChange("new-resume");
 tree=render();
 assert.equal(submitButton(tree).props.disabled,false);
 assert.equal(submitButton(tree).props.children,"生成本地规则报告");
 await submit(tree);
 assert.deepEqual(sent,[{jobId:reportId,resumeVersionId:"new-resume",projectVersionIds:[],externalAiConsent:false,usePreviousReport:false}]);
 assert.deepEqual(navigated,["/tasks/new-analysis"]);
});

test("AI mode is explicit, shows the sending scope, keeps history optional and clears history after switching back",async()=>{
 const {render,submit,sent,ResumePicker}=matchFormFixture();
 const radios=tree=>nodes(tree).filter(node=>node.type==="input"&&node.props.type==="radio");
 const boxes=tree=>nodes(tree).filter(node=>node.type==="input"&&node.props.type==="checkbox");
 const radio=(tree,value)=>radios(tree).find(node=>node.props.value===value);
 const submitButton=tree=>nodes(tree).find(node=>node.type==="button"&&node.props.type==="submit");
 let tree=render();
 nodes(tree).find(node=>node.type===ResumePicker).props.onChange("new-resume");
 tree=render();
 radio(tree,"ai").props.onChange({target:{checked:true}});
 tree=render();
 assert.deepEqual([radio(tree,"local").props.checked,radio(tree,"ai").props.checked],[false,true]);
 assert.ok(renderToStaticMarkup(tree).includes("提交即同意将岗位要求、规则结论和脱敏证据片段发给 DeepSeek。"));
 const scope=renderToStaticMarkup(tree);
 assert.ok(scope.includes("查看发送范围"));
 assert.ok(scope.includes("将向 DeepSeek 发送 1 项岗位要求、规则结论和每项最多 3 条脱敏证据片段"));
 assert.ok(scope.includes("不发送原始文件、完整简历或原始图片"));
 assert.deepEqual(boxes(tree).map(box=>[box.props.checked,box.props.disabled??false]),[[false,false]],"history starts unchecked and enabled after switching to AI");
 assert.equal(submitButton(tree).props.children,"生成 AI 辅助报告");
 assert.equal(submitButton(tree).props.disabled,false);
 await submit(tree);
 boxes(tree)[0].props.onChange({target:{checked:true}});
 tree=render();
 assert.deepEqual(boxes(tree).map(box=>box.props.checked),[true]);
 await submit(tree);
 radio(tree,"local").props.onChange({target:{checked:true}});
 tree=render();
 assert.deepEqual([radio(tree,"local").props.checked,radio(tree,"ai").props.checked],[true,false]);
 assert.equal(boxes(tree).length,0,"switching back to local clears and hides history consent");
 assert.ok(!renderToStaticMarkup(tree).includes("查看发送范围"));
 assert.equal(submitButton(tree).props.children,"生成本地规则报告");
 await submit(tree);
 radio(tree,"ai").props.onChange({target:{checked:true}});
 tree=render();
 assert.deepEqual(boxes(tree).map(box=>box.props.checked),[false],"re-entering AI mode does not inherit previous history consent");
 await submit(tree);
 assert.deepEqual(sent.map(({externalAiConsent,usePreviousReport})=>[externalAiConsent,usePreviousReport]),
  [[true,false],[true,true],[false,false],[true,false]]);
});

test("a repeated submit while the first request is pending is ignored",async()=>{
 const {render,submit,sent,navigated,ResumePicker}=matchFormFixture();
 let tree=render();
 nodes(tree).find(node=>node.type===ResumePicker).props.onChange("new-resume");
 tree=render();
 const first=submit(tree),second=submit(tree);
 assert.equal(sent.length,1);
 await Promise.all([first,second]);
 assert.equal(sent.length,1,"the second submit is blocked while the first is in flight");
 assert.deepEqual(navigated,["/tasks/new-analysis"]);
});
