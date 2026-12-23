import * as reportNavigation from "../src/lib/report-navigation.ts";
import * as reportTimestampModule from "../src/lib/report-timestamp.ts";
import * as materialReportLinks from "../src/lib/material-report-link.ts";
import * as evidenceWorkspace from "../src/lib/evidence-workspace.ts";
import * as sourceLabels from "../src/lib/source-label.ts";
import * as demoPresentation from "../src/lib/demo-display-identity.js";
import * as evidenceAnchors from "../src/lib/evidence-anchor.ts";
import test from "node:test";
import assert from "node:assert/strict";
import {createRequire, registerHooks} from "node:module";
import {readFileSync} from "node:fs";
import {createReportReviewSession,initialReportReviewState} from "../src/lib/report-review-session.ts";
const require=createRequire(import.meta.url),React=require("react"),{transform}=require("sucrase"),jsx=require("react/jsx-runtime"),{renderToStaticMarkup}=require("react-dom/server");
const resolution = registerHooks({resolve(specifier, context, next) {
 if (specifier.startsWith("./") && !/\.[jt]s$/.test(specifier)) {
   return next(specifier + ".ts", context);
 }
 return next(specifier, context);
}});
const workspace = await import("../src/lib/report-workspace.ts");
const reportReader = await import("../src/lib/report-reader.ts");
resolution.deregister();
const evidenceLinkModule = {exports:{}};
const evidenceLinkSource = readFileSync(new URL("../src/components/EvidenceLink.tsx", import.meta.url), "utf8");
new Function("require", "module", "exports", transform(evidenceLinkSource, {
 transforms:["typescript","jsx","imports"], jsxRuntime:"automatic", production:true,
}).code)(id=>({"react/jsx-runtime":jsx,"@/lib/evidence-anchor":evidenceAnchors}[id]),evidenceLinkModule,evidenceLinkModule.exports);
const EvidenceLink = evidenceLinkModule.exports.default;
const nodes=n=>!n||typeof n!=="object"?[]:[n,...React.Children.toArray(n.props?.children).flatMap(nodes),...(n.props?.sections??[]).flatMap(s=>nodes(s.content))];
const text=n=>typeof n==="string"?n:[...React.Children.toArray(n?.props?.children),...(n?.props?.sections??[]).map(s=>s.content)].map(text).join("");
function fixture({writeError,readError,search="",hash="",differentStatus=false,materials=[]}={}){
 const cells=[],effects=[];let cursor=0,reads=0,writes=0,hashEvents=0,account="owner",role="student";
 const savedWindow=globalThis.window,savedDocument=globalThis.document;const listeners={};
 globalThis.window={location:{href:"http://localhost/reports/r"+search+hash,hash,search},history:{state:{__NA:true},pushState(_state,_unused,href){const url=new URL(href,globalThis.window.location.href);Object.assign(globalThis.window.location,{href:url.href,hash:url.hash,search:url.search});}},dispatchEvent(event){if(event.type==="hashchange")hashEvents++;for(const fn of listeners[event.type]??[])fn(event);},addEventListener(type,fn){listeners[type]??=[];listeners[type].push(fn);},removeEventListener(type,fn){listeners[type]=(listeners[type]??[]).filter(value=>value!==fn);}};
 globalThis.window.matchMedia=()=>({matches:false,addEventListener(){},removeEventListener(){}});
 globalThis.document={getElementById:()=>null};
 const memo=(fn,deps)=>{const i=cursor++;if(!cells[i]||cells[i].deps.join()!==deps.join())cells[i]={deps,value:fn()};return cells[i].value;};
 const hooks={useState(initial){const i=cursor++;if(!(i in cells))cells[i]=initial;return[cells[i],v=>{cells[i]=typeof v==="function"?v(cells[i]):v;}];},useMemo:memo,useRef(current){return memo(()=>({current}),[]);},useEffect(fn,deps){const i=cursor++;const previous=cells[i];if(!previous||JSON.stringify(previous.deps)!==JSON.stringify(deps)){cells[i]={deps};effects.push(()=>cells[i].cleanup=fn());}}};
 hooks.useCallback=(fn,deps)=>memo(()=>fn,deps);
 hooks.useLayoutEffect=hooks.useEffect;
 const report={id:"r",items:["a","b"].map(requirementId=>({requirementId,requirementTitle:requirementId,verdict:differentStatus && requirementId==="b"?"gap":"supported",evidenceId:"e",evidenceList:[],confirmationStatus:"pending",reviewerNote:"saved note"})),materials,analysisMode:"rules",actionPlan:[],aiToolCalls:[]};
 const api={getReport:async()=>{reads++;if(reads===2&&readError)throw readError;return report;},reviewEvidence:async(...args)=>{writes++;if(writeError)throw writeError;return args;},listProjects:async()=>[],listResumes:async()=>[]};
 const stub=()=>null;const radarProps=[],workspaceProps=[];const Radar=props=>{radarProps.push(props);return null;};const Workspace=props=>{workspaceProps.push(props);return React.createElement(React.Fragment,null,props.overview,props.children);};const modules={"./ReportRequirementHeatmap":{__esModule:true,default:Radar},"@/lib/evidence-anchor":{navigateEvidenceFragment:()=>{}},"next/navigation":{useSearchParams:()=>new URLSearchParams(search)},"@/lib/evidence-workspace":evidenceWorkspace,"@/lib/source-label":sourceLabels,"@/lib/demo-display-identity.js":demoPresentation,react:hooks,"react/jsx-runtime":jsx,"next/link":{__esModule:true,default:stub},"@/lib/api/client":{api,errorMessage:e=>e.message},"@/lib/report-review-session":{createReportReviewSession,initialReportReviewState},"./AuthProvider":{useAuth:()=>({user:{id:account,role}})},"./AccessGate":{__esModule:true,default:stub,ErrorNotice:stub},"@/lib/analysis-status":{sourceContextVerified:()=>true},"@/lib/report-display":{reportAiRatedCount:()=>0},"@/lib/agent-evidence":{agentProcessSummary:()=>""},"@/lib/report-workspace":workspace,"@/lib/material-report-link":materialReportLinks,"@/lib/heatmap-cell.js":{heatmapCellClass:()=>""},"@/lib/report-reader":reportReader};
 modules["@/lib/report-navigation"]=reportNavigation;
 modules["@/lib/matching-funnel"]={matchedReport:()=>{}};
 modules["@/lib/report-timestamp"]=reportTimestampModule;
 modules["@/lib/report-follow-up"]={followUpCopyText:()=>""};
 for(const name of ["SourceCoverage","EvidenceAnchorRestore","ReportComparisonPanel","McpAccessPanel","ReportSupplementUpload","ReportAgentEvidence","ReportEvidenceTimeline","ReportExplanation","ReportRequirementReading","ReportSections","ReportPaperHeader","ReportFollowUpActions","PracticeEntry"])modules[`./${name}`]={__esModule:true,default:stub};
 modules["./ApplicationSubmit"]={useReportDelivery:()=>({}),ReportAuthorization:stub};
 modules["./EvidenceLink"]=evidenceLinkModule.exports;
 modules["./ProjectFileReader"]={__esModule:true,default:({id})=>React.createElement("div",{"data-project-version":id})};
 modules["./ReportDetail.module.css"]={__esModule:true,default:{workspace:"workspace"}};
 modules["./ReportSections"]={__esModule:true,default:({header,sections})=>React.createElement(React.Fragment,null,header,sections?.[0]?.content)};
 modules["./ReportEvidenceWorkspace"]={__esModule:true,default:Workspace,RequirementActionPanel:stub};
 modules["./RequirementSupplement"]={__esModule:true,RequirementSupplementJump:stub,RequirementSupplementTarget:stub};
 const source=readFileSync(new URL("../src/components/ReportDetail.tsx",import.meta.url),"utf8")+`
export {ReportWorkspace};`;
 const mod={exports:{}};new Function("require","module","exports",transform(source,{transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);
 const render=()=>{cursor=0;return mod.exports.ReportWorkspace({id:"r"});};
 return {radarProps,workspaceProps,render,html(){return renderToStaticMarkup(this.render());},async settle(){for(let i=0;i<10;i++){render();while(effects.length)effects.shift()();await Promise.resolve();}return render();},navigate(hash){globalThis.window.history.pushState(null, "", hash);globalThis.window.dispatchEvent(new Event("hashchange"));},get reads(){return reads;},get writes(){return writes;},get hashEvents(){return hashEvents;},dispose(){for(const c of cells)c?.cleanup?.();globalThis.window=savedWindow;globalThis.document=savedDocument;},outer(id){return mod.exports.default({id});},setAccount(id){account=id;},setRole(value){role=value;}};
}

test("applicant filters preserve an included pin and clear an excluded pin without selecting the first match", async () => {
 const h=fixture({differentStatus:true});
 try {
  await h.settle(); h.html();
  h.workspaceProps.at(-1).onRequirementChange("a"); await h.settle(); h.html();
  h.workspaceProps.at(-1).onFilterChange("supported"); await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,"a");
  h.workspaceProps.at(-1).onFilterChange("gaps"); await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,null);
  assert.equal(h.workspaceProps.at(-1).comparison.highlight,null);
  assert.equal(h.radarProps.at(-1).filter,"gaps");
  assert.equal(h.radarProps.at(-1).selectedRequirementId,null);
  assert.equal(globalThis.window.location.hash,"");
  assert.equal(globalThis.window.location.search,"?filter=gaps&requirement=");
  h.workspaceProps.at(-1).onFilterChange("all"); await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,null);
  h.workspaceProps.at(-1).onFilterChange("other"); await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,null);
  assert.equal(h.radarProps.at(-1).selectedRequirementId,null);
  assert.equal(globalThis.window.location.hash,"");
  assert.equal(globalThis.window.location.search,"?filter=other&requirement=");
  h.workspaceProps.at(-1).onFilterChange("all"); await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,null);
  assert.equal(h.hashEvents,0);
 } finally { h.dispose(); }
});
test("the applicant report opens unpinned and ignores activation of an excluded axis", async () => {
 const h=fixture({differentStatus:true});
 try {
  await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,null);
  assert.equal(h.radarProps.at(-1).selectedRequirementId,null);
  assert.equal(globalThis.window.location.search,"");
  h.workspaceProps.at(-1).onFilterChange("supported"); await h.settle(); h.html();
  h.radarProps.at(-1).onRequirementChange("b"); await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,null);
  assert.equal(h.radarProps.at(-1).selectedRequirementId,null);
  assert.equal(h.workspaceProps.at(-1).filter,"supported");
  assert.equal(h.radarProps.at(-1).filter,"supported");
  assert.equal(globalThis.window.location.search,"?filter=supported&requirement=");
  h.workspaceProps.at(-1).onRequirementChange(null); await h.settle(); h.html();
  assert.equal(h.radarProps.at(-1).selectedRequirementId,null);
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,null);
  assert.equal(h.workspaceProps.at(-1).filter,"supported");
  assert.equal(h.radarProps.at(-1).filter,"supported");
  assert.equal(globalThis.window.location.search,"?filter=supported&requirement=");
  h.workspaceProps.at(-1).onFilterChange("all"); await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).filter,"all");
  assert.equal(h.radarProps.at(-1).filter,"all");
  assert.equal(globalThis.window.location.search,"?filter=all&requirement=");
 } finally { h.dispose(); }
});
test("a fresh report restores the URL requirement and section navigation preserves subsequent selections", async () => {
 const h=fixture({search:"?filter=all&requirement=b",hash:"#report-matching"});
 try {
  await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,"b");
  assert.equal(h.radarProps.at(-1).selectedRequirementId,"b");
  h.navigate("#requirement-a"); await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,"a");
  assert.equal(h.radarProps.at(-1).selectedRequirementId,"a");
  h.navigate("#report-matching"); await h.settle(); h.html();
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,"a");
  assert.equal(h.radarProps.at(-1).selectedRequirementId,"a");

  h.workspaceProps.at(-1).onRequirementChange("a"); await h.settle(); h.html();
  h.workspaceProps.at(-1).comparison.onHighlight("b"); await h.settle(); h.html();
  assert.equal(globalThis.window.location.search,"?filter=all&requirement=a");
  for (const hash of ["#report-materials", "#report-matching"]) {
    h.navigate(hash); await h.settle(); h.html();
    assert.equal(h.workspaceProps.at(-1).selectedRequirementId,"a");
    assert.equal(h.radarProps.at(-1).selectedRequirementId,"a");
  }
 } finally { h.dispose(); }
});
test("hash navigation switches the reader and radar together and preserves selection at a section anchor", async () => {
 const h=fixture();
 try {
  await h.settle(); h.html();
  assert.equal(h.radarProps.at(-1).selectedRequirementId,null);
  for (const [hash, selected] of [["#requirement-b","b"],["#report-matching","b"],["#requirement-a","a"]]) {
   h.navigate(hash); await h.settle(); h.html();
   assert.equal(h.radarProps.at(-1).selectedRequirementId,selected);
   assert.equal(h.workspaceProps.at(-1).selectedRequirementId,selected);
  }
 } finally { h.dispose(); }
});
test("legacy career links open the report supplement without loading a separate plan", async () => {
 const h=fixture({differentStatus:true,search:"?careerPlan=old-plan&careerJob=job",hash:"#supplement-b"});
 try {
  const tree=nodes(await h.settle());
  assert.equal(tree.find(n=>n.props?.userId==="owner" && n.props.items).props.target.requirementId,"b");
  assert.ok(!tree.some(n=>n.props?.planId==="old-plan"));
  assert.equal(h.writes,0);
 } finally {h.dispose();}
});

test("supplement navigation targets only the named guide and upload hint without writes", async () => {
 const h=fixture({differentStatus:true,hash:"#supplement-b"});
 try {
  const read=async()=>{
   const upload=nodes(await h.settle()).find(n=>n.props?.userId==="owner" && n.props.items).props;
   const focused=upload.items.map(item=>upload.renderItem(item,"上传证明")).filter(n=>n.props.targeted);
   assert.equal(upload.target,focused[0]?.props.item);
   return focused;
  };
  const focused=await read();
  assert.equal(focused.length,1);
  assert.equal(focused[0].props.item.requirementId,"b");
  assert.equal(focused[0].props.upload,"上传证明");
  h.navigate("#report-supplement");
  assert.equal((await read()).length,0);
  h.navigate("#supplement-a");
  assert.equal((await read()).length,0);
  assert.equal(h.writes,0);
 } finally { h.dispose(); }
});

test("same-fragment report links ask the report shell to restore the exact target again", async () => {
 const h=fixture({differentStatus:true});
 try {
  const tree=await h.settle();
  const action=nodes(tree).find(node=>node.type===EvidenceLink && node.props.targetId==="supplement-b" && /补充.*证明/.test(text(node)));
  const link=EvidenceLink(action.props);
  const revealed=[];
  let scrolled=0,focused=0,prevented=0;
  const target={id:"supplement-b",closest:selector=>selector==="[data-report-sections]"?{}:null,scrollIntoView:()=>scrolled++,focus:()=>focused++};
  globalThis.document.getElementById=id=>id===target.id?target:null;
  globalThis.window.addEventListener("careerproof:reveal-evidence", event=>revealed.push(event.detail.id));
  const event={preventDefault:()=>prevented++};
  assert.equal(link.props.href,"#supplement-b");
  link.props.onClick({...event,ctrlKey:true});
  assert.equal(prevented,0);
  assert.deepEqual(revealed,[]);

  link.props.onClick(event);
  await h.settle(); h.html();
  assert.equal(prevented,1);
  assert.equal(h.hashEvents,1);
  assert.equal(globalThis.window.location.hash,"#supplement-b");
  assert.deepEqual(revealed,["supplement-b"]);
  assert.equal(h.workspaceProps.at(-1).selectedRequirementId,"b");
  assert.equal(scrolled,0);

  link.props.onClick(event);
  assert.equal(h.hashEvents,2);
  assert.deepEqual(revealed,["supplement-b","supplement-b"]);
  assert.equal(scrolled,0);
  assert.equal(focused,0);
 } finally { h.dispose(); }
});
test("applicant footer uses one materials entry and more, enabling comparison once another version is known", async () => {
 const h=fixture({materials:[{kind:"resume",id:"resume-v1",versionNumber:1,title:"简历"}]});
 try {
  const tree=await h.settle();
  const footer=nodes(tree).find(n=>n.props?.className==="job-comparison-note");
  const tools=React.Children.toArray(footer.props.children).filter(n=>n.type==="details");
  const labels=tools.map(tool=>text(React.Children.toArray(tool.props.children)[0]));
  assert.equal(labels.length,3);
  assert.match(labels[1],/^查看 .*份材料$/);
  assert.equal(labels[2],"更多");
  assert.ok(nodes(tools[2]).some(n=>n.props?.id==="report-audit"));
  assert.doesNotMatch(text(tree), /材料优势与下一步|核验记录与高级选项/);
  const comparison=tree=>nodes(tree).find(n=>n.props?.className==="report-comparison-disclosure");
  assert.equal(comparison(tree).props.hidden,true);
  const picker=nodes(comparison(tree)).find(n=>n.props?.onAvailabilityChange);
  picker.props.onAvailabilityChange(true);
  assert.equal(comparison(h.render()).props.hidden,false);
  picker.props.onAvailabilityChange(false);
  assert.equal(comparison(h.render()).props.hidden,true);
  assert.equal(h.writes,0);
 } finally { h.dispose(); }
});

test("student review lives in the closed report audit drawer, separate from the requirement articles",async()=>{
 const h=fixture();
 try {
  const tree=await h.settle();
  const articles=nodes(tree).filter(n=>n.type==="article");
  assert.equal(articles.length,2);
  for(const article of articles) {
   assert.doesNotMatch(text(article),/模拟面试|我的核对|采纳证据|证据概览与材料版本/);
   assert.ok(!nodes(article).some(n=>n.type==="textarea"||n.props?.className==="report-item-tools"));
  }
  const drawer=nodes(tree).find(n=>n.props?.id==="report-audit");
  assert.equal(drawer.type,"details");
  assert.equal(drawer.props.open,undefined);
  const reviews=nodes(drawer).filter(n=>n.type==="details"&&n!==drawer);
  assert.equal(reviews.length,2);
  for(const [index,review] of reviews.entries()) {
   const id=index===0?"a":"b";
   assert.equal(review.props.open,undefined);
   assert.equal(nodes(review).find(n=>n.type==="summary").props.id,"judgement-"+id);
   assert.equal(nodes(review).find(n=>n.type==="textarea").props["aria-label"],id+"的证据意见");
   assert.match(text(review),/采纳证据.*驳回证据.*标记已修正/);
  }
  h.setRole("admin");
  const other=await h.settle();
  assert.ok(!nodes(other).some(n=>n.type==="textarea"));
  assert.equal(h.writes,0);
 } finally { h.dispose(); }
});

test("write failure keeps the actual report tree and unsaved note, with a local error",async()=>{
 const h=fixture({writeError:Object.assign(new Error("rejected"),{status:409})});let tree=await h.settle();
 const area=nodes(tree).find(n=>n.type==="textarea");area.props.onChange({target:{value:"unsaved private edit"}});tree=h.render();
 await nodes(tree).find(n=>n.type==="button"&&text(n)==="采纳证据").props.onClick();tree=await h.settle();
 assert.equal(tree.type,"div");assert.equal(nodes(tree).filter(n=>n.type==="article").length,2);assert.equal(nodes(tree).find(n=>n.type==="textarea").props.value,"unsaved private edit");assert.match(text(tree),/核对未保存/);h.dispose();
});
test("read failure after saving exposes a read-only recovery while all review writes are blocked",async()=>{
 const h=fixture({readError:new Error("offline")});let tree=await h.settle();await nodes(tree).find(n=>n.type==="button"&&text(n)==="采纳证据").props.onClick();tree=await h.settle();
 assert.equal(tree.type,"div");assert.match(text(tree),/核对已保存/);assert.ok(nodes(tree).filter(n=>n.type==="button"&&text(n)==="采纳证据").every(n=>n.props.disabled));
 await nodes(tree).find(n=>n.type==="button"&&text(n)==="重新读取核对记录").props.onClick();tree=await h.settle();assert.equal(h.writes,1);assert.equal(h.reads,3);assert.ok(nodes(tree).filter(n=>n.type==="button"&&text(n)==="采纳证据").every(n=>!n.props.disabled));h.dispose();
});
test("account, role and report keys establish separate workspaces",()=>{
 const h=fixture();const a=h.outer("r").props.children.key;h.setAccount("other");const b=h.outer("r").props.children.key;const c=h.outer("other-report").props.children.key;assert.notEqual(a,b);assert.notEqual(b,c);h.setRole("admin");assert.notEqual(c,h.outer("other-report").props.children.key);
});

test("one shared requirement index owns filtering and an empty category cannot revive a reply link", async () => {
 const h=fixture({search:"?enterpriseReply=b"});
 try {
   h.setRole("admin");
   await h.settle(); h.html();
   assert.equal(h.workspaceProps.at(-1).selectedRequirementId,"b");
   h.workspaceProps.at(-1).onFilterChange("other");
   h.navigate("#report-matching");
   await h.settle(); h.html();
   assert.equal(h.workspaceProps.at(-1).filter,"other");
   assert.equal(h.workspaceProps.at(-1).selectedRequirementId,null);
   h.navigate("#requirement-b");
   await h.settle(); h.html();
   assert.equal(h.workspaceProps.at(-1).filter,"all");
   assert.equal(h.workspaceProps.at(-1).selectedRequirementId,"b");
 } finally { h.dispose(); }
});


test("supplement tab shows a single outstanding count or a clear empty state", async () => {
 for (const differentStatus of [true, false]) {
   const h = fixture({differentStatus});
   try {
     const tree = await h.settle();
     const section = tree.props.children.props.sections.find(row => row.id === "report-supplement");
     assert.equal(section.label, "补充项目证明");
     const html = renderToStaticMarkup(section.content);
     if (differentStatus) assert.match(html, /<h2[^>]*>待补充 1 项<\/h2>/);
     else assert.match(html, /当前没有需要补充的材料/);
     assert.doesNotMatch(html, /补充项目证明 ·|待补充 0 项/);
   } finally { h.dispose(); }
 }
});

test("fixed material readers bind the reported project version and only mount for students", async () => {
 const h=fixture({materials:[
   {kind:"project",id:"fixed-v1",title:"Fixed project",versionNumber:1},
   {kind:"resume",id:"resume-v2",title:"Fixed resume",versionNumber:2},
 ]});
 try {
   await h.settle();
   const html=()=>renderToStaticMarkup(h.render().props.children.props.sections.find(s=>s.id==="report-materials").content);
   assert.match(html(), /data-project-version="fixed-v1"/);
   assert.doesNotMatch(html(), /data-project-version="resume-v2"|预览此固定版本/);
   for(const role of ["admin","enterprise"]) {
     h.setRole(role);
     assert.doesNotMatch(html(), /data-project-version/);
   }
 } finally { h.dispose(); }
});

test("applicant reports omit the technical timeline while the audit view retains it", async () => {
 const h = fixture();
 try {
   const tree = await h.settle();
   const matching = tree.props.children.props.sections.find(section => section.id === "report-matching");
   const timeline = content => nodes(content).find(node => node.props?.showRetrievalChip === false);
   assert.equal(timeline(matching.content), undefined);
   assert.ok(nodes(matching.content).some(node => node.props?.id === "report-audit"));
   h.setRole("admin");
   const audit = (await h.settle()).props.children.props.sections.find(section => section.id === "report-matching");
   assert.equal(timeline(audit.content).props.report.id, "r");
 } finally { h.dispose(); }
});
