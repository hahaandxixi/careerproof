import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as session from "../src/lib/notification-session.ts";
import assert from "node:assert/strict";
import { unreadApplications, showsNotice, notificationGroups, notificationTopic, notificationHref, applicationAnchorId, clearApplicationAnchor, includeApplicationTarget } from "../src/lib/notification-session.ts";
test("notification destinations permit only authorized application pages", () => {
  const id = "b7095e9d-b1d7-4dc5-bb74-a9961eec999f";
  assert.ok(notificationHref(`/applications#application-${id}`));
  for (const round of ["0", "-1", "01", "", "2&foo=1", "2.5"]) {
    assert.ok(!notificationHref(`/recruitment?applicationId=${id}&round=${round}#score`));
    assert.ok(!notificationHref(`/jobs/${id}/applications?applicationId=${id}&round=${round}#technical-score`));
  }
  assert.ok(!notificationHref(`/recruitment?applicationId=${id}&round=2#schedule`));
  assert.ok(!notificationHref(`/jobs/${id}/applications?applicationId=${id}&round=2#technical-history`));
  assert.equal(notificationTopic({ accessible: true, type: "team_rate:2:1" }, true).action, "填写评分");
  assert.equal(notificationTopic({ accessible: false, type: "team_rate:2:1" }, true).action, "");
  for (const section of ["schedule", "score", "feedback", "archive"]) {
    assert.ok(notificationHref(`/recruitment?applicationId=${id}#${section}`));
  }
  for (const section of ["handoff", "score", "history"]) {
    assert.ok(notificationHref(`/jobs/${id}/applications?applicationId=${id}#technical-${section}`));
  }
  assert.equal(notificationHref(`/jobs/${id}/applications?applicationId=${id}#technical-score?next=evil`), false);
  assert.ok(notificationHref(`/jobs/${id}/applications#application-${id}`));
  for (const href of ["/", `/recruitment?requestId=${id}`, `/recruitment?requestId=${id}#schedule`, `/recruitment?applicationId=${id}`]) assert.ok(notificationHref(href));
  for (const href of [`/recruitment?applicationId=${id}&next=evil`, `/recruitment?requestId=${id}#evil`, "/recruitment?requestId=not-an-id", "https://evil.example", "//evil.example", `/reports/${id}`, "/applications", `/applications#application-${id}?redirect=https://evil.example`]) assert.equal(notificationHref(href), false);
});

test("notification target outside recent 100 is fetched with a scoped read", async()=>{
  const id="b7095e9d-b1d7-4dc5-bb74-a9961eec999f";
  assert.equal(applicationAnchorId(`#application-${id}`),id);
  assert.equal(applicationAnchorId(`#application-${id}?evil=1`),null);
  const items=Array.from({length:100},(_,i)=>({id:`recent-${i}`,jobId:"job"}));let calls=0;
  const result=await includeApplicationTarget(items,async requested=>{calls++;assert.equal(requested,id);return {id,jobId:"job"};},id,"job");
  assert.equal(calls,1);assert.equal(result.length,101);assert.equal(result[100].id,id);
  assert.equal(await includeApplicationTarget(result,()=>{throw new Error("unexpected duplicate read");},id,"job"),result);
});
test("revoked or wrong-job notification target cannot enter an authorized board", async()=>{
  const items=[{id:"authorized",jobId:"job"}];let unavailable=0;
  const dismissed=()=>{unavailable++;};
  assert.equal(await includeApplicationTarget(items,async()=>{throw {status:404};},"a","job",dismissed),items);
  assert.equal(await includeApplicationTarget(items,async()=>({id:"a",jobId:"other"}),"a","job",dismissed),items);
  assert.equal(await includeApplicationTarget(items,async()=>({id:"other",jobId:"job"}),"a","job",dismissed),items);
  assert.equal(unavailable,3);
  await assert.rejects(includeApplicationTarget(items,async()=>{throw new Error("network down");},"a","job",dismissed),/network down/);
  assert.equal(unavailable,3);
});

test("only the stale application anchor is removed without dropping query parameters",()=>{
  const id="b7095e9d-b1d7-4dc5-bb74-a9961eec999f";
  const previousLocation=globalThis.location, previousHistory=globalThis.history;
  const calls=[];
  try {
    globalThis.location={hash:`#application-${id}`,pathname:"/applications",search:"?page=2"};
    globalThis.history={state:{tab:1},replaceState:(...args)=>calls.push(args)};
    clearApplicationAnchor("other");
    assert.equal(calls.length,0);
    clearApplicationAnchor(id);
    assert.deepEqual(calls,[[{tab:1},"","/applications?page=2"]]);
  } finally {
    if(previousLocation===undefined)delete globalThis.location;else globalThis.location=previousLocation;
    if(previousHistory===undefined)delete globalThis.history;else globalThis.history=previousHistory;
  }
});

test("按业务分组，失效消息不提供跳转，组内保留时间顺序", () => {
  const items = ["replied", "team_needs_update:1", "scheduled:2", "submitted", "viewed", "team_completed:5"]
    .map((type, index) => ({ type, accessible: index !== 5 }));
  assert.deepEqual(notificationGroups(items, true).map(({ label, items }) => [label, items.map(i => i.type)]), [
    ["面试安排", ["team_needs_update:1", "scheduled:2"]], ["核验与转交", ["submitted"]],
    ["回复与结果", ["replied"]], ["投递动态", ["viewed"]], ["已失效", ["team_completed:5"]],
  ]);
  assert.equal(notificationTopic(items.at(-1), true).action, "");
  assert.equal(notificationGroups([items[3]], false)[0].label, "投递动态");
});

test("企业通知按事项标注，核对结果与反馈不指向约面动作", () => {
  const items = ["team_queued:1", "team_decision:3", "team_feedback:4", "team_completed:5"]
    .map(type => ({type, accessible: true}));
  assert.deepEqual(items.map(item => notificationTopic(item, true).action),
    ["查看约面", "核对结果", "查看反馈", "查看面试结果"]);
  assert.deepEqual(notificationGroups(items, true).map(group => [group.label, group.items.length]),
    [["面试安排", 1], ["回复与结果", 3]]);
});

test("企业只标记打开的一条。HR 跳到对应投递，技术待认领只打开该岗位队列", async () => {
  const jobId = "3408bb57-22e5-4e1b-9c71-449d57a40346";
  const applicationId = "3d0a9584-0bb0-464a-b83a-483872ca16c6";
  const item = {id: "one", accessible: true, jobId, type: "submitted", readAt: null};
  const calls = [];
  const api = href => ({
    async notificationTarget(id) { calls.push(["target", id]); return { href }; },
    async readNotification(id) { calls.push(["read", id]); },
  });
  for (const [event, href] of [
    ["submitted", "/"],
    ["submitted", `/recruitment?applicationId=${applicationId}`],
    ["team_decision:3", `/recruitment?applicationId=${applicationId}#feedback`],
    ["team_queued:4", `/recruitment?applicationId=${applicationId}#schedule`],
    ["team_rate:2:1", `/recruitment?applicationId=${applicationId}&round=2#score`],
    ["team_rate:2:2", `/jobs/${jobId}/applications?applicationId=${applicationId}&round=2#technical-score`],
    ["team_invited:5", `/jobs/${jobId}/applications?applicationId=${applicationId}#technical-score`],
  ]) {
    const expected = href === "/" ? `/jobs/${jobId}/applications#available` : href;
    const row = {...item, type: event};
    assert.equal(await session.openEnterpriseNotification(row, api(href), () => true), expected);
    assert.deepEqual(calls.splice(0), [["target", "one"], ["read", "one"]]);
    assert.equal(await session.openEnterpriseNotification({...row, readAt: "saved"}, api(href), () => true), expected);
    assert.deepEqual(calls.splice(0), [["target", "one"]]);
  }
});

test("撤权、切换身份或不合法目标不会触发已读或跳转", async () => {
  const jobId = "3408bb57-22e5-4e1b-9c71-449d57a40346";
  const item = {id: "one", accessible: true, jobId, type: "submitted", readAt: null};
  let active = true;
  const activeNow = () => active;
  const api = {async readNotification(){assert.fail("意外已读");}, async notificationTarget(){assert.fail("意外跳转");}};
  assert.equal(await session.openEnterpriseNotification({...item, accessible:false}, api, activeNow), undefined);
  assert.equal(await session.openEnterpriseNotification(item, api, () => false), undefined);
  for (const [row, href] of [
    [item, "https://example.com"], [item, `/applications#application-${jobId}`],
    [{...item, jobId:"../other"}, "/"], [{...item, type:"team_decision:1"}, "/"],
  ]) {
    await assert.rejects(session.openEnterpriseNotification(row, {...api, async notificationTarget(){return {href};}}, activeNow), /目的地无效/);
  }
  assert.equal(await session.openEnterpriseNotification(item, {...api, async notificationTarget(){active = false; return {href:"/"};}}, activeNow), undefined);
});

test("student dots resolve exact submissions across pages without reading anything", async () => {
  const old = "adadc1de-4da7-41cd-9d2b-ee604ee9c794";
  const active = "57e69dcf-8c9c-4ebe-9ef7-20538d7055cd";
  const prior = { id: old, jobId: "job", events: [{type: "withdrawn"}] };
  const item = { id: active, jobId: "job", events: [{type: "scheduled:7"}], finalResult: {kind: "passed"} };
  const notice = (id, type, fields) => ({ id, jobId: "job", type, accessible: true, readAt: null, ...fields });
  const pages = [
    [notice("ignored", "scheduled:7", { readAt: "already" }), notice("hidden", "final_result", {accessible:false}),
      notice("expired", "scheduled:7"), notice("alien", "scheduled:7"), notice("result", "final_result")],
    [notice("invite", "scheduled:7"), notice("withdraw", "withdrawn")],
  ];
  const targets = [];
  const unread = await unreadApplications([prior, item], {
    async notifications(page, unreadOnly, size) {
      assert.equal(unreadOnly,true);assert.equal(size,50);
      return {page, items:pages[page - 1], pageSize:5, total:7};
    },
    async notificationTarget(id) {
      targets.push(id);
      if (id === "expired") throw Object.assign(new Error(), {status:404});
      if (id === "alien") return {href:"/jobs/"+old+"/applications#application-"+active};
      return {href:"/applications#application-"+(id==="withdraw" ? old : active)};
    },
  }, () => true);
  assert.deepEqual(targets,["expired","alien","result","withdraw"]);
  assert.equal(unread.get(active).id,"result");
  assert.equal(unread.get(old).id,"withdraw");
  assert.equal(showsNotice(prior,unread.get(active)),false);
  assert.equal(showsNotice(item,notice("future","scheduled:8")),false);
  assert.equal(showsNotice(item,notice("wrong job","scheduled:7",{jobId:"different"})),false);
});

test("loading unread messages stops on a stale page and propagates network failures", async () => {
  const rows = [{id:"submission",jobId:"job",events:[{type:"viewed"}]}];
  let active = true;
  const api = {
    async notifications() { return {page:1, total:2, pageSize:1, items:[{id:"msg",type:"viewed",jobId:"job",accessible:true}]}; },
    async notificationTarget() { active = false; return {href:"/"}; },
  };
  assert.equal((await unreadApplications(rows,api,()=>active)).size,0);
  await assert.rejects(unreadApplications(rows,{...api, async notificationTarget(){throw new Error("network");}},()=>true),/network/);
});

test("explicit row opens consume one notice only and never confirm an invitation", async () => {
  const require = createRequire(import.meta.url);
  const { code } = require("sucrase").transform(
    readFileSync(new URL("../src/components/ApplicationUnread.tsx", import.meta.url), "utf8"),
    { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true },
  );
  const id = "d381c8aa-b2d2-44a0-96bb-07943b34c733";
  const item = {id, jobId:"job", events:[{type:"scheduled:2"},{type:"submitted"}], appointments:[{status:"pending"}]};
  const notices = item.events.map(({type}, index) => ({id:String(index), type, jobId:"job",accessible:true}));
  const calls = [];
  const effects = [], state = [];
  const dependencies = {
    "react/jsx-runtime": require("react/jsx-runtime"),
    react: {
      useCallback: fn => fn, useRef: value => ({current:value}), useEffect: fn => effects.push(fn),
      useState: value => { const index = state.push(value)-1; return [value, next => { state[index]=next; }]; },
    },
    "@/lib/api/client": { api: {
      async notifications(){ return {page:1,pageSize:50,total:notices.length,items:notices}; },
      async notificationTarget(){ return {href:"/applications#application-"+id}; },
      async readNotification(key) { calls.push(key); if (calls.length === 1) throw new Error("offline"); notices.shift(); },
    } },
    "@/lib/notification-session": session,
  };
  const mod = {exports:{}};
  new Function("require","module","exports",code)(key=>dependencies[key],mod,mod.exports);
  const oldWindow = globalThis.window, oldDocument = globalThis.document;
  globalThis.window = new EventTarget();
  globalThis.document = {visibilityState:"visible"};
  let changes = 0;
  window.addEventListener("notifications-changed", () => ++changes);
  const tick = () => new Promise(resolve => setImmediate(resolve));
  try {
    const {openUnread} = mod.exports.useApplicationUnread([item]);
    const unmount = effects[0]();
    await tick();
    assert.deepEqual(calls,[]);
    assert.equal(state[0].get(id).id,"0");
    await openUnread({...item, id:"other"});
    await openUnread({...item, events:[]});
    assert.deepEqual(calls,[]);
    await openUnread(item);
    assert.equal(changes,0);
    assert.match(state[1], /重新打开/);
    assert.equal(state[0].get(id).id,"0");
    await Promise.all([openUnread(item),openUnread(item)]);
    await tick();
    assert.equal(changes,1);
    assert.deepEqual(calls,["0","0"]);
    assert.equal(state[0].get(id).id,"1");
    assert.equal(item.appointments[0].status,"pending");
    unmount();
    await openUnread(item);
    assert.equal(calls.length,2);
  } finally {
    globalThis.window = oldWindow;
    globalThis.document = oldDocument;
  }
});
