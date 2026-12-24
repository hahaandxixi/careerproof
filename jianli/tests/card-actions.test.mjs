import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";
import { parse } from "postcss";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, "../src");
const require = createRequire(import.meta.url);
const { transform } = require("sucrase");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("next/") && !specifier.endsWith(".js")) {
      try { return nextResolve(specifier + ".js", context); } catch {}
      return nextResolve(specifier, context);
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(SRC, specifier.slice(2));
      for (const candidate of [base, base + ".ts", base + ".tsx", path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
        try { return nextResolve(pathToFileURL(candidate).href, context); } catch {}
      }
      throw new Error(`无法解析别名导入：${specifier}`);
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier)) {
      for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx", ".js", "/index.js"]) {
        try { return nextResolve(new URL(specifier + suffix, context.parentURL).href, context); } catch {}
      }
      return nextResolve(specifier, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "export default {}", shortCircuit: true };
    if (url.endsWith(".json")) return { format: "module", source: `export default ${readFileSync(fileURLToPath(url), "utf8")}`, shortCircuit: true };
    if (url.endsWith(".ts") || url.endsWith(".tsx")) {
      const out = transform(readFileSync(fileURLToPath(url), "utf8"), {
        transforms: ["typescript", "jsx"], jsxRuntime: "automatic", production: false, filePath: url,
      });
      return { format: "module", source: out.code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const React = require("react");
const { renderToStaticMarkup: render } = require("react-dom/server");
const { ManagedJobCard } = await import("../src/components/JobList.tsx");
const { NotificationCard } = await import("../src/components/NotificationCenter.tsx");
const { ApplicationEmptyState } = await import("../src/components/ApplicationBoard.tsx");
const { ReportHistoryCard } = await import("../src/components/ReportList.tsx");
const nodes=n=>!n||typeof n!=="object"?[]:[n,...React.Children.toArray(n.props?.children).flatMap(nodes)];
const text=n=>typeof n==="string"||typeof n==="number"?String(n):React.Children.toArray(n?.props?.children).map(text).join("");
const job={id:"job-a",title:"Python 后端",companyName:"公司",city:"杭州",employmentType:"internship",status:"published",description:"原岗位描述",category:"software",requirementCount:5,teamApplicationCount:5,applicationCount:3,pendingApplicationCount:2};

test("岗位待分工与关闭提示使用团队在办数", () => {
  const prompts = [];
  const previous = globalThis.window;
  try {
    globalThis.window = { confirm: value => { prompts.push(value); return false; } };
    const tree = ManagedJobCard({
      job: { ...job, staffingStatus: "pending_assignment", teamInProgressCount: 4 },
      changing: "", canViewApplications: true, onStatusChange() { assert.fail("cancelled"); },
    });
    const html = render(tree);
    assert.match(html, /待分工，暂不接收新投递/);
    assert.match(html, /href="\/jobs\/mine\?jobId=job-a#assignments"/);
    assert.doesNotMatch(html, /原岗位描述|项目场景/);
    assert.match(html, /\/jobs\/job-a\/applications.*查看投递/);
    assert.match(html, /团队投递 5 份.*在办 4 份.*我可查看的材料 3 份/);
    nodes(tree).find(n => n.type === "button").props.onClick();
    assert.match(prompts[0], /Python 后端.*团队在办 4 份.*保留/s);
  } finally {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  }
});

test("managed job actions retain destinations, true counts and state outside the action group",()=>{
 const tree=ManagedJobCard({job,changing:"",canViewApplications:true,onStatusChange(){}});
 const html=render(tree);
 assert.match(html,/团队投递 5 份.*我可查看的材料 3 份.*待回复 2 份/);assert.match(html,/已发布/);
 for(const href of ["/jobs/job-a","/jobs/job-a/edit","/jobs/job-a/applications"])assert.ok(html.includes(`href="${href}"`));
 const detailLinks=nodes(tree).filter(n=>n.props?.href==="/jobs/job-a");
 assert.equal(detailLinks.length,1);
 assert.equal(text(detailLinks[0]),"Python 后端");
 assert.match(html,/关闭岗位/);assert.match(html,/card-actions\b/);
 const groups=nodes(tree).filter(n=>n.props?.className?.split(" ").includes("card-actions"));
 assert.equal(groups.length,1);
 assert.deepEqual(nodes(groups[0]).filter(n=>n.type==="button"||n.props?.href).map(text),["查看投递","编辑岗位","关闭岗位"]);
 assert.equal(nodes(groups[0]).find(n=>n.props?.className==="btn")?.props.href,"/jobs/job-a/applications");
 const menu=nodes(groups[0]).find(n=>n.props?.name==="managed-job-actions");
 assert.ok(menu);
 assert.equal(menu.props.open,undefined);
 assert.match(html, /<details[^>]*class="row-action-more"[^>]*><summary[^>]*aria-label="更多操作：Python 后端"/);
 assert.equal(text(nodes(menu).find(n=>n.type==="button")),"关闭岗位");
 assert.doesNotMatch(text(groups[0]),/已发布|团队投递|我可查看的材料|待回复/);
 const draft=render(React.createElement(ManagedJobCard,{job:{...job,status:"draft"},changing:"job-a",canViewApplications:true,onStatusChange(){}}));
 assert.match(draft,/草稿/);assert.match(draft,/更新中…/);assert.match(draft,/<button[^>]*disabled/);assert.match(draft,/查看投递/);
 assert.match(draft,/<a class="btn" href="\/jobs\/job-a\/edit">编辑岗位<\/a>/);
 const closed=render(ManagedJobCard({job:{...job,status:"closed"},changing:"",canViewApplications:true,onStatusChange(){}}));
 assert.match(closed,/<a class="btn" href="\/jobs\/job-a\/applications">查看投递<\/a>/);
 assert.match(closed,/<button[^>]+class="btn-ghost"[^>]*>发布岗位<\/button>/);
 assert.doesNotMatch(closed,/关闭岗位/);
});
test("a masked HR opens the scoped team roster and cannot mistake a material count for zero applications", () => {
  let saved = 0;
  const props = { changing: "", canViewApplications: true, onStatusChange() {}, onViewApplications() { saved++; } };
  const tree = ManagedJobCard({ ...props, job: { ...job, teamApplicationCount: 1, applicationCount: 0, pendingApplicationCount: 0 } });
  assert.match(text(tree), /团队投递 1 份.*我可查看的材料 0 份/);
  assert.doesNotMatch(text(tree), /待回复|查看投递/);
  const link = nodes(tree).find(n => n.props?.className === "btn");
  assert.equal(link.props.href, "/recruitment?jobId=job-a#preview");
  assert.equal(text(link), "查看团队进度");
  link.props.onNavigate();
  assert.equal(saved, 1);
  const empty = text(ManagedJobCard({ ...props, job: { ...job, teamApplicationCount: 0, applicationCount: 0, pendingApplicationCount: 0 } }));
  assert.match(empty, /团队投递 0 份.*我可查看的材料 0 份.*查看投递/);
  assert.doesNotMatch(empty, /查看团队进度/);
  const unknown = text(ManagedJobCard({ ...props, job: { ...job, teamApplicationCount: null } }));
  assert.doesNotMatch(unknown, /团队投递|查看团队进度/);
});
test("the management list offers editing but omits application links for admins in every status", () => {
  for (const status of ["draft", "published", "closed"]) {
    const html = render(ManagedJobCard({ job: { ...job, status }, changing: "", canViewApplications: false, onStatusChange() {} }));
    assert.match(html, /href="\/jobs\/job-a\/edit"/);
    assert.doesNotMatch(html, /查看投递|查看团队进度|团队投递|我可查看的材料|待回复|\/jobs\/job-a\/applications/);
  }
});
test("closing needs confirmation, cancelling leaves data unchanged; publishing remains explicit",()=>{
 const original=JSON.stringify(job);const old=globalThis.window;const calls=[];
 try{
  globalThis.window={confirm:()=>false};
  let tree=ManagedJobCard({job,changing:"",onStatusChange:j=>calls.push(j.id)});
  nodes(tree).find(n=>n.type==="button").props.onClick();assert.deepEqual(calls,[]);
  globalThis.window.confirm=()=>true;nodes(tree).find(n=>n.type==="button").props.onClick();assert.deepEqual(calls,["job-a"]);
  globalThis.window.confirm=()=>{throw Error("publish does not use close confirmation");};
  tree=ManagedJobCard({job:{...job,status:"draft"},changing:"",onStatusChange:j=>calls.push(j.id)});
  assert.equal(text(nodes(tree).find(n=>n.type==="button")),"发布岗位");nodes(tree).find(n=>n.type==="button").props.onClick();
  assert.equal(calls.length,2);assert.equal(JSON.stringify(job),original);
 }finally{if(old===undefined)delete globalThis.window;else globalThis.window=old;}
});
test("企业未读显示红点，打开列表不标记已读，结果通知保留核对入口",async()=>{
 const {default: NotificationGroups}=await import("../src/components/NotificationGroups.tsx");
 const items=Array.from({length:5},(_,i)=>({
   id:String(i),type:"team_decision:"+i,title:"请核对招聘结果",createdAt:"2026-10-29T12:00:00Z",
   readAt:i===3?null:"saved",accessible:true,
 }));
 const forbidden=()=>assert.fail("列表渲染不得标记已读或跳转");
 const html=render(React.createElement(NotificationGroups,{items,enterprise:true},item=>
   React.createElement(NotificationCard,{key:item.id,item,busy:false,onOpen:forbidden,onRead:forbidden})));
 assert.equal(html.match(/aria-label="未读通知"/g)?.length,1);
 assert.match(html,/aria-label="未读通知"[^>]+--status-failure/);
 assert.ok(html.indexOf('aria-label="未读通知"')<html.indexOf("<details"));
 assert.equal(html.match(/>标为已读</g)?.length,1);
 assert.equal(html.match(/>核对结果</g)?.length,5);
 assert.doesNotMatch(html,/查看面试安排|条未读/);
});
test("notification short action delegates by id; unavailable and busy states remain guarded",()=>{
 const item={id:"notice-a",type:"replied",title:"企业已回复",createdAt:"2026-10-29T12:00:00Z",readAt:null,accessible:true};
 const original=JSON.stringify(item),opened=[],read=[];
 const tree=NotificationCard({item,busy:false,onOpen:id=>opened.push(id),onRead:id=>read.push(id)});
 const html=render(tree);assert.match(html,/>企业已回复</); assert.doesNotMatch(html,/核对授权并打开/);
 for(const button of nodes(tree).filter(n=>n.type==="button"))button.props.onClick();
 assert.deepEqual(opened,["notice-a"]);assert.deepEqual(read,["notice-a"]);assert.equal(JSON.stringify(item),original);
 const unavailable=NotificationCard({item:{...item,accessible:false,readAt:"saved"},busy:false,onOpen(){throw Error("unauthorized");},onRead(){}});
 assert.equal(nodes(unavailable).filter(n=>n.type==="button").length,0);assert.match(text(unavailable),/不可访问/);
 const busy=NotificationCard({item,busy:true,onOpen(){},onRead(){}});assert.ok(nodes(busy).filter(n=>n.type==="button").every(n=>n.props.disabled));
 const other=render(NotificationCard({item:{...item,type:"viewed",title:"企业已查看"},busy:false,onOpen(){},onRead(){}}));assert.match(other,/企业已查看/);
});
test("empty candidate list distinguishes an applied filter and offers only real recovery actions",()=>{
 let cleared=0;const filtered=ApplicationEmptyState({filtered:true,onClear:()=>cleared++});
 assert.match(text(filtered),/没有符合筛选的投递/);nodes(filtered).find(n=>n.type==="button").props.onClick();assert.equal(cleared,1);
 const empty=ApplicationEmptyState({filtered:false,onClear(){throw Error("no filter");}});
 assert.equal(nodes(empty).filter(n=>n.type==="button").length,0);assert.match(text(empty),/暂无投递/);
 assert.match(render(empty),/href="\/jobs\/mine"/);assert.match(text(empty),/候选人确认授权后/);
});
test("the report title opens its snapshot and only the in-place version toggle remains", () => {
  let toggles = 0;
  const jobId = "11111111-1111-1111-1111-111111111111";
  const report = {
    id: "fixed-report", jobId, jobTitle: "岗位", candidateId: "candidate-a", candidateName: "小江",
    createdAt: "2026-10-29T12:00:00Z", summary: "原摘要", jobReportCount: 4,
  };
  const origin = new URLSearchParams({ q: "岗位", page: "2" }).toString();
  const tree = ReportHistoryCard({ report, origin, onToggle: () => toggles++ });
  const elements = nodes(tree);
  const historyButton = elements.find(node => node.type === "button" && text(node) === "版本历史 · 4 份");
  assert.equal(historyButton.props["aria-expanded"], false);
  assert.equal(historyButton.props["aria-controls"], "versions-fixed-report");
  historyButton.props.onClick();
  assert.equal(toggles, 1);
  const links = elements.filter(node => node.props?.href);
  assert.deepEqual(links.map(text), ["岗位"]);
  assert.match(render(tree), /<h2[^>]*><a\b[^>]*>岗位<\/a><\/h2>/);
  const url = new URL(links[0].props.href, "http://localhost");
  assert.equal(url.pathname, "/reports/fixed-report");
  assert.equal(url.searchParams.get("from"), origin + "&focus=report-card-title-fixed-report");
  assert.equal(url.hash, "");
  assert.ok(nodes(links[0]).slice(1).every(node => node.type !== "button" && !node.props?.href));
  const open = render(ReportHistoryCard({ report, origin, onToggle() {}, expanded: true }));
  assert.match(open, /aria-expanded="true".*收起历史/);
  assert.doesNotMatch(open, /版本对比|同岗位共/);
  assert.doesNotMatch(text(tree), /点击查看详情|最新报告/);
  const chevron = elements.find(node => node.type === "svg" && node.props.viewBox === "0 0 20 20");
  assert.equal(chevron.props["aria-hidden"], "true");
  assert.equal(chevron.props.focusable, "false");
  assert.doesNotMatch(text(tree), /查看报告|报告详情|原摘要/);
});

test("report rows align evidence states, keep history above the link and only tint the background on hover", () => {
  const css = parse(readFileSync(path.join(SRC, "components/ReportList.module.css"), "utf8"));
  const declarations = (scope, selector) => {
    const rules = scope.nodes.filter(node => node.type === "rule" && node.selectors.includes(selector));
    assert.ok(rules.length, `Missing ${selector}`);
    return new Map(rules.flatMap(rule => rule.nodes).filter(node => node.type === "decl").map(({ prop, value }) => [prop, value]));
  };
  const overlay = declarations(css, ".cardLink::after");
  assert.equal(declarations(css, ".card").get("position"), "relative");
  assert.equal(overlay.get("position"), "absolute");
  assert.equal(overlay.get("inset"), "0");
  assert.equal(overlay.get("z-index"), "1");
  for (const selector of [".sameJob"]) {
    assert.equal(declarations(css, selector).get("position"), "relative");
    assert.equal(declarations(css, selector).get("z-index"), "2");
  }

  assert.equal(declarations(css, ".card").get("grid-template-columns"), "subgrid");
  assert.equal(declarations(css, ".verdicts").get("grid-template-columns"), "subgrid");
  for (const [index, tone] of ["supported", "partial", "claimed", "gap", "unsupported"].entries()) {
    assert.equal(declarations(css, `.verdicts [data-tone="${tone}"]`).get("grid-column"), String(index + 1));
  }
  for (const selector of [".meta", ".verdicts"]) {
    assert.equal(declarations(css, selector).get("font-size"), ".9375rem");
  }
  assert.equal(declarations(css, ".chevron").get("pointer-events"), "none");
  const active = ".card:has(.cardLink:is(:hover, :focus-visible))";
  const card = declarations(css, active);
  assert.equal(card.get("background-color"), "var(--matched-row-hover)");
  assert.ok(!card.has("transform") && !card.has("box-shadow"));
  assert.equal(declarations(css, ".card").get("transition"), "background-color 180ms ease-out");
  assert.equal(declarations(css, ".card").get("border-radius"), "10px");
  assert.equal(declarations(css, ".cardLink:is(:hover, :focus-visible)").get("color"), "var(--matched-title-hover)");
  assert.equal(declarations(css, `${active} .chevron`).get("transform"), "translateX(3px)");

  const reduced = css.nodes.find(node => node.type === "atrule" && node.params === "(prefers-reduced-motion: reduce)");
  assert.ok(reduced);
  assert.equal(declarations(reduced, ".card").get("transition"), "none");
  assert.equal(declarations(reduced, `${active} .chevron`).get("transform"), "none");
});
