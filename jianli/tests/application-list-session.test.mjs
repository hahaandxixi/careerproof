import test from "node:test";
import assert from "node:assert/strict";
import { createApplicationListSession } from "../src/lib/application-list-session.ts";
function deferred() { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return {promise, resolve, reject}; }
function setup(overrides={}) {
  const snapshots=[];
  const session=createApplicationListSession({list:async()=>[{id:"a",replyText:"private reply"}],withdraw:async()=>({}),errorMessage:e=>e.message,...overrides}, state=>snapshots.push(state));
  session.activate(); return {session,state:()=>snapshots.at(-1)};
}
test("student list errors clear prior reply and do not masquerade as empty success",async()=>{
  let failed=false; const h=setup({list:async()=>{if(failed)throw new Error("connection failed");return [{id:"a",replyText:"private reply"}];}});
  await h.session.refresh(); failed=true; const refreshing=h.session.refresh(); assert.deepEqual(h.state().items,[]); assert.equal(h.state().loading,true);
  await refreshing; assert.deepEqual(h.state().items,[]); assert.equal(h.state().error,"connection failed");
});
test("hidden, disposed and replaced student requests cannot restore old replies",async()=>{
  for(const action of ["clear","dispose"]){ const read=deferred();let delayed=true;const h=setup({list:()=>delayed?read.promise:Promise.resolve([])});
    const loading=h.session.refresh();h.session[action]();h.session.activate();delayed=false;await h.session.refresh();const current=h.state();
    read.resolve([{id:"a",replyText:"stale private reply"}]);await loading;assert.equal(h.state(),current);assert.deepEqual(h.state().items,[]);
  }
});
test("withdrawal is single-flight and a late result cannot restore a hidden page",async()=>{
  const mutation=deferred();let calls=0,listCalls=0;
  const h=setup({withdraw:()=>{calls++;return mutation.promise;},list:async()=>{listCalls++;return [{id:"a"}];}});
  const first=h.session.withdraw("a");await h.session.withdraw("a");assert.equal(calls,1);h.session.clear();mutation.resolve({});await first;
  assert.equal(listCalls,0);assert.deepEqual(h.state().items,[]);
});
test("withdrawal success rereads current status rather than fabricating a state",async()=>{
  const h=setup({list:async()=>[{id:"a",status:"withdrawn"}]});await h.session.withdraw("a");assert.equal(h.state().items[0].status,"withdrawn");assert.equal(h.state().error,"");
});

test("focus refresh during withdrawal waits for committed status",async()=>{
  const mutation=deferred();let committed=false,reads=0;
  const h=setup({withdraw:async()=>{await mutation.promise;committed=true;},list:async()=>{reads++;assert.equal(committed,true);return [{id:"a",status:"withdrawn"}];}});
  const withdrawing=h.session.withdraw("a");await h.session.refresh();assert.equal(reads,0);mutation.resolve({});await withdrawing;
  assert.equal(h.state().items[0].status,"withdrawn");assert.equal(h.state().error,"");
});

test("a newer search wins when the previous list read completes last", async () => {
  const previous = deferred();
  let query = "";
  const h = setup({ list: () => query ? Promise.resolve([{ id: query }]) : previous.promise });
  const pending = h.session.refresh();
  query = "SQL";
  await h.session.refresh();
  previous.resolve([{ id: "old" }]);
  await pending;
  assert.deepEqual(h.state().items, [{ id: "SQL" }]);
});

test("a clamped page from the previous filter cannot replace the new filter's page", async () => {
  const previous = deferred();
  let query = "old";
  const h = setup({ list: () => query === "old" ? previous.promise : Promise.resolve({
    items: [{ id: "new" }], total: 21, page: 2, pageSize: 20,
  }) });
  const stale = h.session.refresh();
  query = "new";
  await h.session.refresh();
  const latest = h.state();
  previous.resolve({ items: [{ id: "old" }], total: 20, page: 1, pageSize: 20 });
  await stale;
  assert.equal(h.state(), latest);
  assert.deepEqual(latest.items, [{ id: "new" }]);
  assert.equal(latest.pagination.page, 2);
});

test("changed search during withdrawal waits for that one mutation and reads the latest query", async () => {
  const pending = deferred();
  let query = "", writes = 0;
  const reads = [];
  const h = setup({
    list: async () => { reads.push(query); return [{ id: query }]; },
    withdraw: () => { writes++; return pending.promise; },
  });
  const withdrawing = h.session.withdraw("existing");
  for (const next of ["SQL", "Python"]) {
    query = next;
    await h.session.refresh();
  }
  assert.deepEqual(reads, []);
  assert.equal(writes, 1);
  pending.resolve();
  await withdrawing;
  assert.ok(reads.length > 0 && reads.every(q => q === "Python"));
  assert.deepEqual(h.state().items, [{ id: "Python" }]);
  assert.equal(writes, 1);
});
