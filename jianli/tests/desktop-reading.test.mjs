import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
const require=createRequire(import.meta.url),React=require("react"),{transform}=require("sucrase");
function load(file,modules){const mod={exports:{}};new Function("require","module","exports",transform(readFileSync(new URL(`../src/components/${file}.tsx`,import.meta.url),"utf8"),{transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code)(id=>{assert.ok(id in modules,id);return modules[id];},mod,mod.exports);return mod.exports.default;}
const nodes=n=>!n||typeof n!=="object"?[]:[n,...React.Children.toArray(n.props?.children).flatMap(nodes)];
const text=n=>typeof n==="string"||typeof n==="number"?String(n):React.Children.toArray(n?.props?.children).map(text).join("");
test("empty first page has no controls; an out-of-range empty page retains its recovery",()=>{
 const Pagination=load("ListPagination",{"react/jsx-runtime":require("react/jsx-runtime"),"@/lib/list-pagination.js":{pageBounds:v=>({previous:v.page>1,next:false}),paginationSummary:()=>"分页"}});
 assert.equal(Pagination({value:{total:0,page:1,pageSize:20},onPage(){}}),null);
 let page;const tree=Pagination({value:{total:0,page:3,pageSize:20},onPage:n=>page=n});nodes(tree).find(n=>n.type==="button").props.onClick();assert.equal(page,2);
});
test("a single page keeps its count without disabled navigation",()=>{
 const Pagination=load("ListPagination",{"react/jsx-runtime":require("react/jsx-runtime"),"@/lib/list-pagination.js":{pageBounds:()=>({previous:false,next:false}),paginationSummary:()=>"分页"}});
 const tree=Pagination({value:{total:4,page:1,pageSize:20},label:"候选人分页",onPage(){throw Error("no page action");}});
 assert.equal(nodes(tree).filter(n=>n.type==="button").length,0);
 assert.equal(text(tree),"共 4 条");assert.equal(tree.props["aria-label"],"候选人分页");
});
test("wrapping and expanded reading preserve physical line numbers and copying returns only original bytes",async()=>{
 const cells=[];let cursor=0;const hooks={useState(value){const i=cursor++;if(!(i in cells))cells[i]=value;return[cells[i],v=>{cells[i]=typeof v==="function"?v(cells[i]):v;}];},useRef(value){const i=cursor++;return cells[i]??={current:value};},useEffect(){},useLayoutEffect(run){layoutEffects.push(run);}};
 const layoutEffects=[];
 const Snippet=load("EvidenceSnippet",{react:hooks,"react/jsx-runtime":require("react/jsx-runtime"),"@/lib/source-label":{sourceLabel:e=>e.filePath}});
 const evidence={filePath:"app.py",lineStart:20,lineEnd:21,snippet:"    "+"long_identifier".repeat(40)+"\n\treturn 1",contextComplete:true,contextNote:"完整原文"};const original=JSON.stringify(evidence);
 const codeElement={};const opened=[];
 const onExpand=code=>opened.push(code);
 const render=()=>{
  cursor=0;
  const result=Snippet({evidence,onExpand});
  nodes(result).find(n=>n.type==="pre").props.ref.current=codeElement;
  for(const run of layoutEffects.splice(0))run();
  return result;
 };
 let tree=render();assert.deepEqual(opened,[]);
 assert.equal(nodes(tree).find(n=>n.type==="button"&&text(n)==="展开阅读"),undefined);
 cells[3]=true;tree=render();const button=label=>nodes(tree).find(n=>n.type==="button"&&text(n).startsWith(label));
 assert.match(nodes(tree).find(n=>n.type==="pre").props.className,/max-h-80/);
 const wrapModes=()=>nodes(tree).filter(n=>n.props?.["data-wrap"]).map(n=>n.props["data-wrap"]);
 assert.equal(text(button("换行")),"换行：关");
 assert.equal(button("换行").props["aria-pressed"],false);
 assert.deepEqual(wrapModes(),["off","off"]);
 button("换行").props.onClick();tree=render();
 assert.equal(text(button("换行")),"换行：开");
 assert.equal(button("换行").props["aria-pressed"],true);
 assert.deepEqual(wrapModes(),["on","on"]);
 button("换行").props.onClick();tree=render();
 assert.deepEqual(wrapModes(),["off","off"]);
 button("展开阅读").props.onClick();tree=render();assert.ok(!nodes(tree).find(n=>n.type==="pre").props.className.includes("max-h-80"));assert.deepEqual(opened,[codeElement]);
 let focus=0;button("收起阅读").props.ref.current={focus(){focus++;}};button("收起并返回引用").props.onClick();tree=render();assert.equal(focus,1);assert.deepEqual(opened,[codeElement]);
 const old=Object.getOwnPropertyDescriptor(globalThis,"navigator");let copied;
 try{Object.defineProperty(globalThis,"navigator",{configurable:true,value:{clipboard:{writeText:async value=>{copied=value;}}}});await button("复制原文").props.onClick();assert.equal(copied,evidence.snippet);}finally{if(old)Object.defineProperty(globalThis,"navigator",old);else delete globalThis.navigator;}
 const pre=nodes(tree).find(n=>n.type==="pre");assert.match(text(pre),/20/);assert.match(text(pre),/21/);assert.equal(JSON.stringify(evidence),original);assert.doesNotMatch(text(tree),/内容已截断/);
 assert.equal(pre.props.tabIndex,0);
 cells.length=0;cursor=0;
 const prose=Snippet({evidence:{...evidence,filePath:"notes/README.md"}});
 assert.equal(nodes(prose).find(n=>n.type==="button"&&text(n).startsWith("换行")).props["aria-pressed"],false);
 assert.match(text(nodes(prose).find(n=>n.type==="pre")),/20/);

 cells.length=0;cursor=0;
 const lines=["def test_a():","    assert True == 23","# comment only","plain_identifier"];
 const mixed=Snippet({evidence:{filePath:"sample.py",lineStart:3,lineEnd:6,snippet:lines.join("\n")}});
 const hasClass=(node,name)=>node.props?.className?.split(" ").includes(name);
 const rows=nodes(mixed).filter(node=>hasClass(node,"evidence-code-line"));
 assert.equal(rows.length,lines.length);
 for (const [index,row] of rows.slice(0,-1).entries()) {
   const plain=nodes(row).find(node=>hasClass(node,"sr-only"));
   const colored=nodes(row).find(node=>hasClass(node,"evidence-code-text"));
   assert.equal(text(plain),lines[index]);
   assert.equal(plain.props["aria-hidden"],undefined);
   assert.ok(hasClass(plain,"select-none"));
   assert.equal(text(colored),lines[index]);
   assert.equal(colored.props["aria-hidden"],"true");
   assert.ok(!hasClass(colored,"select-none"));
 }
 const plainRow=rows.at(-1);
 assert.ok(nodes(plainRow).every(node=>!hasClass(node,"sr-only")));
 const plainText=nodes(plainRow).find(node=>hasClass(node,"evidence-code-text"));
 assert.equal(plainText.props["aria-hidden"],undefined);
 assert.equal(plainText.props["data-wrap"],"off");
 assert.equal(text(plainText),lines.at(-1));
});
