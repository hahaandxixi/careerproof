import { test } from "node:test";
import assert from "node:assert/strict";
import { api, ApiError, errorMessage, request } from "../src/lib/api/client.ts";

const envelope = (data, status = 200, message = "success") => new Response(JSON.stringify({ code: status === 200 ? 0 : status, message, data, requestId: "test-request" }), { status, headers: { "Content-Type": "application/json" } });

test("account changes clear cached lists and bar stale reads from repopulating the new account", async t => {
  const { api, setApiSessionUser, bindApiSession } = await import("../src/lib/api/client.ts?account-cache");
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const operations = [api.listResumes, api.listProjects, api.listReports];
  const calls = [];
  let currentAccount = "A";
  let finishOldRead;
  globalThis.fetch = async (url, { signal }) => {
    calls.push([currentAccount, url]);
    if (currentAccount === "A" && url.includes("includeArchived=true")) {
      return new Promise(resolve => { finishOldRead = () => {
        assert.equal(signal.aborted, true);
        resolve(envelope("A"));
      }; });
    }
    return envelope(currentAccount);
  };

  setApiSessionUser("A");
  const { assertCurrent: assertOriginal } = bindApiSession("A", "student");
  assert.deepEqual(await Promise.all(operations.map(list => list())), ["A", "A", "A"]);
  assert.deepEqual(await Promise.all(operations.map(list => list())), ["A", "A", "A"]);
  assert.equal(calls.length, 3, "same-account reads use their own list cache");
  const stale = api.listResumes(true);
  currentAccount = "B";
  setApiSessionUser("B");
  assert.throws(assertOriginal, { status: 409 });
  assert.deepEqual(await Promise.all(operations.map(list => list())), ["B", "B", "B"]);
  assert.equal(await api.listResumes(true), "B");
  const rejection = assert.rejects(stale, { status: 409 });
  finishOldRead();
  await rejection;
  assert.equal(await api.listResumes(true), "B");

  currentAccount = null;
  setApiSessionUser(null);
  assert.equal(await api.listProjects(), null);
  await assert.rejects(api.createProject({ name: "sample", description: "" }), { status: 401 });
  setApiSessionUser("A");
  assert.throws(assertOriginal, { status: 409 }, "returning to A does not revive the previous import");
});

test("a pending 401 cannot replay its write after an account switch during refresh", async t => {
  const { api, setApiSessionUser } = await import("../src/lib/api/client.ts?write-account-switch");
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let announceRefresh, finishRefresh;
  const refreshing = new Promise(resolve => { announceRefresh = resolve; });
  let writes = 0;
  setApiSessionUser("A");
  globalThis.fetch = async (url, { method }) => {
    if (url.endsWith("/auth/refresh")) {
      return new Promise(resolve => { finishRefresh = resolve; announceRefresh(); });
    }
    assert.ok(url.endsWith("/projects"));
    assert.equal(method, "POST");
    writes++;
    return envelope(null, 401);
  };
  const pending = api.createProject({ name: "sample", description: "" });
  const rejection = assert.rejects(pending, { status: 409 });
  await refreshing;
  setApiSessionUser("B");
  finishRefresh(envelope({}));
  await rejection;
  assert.equal(writes, 1);
});

test("public discovery can finish loading while the account is first confirmed", async t => {
  const { api, setApiSessionUser } = await import("../src/lib/api/client.ts?public-account-load");
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let finish;
  globalThis.fetch = () => new Promise(resolve => { finish = resolve; });
  const jobs = api.listJobs();
  setApiSessionUser("student");
  finish(envelope({ items: [{ id: "public-job" }] }));
  assert.deepEqual(await jobs, { items: [{ id: "public-job" }] });
});

test("401 retry verifies the cookie user before replaying an account-bound write", async t => {
  const { api, setApiSessionUser } = await import("../src/lib/api/client.ts?write-cookie-check");
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let cookieUser = "A";
  let writes = 0;
  globalThis.fetch = async url => {
    if (url.endsWith("/auth/refresh")) return envelope({});
    if (url.endsWith("/users/me")) return envelope({ id: cookieUser });
    assert.ok(url.endsWith("/projects"));
    return ++writes === 2 ? envelope({ id: "project" }) : envelope(null, 401);
  };
  setApiSessionUser("A");
  assert.deepEqual(await api.createProject({ name: "same user", description: "" }), { id: "project" });
  cookieUser = "B";
  await assert.rejects(api.createProject({ name: "changed user", description: "" }), { status: 409 });
  assert.equal(writes, 3);
});

test("an account change after refresh confirmation still prevents replaying a write", async t => {
  const { api, setApiSessionUser } = await import("../src/lib/api/client.ts?post-refresh-cookie-check");
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  let reads = 0, writes = 0;
  globalThis.fetch = async url => {
    if (url.endsWith("/auth/refresh")) return envelope({});
    if (url.endsWith("/users/me")) return envelope({ id: ++reads === 1 ? "A" : "B" });
    assert.ok(url.endsWith("/projects"));
    writes++;
    return envelope(null, 401);
  };
  setApiSessionUser("A");
  await assert.rejects(api.createProject({ name: "original write", description: "" }), {
    status: 409, message: "登录账号已切换，请刷新页面后重试",
  });
  assert.equal(reads, 2);
  assert.equal(writes, 1);
});

test("direct submission sends the exact confirmation manifest",async()=>{
 const original=globalThis.fetch;const calls=[];
 globalThis.fetch=async(url,init)=>{assert.ok(url.endsWith('/applications/resume'));calls.push(JSON.parse(init.body));return envelope({id:'a'});};
 try{
  await api.submitResume("job",["r"],"resume",[],false);
  await api.submitResume("job",["r"],"resume",["project-v2"],false);
  assert.deepEqual(calls.map(row=>row.confirmedMaterialIds),[["resume"],["resume","project-v2"]]);
 }finally{globalThis.fetch=original;}
});

test("application creation transmits the viewed review revision and consent in one request",async()=>{
 const original=globalThis.fetch;let calls=0;
 globalThis.fetch=async(url,init)=>{calls++;assert.ok(url.endsWith('/applications'));assert.equal(init.method,'POST');assert.deepEqual(JSON.parse(init.body),{reportId:'r',shareConsent:true,includeHr:true,expectedReviewRevision:7,confirmedMaterialIds:["rv","p1"]});return envelope({id:'a'});};
 try{assert.deepEqual(await api.createApplication('r',7,{confirmedMaterialIds:['rv','p1']}),{id:'a'});assert.equal(calls,1);}finally{globalThis.fetch=original;}
});

test("technical recommendations send a confirmed JSON request for the viewed version", async () => {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (path, init) => {
    requests.push([path, init.method, new Headers(init.headers).get("content-type"), JSON.parse(init.body)]);
    return envelope({ id: "a", reviewDecision: JSON.parse(init.body).kind });
  };
  try {
    for (const kind of ["closed_without_interview", "passed", "declined"]) {
      const result = await api.submitReviewDecision("a", 4, kind);
      assert.equal(result.reviewDecision, kind);
      assert.deepEqual(requests.at(-1), [
        "/backend/api/v1/applications/a/review-decision", "POST", "application/json",
        { version: 4, kind, confirmed: true },
      ]);
    }
    assert.equal(requests.length, 3);
  } finally {
    globalThis.fetch = original;
  }
});

test('a stale selection cannot silently become full consent', () => {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls++; return envelope({id:'a'}); };
  try {
    assert.throws(() => api.createApplication('r', 7, ['project-only']), /重新核对完整报告授权/);
    assert.equal(calls, 0);
  } finally { globalThis.fetch = original; }
});

test("authorized resume download preserves binary bytes and filename after session refresh", async()=>{
  const original=globalThis.fetch;let calls=0;
  globalThis.fetch=async(url,init)=>{
    assert.equal(init.credentials,"include");
    if(url.endsWith("/auth/refresh"))return envelope({});
    assert.equal(init.method,"POST");calls++;
    return calls===1?envelope(null,401):new Response(new Uint8Array([0,255,13,10]),{headers:{"Content-Disposition":"attachment; filename*=UTF-8''%E7%AE%80%E5%8E%86.pdf","Content-Type":"application/pdf"}});
  };
  try{const result=await api.downloadApplicationResume("synthetic");assert.equal(result.filename,"简历.pdf");assert.deepEqual([...new Uint8Array(await result.blob.arrayBuffer())],[0,255,13,10]);assert.equal(calls,2);}finally{globalThis.fetch=original;}
});

test("authorized resume download sanitizes a historical filename and preserves its bytes", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const filename = encodeURIComponent("演示学生（合成演示）.pdf");
  globalThis.fetch = async () => new Response(new Uint8Array([0, 255, 13, 10]), {
    headers: { "Content-Disposition": `attachment; filename*=UTF-8''${filename}` },
  });
  const result = await api.downloadApplicationResume("synthetic");
  assert.equal(result.filename, "林知远.pdf");
  assert.deepEqual([...new Uint8Array(await result.blob.arrayBuffer())], [0, 255, 13, 10]);
});

test("refresh server failure is not classified as an expired session", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async url => url.endsWith("/auth/refresh") ? envelope(null, 503, "服务暂不可用") : envelope(null, 401);
  try { await assert.rejects(api.getMe(), error => error instanceof ApiError && error.status === 503); }
  finally { globalThis.fetch = original; }
});

test("definitive refresh rejection remains an authentication error", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => envelope(null, 401, "请重新登录");
  try { await assert.rejects(api.getMe(), error => error instanceof ApiError && error.status === 401); }
  finally { globalThis.fetch = original; }
});

test("concurrent protected reads share one refresh and retry with cookies", async () => {
  const original = globalThis.fetch;
  let refreshed = false;
  let refreshCount = 0;
  globalThis.fetch = async (url, init) => {
    assert.equal(init.credentials, "include");
    if (url.endsWith("/auth/refresh")) { refreshCount++; await new Promise(resolve => setTimeout(resolve, 10)); refreshed = true; return envelope({}); }
    return refreshed ? envelope({ id: "current-user" }) : envelope(null, 401);
  };
  try {
    const users = await Promise.all([api.getMe(), api.getMe()]);
    assert.equal(refreshCount, 1);
    assert.deepEqual(users.map(user => user.id), ["current-user", "current-user"]);
  } finally { globalThis.fetch = original; }
});

test("recently consumed refresh is recoverable, never a forced logout", async () => {
  const original = globalThis.fetch;
  let rotations = 0;
  globalThis.fetch = async url => {
    if (url.endsWith("/auth/refresh")) {
      rotations++;
      return new Response(JSON.stringify({ code: 4015, message: "settling", data: null }), { status: 401 });
    }
    return envelope(null, 401);
  };
  try {
    await assert.rejects(api.getMe(), error => error instanceof ApiError && error.status === 409 && error.code === 4015);
    assert.equal(rotations, 1);
  } finally { globalThis.fetch = original; }
});

test("refresh rejection recovers a cookie already renewed by another tab", async () => {
  const original = globalThis.fetch;
  let renewed = false, rotations = 0;
  globalThis.fetch = async url => {
    if (url.endsWith("/auth/refresh")) { rotations++; return envelope(null, 401); }
    if (url.endsWith("/users/me")) { renewed = true; return envelope({ id: "peer-user" }); }
    return renewed ? envelope({ saved: true }) : envelope(null, 401);
  };
  try {
    assert.deepEqual(await request("/synthetic-protected"), { saved: true });
    assert.equal(rotations, 1);
  } finally { globalThis.fetch = original; }
});

test("lost rotation response and a subsequent stale-token retry stay recoverable", async () => {
  const original = globalThis.fetch;
  let rotations = 0;
  globalThis.fetch = async url => {
    if (url.endsWith("/auth/refresh")) {
      if (++rotations === 1) throw new TypeError("synthetic response lost after commit");
      return new Response(JSON.stringify({ code: 4015, message: "settling", data: null }), { status: 401 });
    }
    return envelope(null, 401);
  };
  try {
    await assert.rejects(api.getMe(), error => !(error instanceof ApiError) && error.message.includes("确认会话"));
    await assert.rejects(api.getMe(), error => error instanceof ApiError && error.status === 409);
    assert.equal(rotations, 2);
  } finally { globalThis.fetch = original; }
});

test("two independent client realms share a lock and rotate only once", async () => {
  const originalFetch = globalThis.fetch;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  let queue = Promise.resolve(), renewed = false, rotations = 0, locks = 0;
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { locks: {
    request(name, callback) {
      assert.equal(name, "careerproof-refresh"); locks++;
      const result = queue.then(callback);
      queue = result.catch(() => {});
      return result;
    },
  } } });
  globalThis.fetch = async url => {
    if (url.endsWith("/auth/refresh")) { rotations++; renewed = true; return envelope({}); }
    return renewed ? envelope({ id: "shared-cookie-user" }) : envelope(null, 401);
  };
  try {
    const [first, second] = await Promise.all([
      import("../src/lib/api/client.ts?refresh-tab=first"),
      import("../src/lib/api/client.ts?refresh-tab=second"),
    ]);
    const users = await Promise.all([first.api.getMe(), second.api.getMe()]);
    assert.deepEqual(users.map(u => u.id), ["shared-cookie-user", "shared-cookie-user"]);
    assert.equal(locks, 2);
    assert.equal(rotations, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
  }
});

test("network failures remain connection errors rather than 401", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => { throw new TypeError("Failed to fetch"); };
  try { await assert.rejects(api.getMe(), error => !(error instanceof ApiError) && error.message.includes("无法连接服务")); }
  finally { globalThis.fetch = original; }
});

test("failed refresh network call also stays a connection error", async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async url => { if (url.endsWith("/auth/refresh")) throw new TypeError("offline"); return envelope(null, 401); };
  try { await assert.rejects(api.getMe(), error => !(error instanceof ApiError) && error.message.includes("确认会话")); }
  finally { globalThis.fetch = original; }
});

test("authenticated retry preserves the exact multipart upload and request key", async () => {
  const original = globalThis.fetch;
  const form = new FormData(); form.append("file", new File(["project"], "sample.txt")); form.append("requestId", "same-logical-upload");
  let posts = 0;
  globalThis.fetch = async (url, init) => {
    if (url.endsWith("/auth/refresh")) return envelope({});
    assert.equal(init.body, form); assert.equal(init.body.get("requestId"), "same-logical-upload");
    return ++posts === 1 ? envelope(null, 401) : envelope({ versionId: "version-1" });
  };
  try { assert.deepEqual(await request("/projects/project-1/versions", { method: "POST", body: form }), { versionId: "version-1" }); assert.equal(posts, 2); }
  finally { globalThis.fetch = original; }
});

test("validation details become an actionable field message", () => {
  const error = new ApiError(
    "请求参数校验失败",
    422,
    4220,
    "validation-request",
    [{ loc: ["body", "email"], msg: "invalid address", type: "value_error" }],
  );
  assert.match(errorMessage(error), /邮箱格式不正确/);
  assert.doesNotMatch(errorMessage(error), /validation-request/);
  assert.equal(error.requestId, "validation-request");
});

test("visual generation and review send JSON content types and keep consent separate", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    assert.equal(new Headers(init.headers).get("Content-Type"), "application/json");
    calls.push({ url, method: init.method, body: JSON.parse(init.body) });
    return envelope({ id: "observation" });
  };
  try {
    await api.observeImage("owned-version");
    await api.reviewVisual("observation", "pending", "仅核对描述");
    assert.deepEqual(calls.map(call => [call.method, call.body]), [
      ["POST", { externalImageConsent: true }],
      ["PATCH", { status: "pending", note: "仅核对描述" }],
    ]);
    assert.ok(calls[0].url.endsWith("/project-versions/owned-version/visual-review"));
    assert.ok(calls[1].url.endsWith("/visual-reviews/observation"));
  } finally { globalThis.fetch = original; }
});

test("enterprise verification sends separate consent and reads only the application-scoped saved task", async () => {
  const original = globalThis.fetch;
  const calls = [], controller = new AbortController();
  globalThis.fetch = async (url, init) => {
    assert.equal(init.credentials, "include"); assert.equal(init.cache, "no-store");
    assert.equal(init.signal, controller.signal);
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    return envelope({ taskId: "verification-1", status: "pending" }, init.method === "POST" ? 202 : 200);
  };
  try {
    await api.createApplicationVerification("application-1", controller.signal);
    await api.applicationVerification("application-1", undefined, controller.signal);
    await api.applicationVerification("application-1", "verification-1", controller.signal);
    assert.deepEqual(calls.map(call => call.url), [
      "/backend/api/v1/applications/application-1/verification",
      "/backend/api/v1/applications/application-1/verification",
      "/backend/api/v1/applications/application-1/verification/verification-1",
    ]);
    assert.deepEqual(calls[0].body, { externalAiConsent: true });
    assert.ok(calls.slice(1).every(call => call.body === undefined && call.method !== "POST"));
  } finally { globalThis.fetch = original; }
});

test("growth task reads and version association do not grant model consent or replace an application", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    return envelope({ id: "growth-1" });
  };
  try {
    await api.growthTask("growth-1");
    await api.growthMaterials("growth-1", { resumeVersionId: "resume-v1", projectVersionIds: ["project-v2"] });
    await api.analyzeGrowth("growth-1", false);
    const saved = { targetJobId: "target-2", resumeVersionId: "resume-v1", projectVersionIds: ["project-v2"] };
    await api.analyzeGrowth("growth-1", saved);
    assert.deepEqual(calls[1].body, { resumeVersionId: "resume-v1", projectVersionIds: ["project-v2"] });
    assert.deepEqual(calls[2].body, { externalAiConsent: false });
    assert.deepEqual(calls[3].body, { externalAiConsent: true, expectedSelection: saved });
    assert.equal(calls[0].body, undefined);
    assert.ok(calls.every(call => call.url.includes("/growth-tasks/growth-1") && !call.url.includes("applications")));
  } finally { globalThis.fetch = original; }
});

test("successful application events refresh notification count; failed requests do not",async()=>{
  const oldFetch=globalThis.fetch,oldWindow=globalThis.window;let changed=0;const urls=[];
  globalThis.window={dispatchEvent(event){assert.equal(event.type,"notifications-changed");changed++;}};
  globalThis.fetch=async(url,init)=>{urls.push([url,init.method??"GET"]);return envelope({id:"a"});};
  try {
    await api.withdrawApplication("a");assert.equal(changed,1);
    await api.applicationDetail("a");await api.existingGrowthTask("report","requirement");assert.equal(changed,1);
    assert.deepEqual(urls.slice(1),[["/backend/api/v1/applications/a?scope=product","GET"],["/backend/api/v1/match-reports/report/growth-tasks/requirement","GET"]]);
    globalThis.fetch=async()=>envelope(null,503,"failure");await assert.rejects(api.withdrawApplication("a"));assert.equal(changed,1);
  }finally{globalThis.fetch=oldFetch;if(oldWindow===undefined)delete globalThis.window;else globalThis.window=oldWindow;}
});

test("enterprise reply context is an owned report read with no model consent", async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body });
    return envelope(null);
  };
  try {
    assert.equal(await api.enterpriseReplyContext("report-1", "requirement-1"), null);
    assert.deepEqual(calls, [{
      url: "/backend/api/v1/match-reports/report-1/enterprise-replies/requirement-1",
      method: "GET",
      body: undefined,
    }]);
  } finally { globalThis.fetch = original; }
});

test("human reply sends frozen report references with its text", async () => {
  const original = globalThis.fetch;
  let body;
  globalThis.fetch = async (url, init) => {
    assert.ok(url.endsWith("/applications/synthetic/reply"));
    body = JSON.parse(init.body);
    return envelope({ id: "synthetic" });
  };
  try {
    await api.replyApplication("synthetic", "continue", "【数据库】\n引用 R1-E1", [
      { requirementId: "requirement-1", citationIds: ["R1-E1"] },
    ]);
    assert.deepEqual(body, {
      kind: "continue", text: "【数据库】\n引用 R1-E1",
      references: [{ requirementId: "requirement-1", citationIds: ["R1-E1"] }],
    });
  } finally { globalThis.fetch = original; }
});

test("product assistant posts one consented question without the conversation or report", async t => {
  const oldFetch = globalThis.fetch;
  t.after(()=>{globalThis.fetch=oldFetch;});
  const calls=[];
  globalThis.fetch=async (url, init) => {
    calls.push([new URL(url,"http://localhost").pathname, init.method, JSON.parse(init.body)]);
    return envelope({answer:"查看匹配报告"});
  };
  assert.deepEqual(await api.askProductAssistant("介绍一下职证",true),{answer:"查看匹配报告"});
  assert.equal(calls.length,1);
  assert.match(calls[0][0], /\/assistant\/answer$/);
  assert.deepEqual(calls[0].slice(1),["POST",{question:"介绍一下职证",externalAiConsent:true}]);
});
