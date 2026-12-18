// 匹配漏斗事件回归：只通过真实 matching-funnel.ts 的公开函数与假 sessionStorage、
// window.crypto.randomUUID、fetch 交互，不假设内部存储格式。覆盖事件最小载荷、
// 失败重试与确认顺序、同一 requestId 复用、上传错误判定、陈旧事件隔离和存储禁用。
import test from "node:test";
import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as funnel from "../src/lib/matching-funnel.ts";

const ENDPOINT = "/backend/api/v1/matching-funnel/events";
const accepted = () => Response.json({ code: 0, message: "accepted", data: {} });

function setup(t, { storageDisabled = false, fetch: handler = async () => accepted() } = {}) {
  const store = new Map();
  const storage = storageDisabled
    ? {
        getItem() { throw new Error("storage disabled"); },
        setItem() { throw new Error("storage disabled"); },
        removeItem() { throw new Error("storage disabled"); },
      }
    : {
        getItem(key) { return store.has(key) ? store.get(key) : null; },
        setItem(key, value) { store.set(key, String(value)); },
        removeItem(key) { store.delete(key); },
      };
  let nextId = 0;
  const crypto = {
    randomUUID() { return `journey-${++nextId}`; },
  };

  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, "fetch");
  Object.defineProperty(globalThis, "window", {
    value: { crypto, sessionStorage: storage },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "sessionStorage", {
    value: storage,
    configurable: true,
    writable: true,
  });

  const calls = [];
  const fetchStub = async (input, init = {}) => {
    const body = typeof init?.body === "string" ? init.body : null;
    let payload = null;
    try { payload = body === null ? null : JSON.parse(body); } catch { /* Assert payload below. */ }
    const call = { url: String(input), method: init?.method, body, payload, status: null, error: null };
    calls.push(call);
    try {
      const response = await handler(call, calls.length);
      call.status = response?.status ?? null;
      return response;
    } catch (error) {
      call.error = error;
      throw error;
    }
  };
  Object.defineProperty(globalThis, "fetch", {
    value: fetchStub,
    configurable: true,
    writable: true,
  });

  t.after(() => {
    const restore = (key, descriptor) => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    };
    restore("window", windowDescriptor);
    restore("sessionStorage", storageDescriptor);
    restore("fetch", fetchDescriptor);
  });

  return { calls };
}

const delivered = calls => calls.filter(call => call.status !== null && call.status >= 200 && call.status < 300);

async function flushAll() {
  await funnel.flushMatchEvents();
  await nextTurn();
  await funnel.flushMatchEvents();
  await nextTurn();
}

function assertMinimalPayloads(calls) {
  for (const call of calls) {
    assert.equal(call.url, ENDPOINT);
    assert.equal(call.method, "POST");
    assert.ok(call.payload && typeof call.payload === "object", "event body must be a JSON object");
    for (const key of Object.keys(call.payload)) {
      assert.ok(["journeyId", "step", "kind"].includes(key), `unexpected payload field: ${key}`);
    }
    assert.equal(typeof call.payload.journeyId, "string");
    assert.equal(typeof call.payload.step, "string");
    if ("kind" in call.payload) assert.ok(call.payload.kind === "resume" || call.payload.kind === "project");
    if (call.payload.step === "start") assert.equal("kind" in call.payload, false, "start must not carry kind");
  }
}

function assertDelivered(calls, expected) {
  assertMinimalPayloads(calls);
  assert.deepEqual(delivered(calls).map(call => call.payload), expected);
}

const startAndAuth = journeyId => [
  { journeyId, step: "start" },
  { journeyId, step: "authenticated" },
];

test("full journey sends ordered minimal payloads and no kind on start", async t => {
  const h = setup(t);
  funnel.matchIdentity("student", "user-1");
  funnel.beginMatch(true);
  funnel.matchIdentity("student", "user-1");
  const journeyId = funnel.submittedMaterial("resume", "req-1");
  assert.ok(journeyId);

  funnel.uploadOutcome(journeyId, "v1");
  funnel.parseOutcome("v1", true);
  funnel.matchingOutcome(["v1"], 1);
  funnel.matchedJob("job-1", ["v1"]);
  funnel.matchedReport("report-1", "job-1", ["v1"]);
  funnel.appliedReport("report-1");
  await flushAll();

  assertDelivered(h.calls, [
    { journeyId, step: "start" },
    { journeyId, step: "authenticated" },
    { journeyId, step: "submitted", kind: "resume" },
    { journeyId, step: "parsed", kind: "resume" },
    { journeyId, step: "matched", kind: "resume" },
    { journeyId, step: "job_open", kind: "resume" },
    { journeyId, step: "report_ready", kind: "resume" },
    { journeyId, step: "applied", kind: "resume" },
  ]);
  assert.equal("kind" in delivered(h.calls)[0].payload, false);
});

test("offline and 5xx delivery failures keep pending steps for ordered explicit retry", async t => {
  let mode = "ok";
  const h = setup(t, {
    fetch: async call => {
      if (call.payload?.step === "submitted" && mode === "503") return new Response(null, { status: 503 });
      if (call.payload?.step === "submitted" && mode === "offline") throw new TypeError("Failed to fetch");
      return accepted();
    },
  });

  funnel.matchIdentity("student", "user-1");
  funnel.beginMatch(true);
  funnel.matchIdentity("student", "user-1");
  await flushAll();
  const journeyId = delivered(h.calls)[0]?.payload?.journeyId;
  assert.ok(journeyId);
  assertDelivered(h.calls, startAndAuth(journeyId));

  mode = "503";
  const submittedId = funnel.submittedMaterial("resume", "req-1");
  assert.equal(submittedId, journeyId);
  funnel.uploadOutcome(submittedId, "v1");
  funnel.parseOutcome("v1", true);
  await flushAll();
  assert.ok(h.calls.some(call => call.payload?.step === "submitted" && call.status === 503));
  assert.deepEqual(delivered(h.calls).map(call => call.payload.step), ["start", "authenticated"],
    "a rejected step must block later steps from being acknowledged");

  mode = "offline";
  await flushAll();
  assert.ok(h.calls.some(call => call.payload?.step === "submitted" && call.error instanceof TypeError));
  assert.deepEqual(delivered(h.calls).map(call => call.payload.step), ["start", "authenticated"]);

  mode = "ok";
  await flushAll();
  assertDelivered(h.calls, [
    ...startAndAuth(journeyId),
    { journeyId, step: "submitted", kind: "resume" },
    { journeyId, step: "parsed", kind: "resume" },
  ]);
});

test("same requestId after an unknown response reuses the journey and submits once", async t => {
  let offline = false;
  const h = setup(t, {
    fetch: async () => {
      if (offline) throw new TypeError("Failed to fetch");
      return accepted();
    },
  });

  funnel.matchIdentity("student", "user-1");
  funnel.beginMatch(true);
  funnel.matchIdentity("student", "user-1");
  await flushAll();
  const journeyId = delivered(h.calls)[0]?.payload?.journeyId;
  assert.ok(journeyId);

  offline = true;
  const first = funnel.submittedMaterial("resume", "req-1");
  assert.equal(first, journeyId);
  await flushAll();

  const repeated = funnel.submittedMaterial("resume", "req-1");
  assert.equal(repeated, journeyId, "retry after unknown response must reuse the journey");
  await flushAll();

  offline = false;
  await flushAll();
  assertDelivered(h.calls, [
    ...startAndAuth(journeyId),
    { journeyId, step: "submitted", kind: "resume" },
  ]);

  const afterAck = funnel.submittedMaterial("resume", "req-1");
  assert.equal(afterAck, journeyId);
  await flushAll();
  assertDelivered(h.calls, [
    ...startAndAuth(journeyId),
    { journeyId, step: "submitted", kind: "resume" },
  ]);
});

test("flush acknowledges pending steps one at a time in order", async t => {
  const waiting = [];
  const h = setup(t, {
    fetch: () => new Promise(resolve => waiting.push(resolve)),
  });

  funnel.matchIdentity("student", "user-1");
  funnel.beginMatch(true);
  const running = funnel.flushMatchEvents();
  await nextTurn();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0].payload, { journeyId: h.calls[0].payload.journeyId, step: "start" });
  assert.equal("kind" in h.calls[0].payload, false);
  const journeyId = h.calls[0].payload.journeyId;

  waiting.shift()(accepted());
  await nextTurn();
  assert.equal(h.calls.length, 2, "next step waits for the previous acknowledgement");
  assert.deepEqual(h.calls[1].payload, { journeyId, step: "authenticated" });

  waiting.shift()(accepted());
  await running;
  await flushAll();
  assert.equal(h.calls.length, 2);
  assertDelivered(h.calls, startAndAuth(journeyId));
});

const uploadCases = [
  ["network rejection", new TypeError("Failed to fetch"), false],
  ["HTTP 503", Object.assign(new Error("Service Unavailable"), { status: 503 }), false],
  ["HTTP 408", Object.assign(new Error("Request Timeout"), { status: 408 }), false],
  ["HTTP 400", Object.assign(new Error("Bad Request"), { status: 400 }), true],
  ["HTTP 422", Object.assign(new Error("Unprocessable Content"), { status: 422 }), true],
];

for (const [label, error, marksFailure] of uploadCases) {
  test(`uploadOutcome ${marksFailure ? "marks" : "does not mark"} upload_failed for ${label}`, async t => {
    const h = setup(t);
    funnel.matchIdentity("student", "user-1");
    funnel.beginMatch(true);
    funnel.matchIdentity("student", "user-1");
    const journeyId = funnel.submittedMaterial("resume", "req-1");
    assert.ok(journeyId);

    funnel.uploadOutcome(journeyId, undefined, error);
    if (!marksFailure) {
      funnel.uploadOutcome(journeyId, "v1");
      funnel.parseOutcome("v1", true);
    }
    await flushAll();

    assertDelivered(h.calls, [
      ...startAndAuth(journeyId),
      { journeyId, step: "submitted", kind: "resume" },
      marksFailure
        ? { journeyId, step: "upload_failed", kind: "resume" }
        : { journeyId, step: "parsed", kind: "resume" },
    ]);
  });
}

test("unrelated version, job, report, and attempt outcomes are ignored", async t => {
  const h = setup(t);
  funnel.matchIdentity("student", "user-1");
  funnel.beginMatch(true);
  funnel.matchIdentity("student", "user-1");
  const journeyId = funnel.submittedMaterial("resume", "req-1");
  assert.ok(journeyId);
  const deliveredSteps = () => delivered(h.calls).map(call => call.payload.step);

  funnel.uploadOutcome(journeyId, "v1");
  funnel.parseOutcome("v2", false);
  funnel.parseOutcome("v1", true);
  await flushAll();
  assert.deepEqual(deliveredSteps(), ["start", "authenticated", "submitted", "parsed"]);

  funnel.uploadOutcome("other-attempt", "v2");
  funnel.matchingOutcome(["v2"], 0);
  funnel.matchingOutcome(["v1"], 1);
  await flushAll();
  assert.deepEqual(deliveredSteps(), ["start", "authenticated", "submitted", "parsed", "matched"]);

  funnel.matchedJob("job-1", ["v1"]);
  funnel.matchedJob("job-wrong", ["v2"]);
  await flushAll();
  assert.deepEqual(deliveredSteps(), ["start", "authenticated", "submitted", "parsed", "matched", "job_open"]);

  funnel.matchedReport("report-wrong", "job-wrong", ["v1"]);
  funnel.matchedReport("report-wrong", "job-1", ["v2"]);
  funnel.matchedReport("report-wrong", "job-wrong", ["v2"]);
  await flushAll();
  assert.deepEqual(deliveredSteps(), ["start", "authenticated", "submitted", "parsed", "matched", "job_open"]);

  funnel.matchedReport("report-1", "job-1", ["v1"]);
  await flushAll();
  assert.deepEqual(deliveredSteps(),
    ["start", "authenticated", "submitted", "parsed", "matched", "job_open", "report_ready"]);

  funnel.appliedReport("report-wrong");
  await flushAll();
  assert.deepEqual(deliveredSteps(),
    ["start", "authenticated", "submitted", "parsed", "matched", "job_open", "report_ready"]);

  funnel.appliedReport("report-1");
  await flushAll();
  assertDelivered(h.calls, [
    ...startAndAuth(journeyId),
    { journeyId, step: "submitted", kind: "resume" },
    { journeyId, step: "parsed", kind: "resume" },
    { journeyId, step: "matched", kind: "resume" },
    { journeyId, step: "job_open", kind: "resume" },
    { journeyId, step: "report_ready", kind: "resume" },
    { journeyId, step: "applied", kind: "resume" },
  ]);
});

for (const chosenJob of ["job-1", "job-2"]) {
  test(`with two matched jobs, ${chosenJob} can continue to report and application`, async t => {
    const h = setup(t);
    funnel.matchIdentity("student", "user-1");
    funnel.beginMatch(true);
    funnel.matchIdentity("student", "user-1");
    const journeyId = funnel.submittedMaterial("resume", "req-1");
    assert.ok(journeyId);

    funnel.uploadOutcome(journeyId, "v1");
    funnel.parseOutcome("v1", true);
    funnel.matchingOutcome(["v1"], 2);
    funnel.matchedJob("job-1", ["v1"]);
    funnel.matchedJob("job-2", ["v1"]);
    funnel.matchedReport("report-chosen", chosenJob, ["v1"]);
    funnel.appliedReport("report-chosen");
    await flushAll();

    assertDelivered(h.calls, [
      ...startAndAuth(journeyId),
      { journeyId, step: "submitted", kind: "resume" },
      { journeyId, step: "parsed", kind: "resume" },
      { journeyId, step: "matched", kind: "resume" },
      { journeyId, step: "job_open", kind: "resume" },
      { journeyId, step: "report_ready", kind: "resume" },
      { journeyId, step: "applied", kind: "resume" },
    ]);
  });
}

test("identity change prevents stale journey outcomes from advancing", async t => {
  const h = setup(t);
  funnel.matchIdentity("student", "user-1");
  funnel.beginMatch(true);
  funnel.matchIdentity("student", "user-1");
  const journeyId = funnel.submittedMaterial("resume", "req-1");
  assert.ok(journeyId);

  funnel.uploadOutcome(journeyId, "v1");
  funnel.matchIdentity("student", "user-1");
  funnel.parseOutcome("v1", true);
  await flushAll();
  assertDelivered(h.calls, [
    ...startAndAuth(journeyId),
    { journeyId, step: "submitted", kind: "resume" },
    { journeyId, step: "parsed", kind: "resume" },
  ]);

  const beforeChange = h.calls.length;
  funnel.matchIdentity("student", "user-2");
  funnel.uploadOutcome(journeyId, "v1");
  funnel.parseOutcome("v1", false);
  funnel.matchingOutcome(["v1"], 1);
  funnel.matchedJob("job-stale", ["v1"]);
  funnel.matchedReport("report-stale", "job-stale", ["v1"]);
  funnel.appliedReport("report-stale");
  await flushAll();
  assert.equal(h.calls.length, beforeChange, "old identity's journey must not emit stale events");

  funnel.matchIdentity("student", "user-2");
  funnel.beginMatch(true);
  const nextJourneyId = funnel.submittedMaterial("resume", "req-2");
  assert.ok(nextJourneyId);
  assert.notEqual(nextJourneyId, journeyId);
  await flushAll();
  assertDelivered(h.calls, [
    ...startAndAuth(journeyId),
    { journeyId, step: "submitted", kind: "resume" },
    { journeyId, step: "parsed", kind: "resume" },
    ...startAndAuth(nextJourneyId),
    { journeyId: nextJourneyId, step: "submitted", kind: "resume" },
  ]);
});

test("applied event survives closing the attempt and retries after delivery failure", async t => {
  let failApplied = true;
  const h = setup(t, {
    fetch: async call => {
      if (call.payload?.step === "applied" && failApplied) throw new TypeError("Failed to fetch");
      return accepted();
    },
  });
  funnel.matchIdentity("student", "user-1");
  funnel.beginMatch(true);
  funnel.matchIdentity("student", "user-1");
  const journeyId = funnel.submittedMaterial("resume", "req-1");
  assert.ok(journeyId);

  funnel.uploadOutcome(journeyId, "v1");
  funnel.parseOutcome("v1", true);
  funnel.matchingOutcome(["v1"], 1);
  funnel.matchedJob("job-1", ["v1"]);
  funnel.matchedReport("report-1", "job-1", ["v1"]);
  await flushAll();
  assertDelivered(h.calls, [
    ...startAndAuth(journeyId),
    { journeyId, step: "submitted", kind: "resume" },
    { journeyId, step: "parsed", kind: "resume" },
    { journeyId, step: "matched", kind: "resume" },
    { journeyId, step: "job_open", kind: "resume" },
    { journeyId, step: "report_ready", kind: "resume" },
  ]);

  funnel.appliedReport("report-1");
  await flushAll();
  const failedApplied = h.calls.filter(call => call.payload?.step === "applied");
  assert.ok(failedApplied.length > 0);
  assert.ok(failedApplied.every(call => call.status === null && call.error instanceof TypeError));
  assert.deepEqual(delivered(h.calls).map(call => call.payload.step),
    ["start", "authenticated", "submitted", "parsed", "matched", "job_open", "report_ready"]);

  failApplied = false;
  await flushAll();
  assertDelivered(h.calls, [
    ...startAndAuth(journeyId),
    { journeyId, step: "submitted", kind: "resume" },
    { journeyId, step: "parsed", kind: "resume" },
    { journeyId, step: "matched", kind: "resume" },
    { journeyId, step: "job_open", kind: "resume" },
    { journeyId, step: "report_ready", kind: "resume" },
    { journeyId, step: "applied", kind: "resume" },
  ]);
});

test("a new attempt after a completed journey uses a fresh journey id", async t => {
  const h = setup(t);
  funnel.matchIdentity("student", "user-1");
  funnel.beginMatch(true);
  funnel.matchIdentity("student", "user-1");
  const firstId = funnel.submittedMaterial("resume", "req-1");
  assert.ok(firstId);

  funnel.uploadOutcome(firstId, "v1");
  funnel.parseOutcome("v1", true);
  funnel.matchingOutcome(["v1"], 1);
  funnel.matchedJob("job-1", ["v1"]);
  funnel.matchedReport("report-1", "job-1", ["v1"]);
  funnel.appliedReport("report-1");
  await flushAll();
  assert.equal(delivered(h.calls).length, 8);

  const secondId = funnel.submittedMaterial("project", "req-2");
  assert.ok(secondId);
  assert.notEqual(secondId, firstId);
  await flushAll();

  const secondAttempt = delivered(h.calls).slice(8).map(call => call.payload);
  assert.deepEqual(secondAttempt, [
    { journeyId: secondId, step: "start" },
    { journeyId: secondId, step: "authenticated" },
    { journeyId: secondId, step: "submitted", kind: "project" },
  ]);
});

test("disabled sessionStorage never throws or leaks fetch attempts", async t => {
  const h = setup(t, { storageDisabled: true });
  assert.doesNotThrow(() => {
    funnel.matchIdentity("student", "user-1");
    funnel.beginMatch(true);
    const journeyId = funnel.submittedMaterial("resume", "req-1");
    funnel.uploadOutcome(journeyId, "v1");
    funnel.uploadOutcome(journeyId, undefined, Object.assign(new Error("Bad Request"), { status: 400 }));
    funnel.parseOutcome("v1", true);
    funnel.matchingOutcome(["v1"], 1);
    funnel.matchedJob("job-1", ["v1"]);
    funnel.matchedReport("report-1", "job-1", ["v1"]);
    funnel.appliedReport("report-1");
  });
  await flushAll();
  assert.equal(h.calls.length, 0);
});
