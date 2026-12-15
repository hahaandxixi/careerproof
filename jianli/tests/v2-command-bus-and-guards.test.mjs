import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import React from "react";
import { transform } from "sucrase";
import {
  CommandBus,
  createChordKeyHandler,
  generateTraceparent,
  isValidTraceparent,
} from "../src/lib/command-bus.ts";
import safeShallowReplaceUrl, {
  createSafeUrlHistory,
  resetDefaultHistoryBudgetForTests,
} from "../src/lib/safe-url-history.ts";
import { installWebMcpBridge } from "../src/lib/webmcp-bridge.ts";

const guardUrl = new URL("../src/lib/bfcache-guard.ts", import.meta.url);
const guardHook = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === guardUrl.href && specifier === "./safe-url-history")
      return nextResolve(`${specifier}.ts`, context);
    return nextResolve(specifier, context);
  },
});
const { attachBfcacheGuard, installBfcacheAuthGuard } = await import(guardUrl.href);
guardHook.deregister();

const traceFormat = /^00-(?!0{32})[0-9a-f]{32}-(?!0{16})[0-9a-f]{16}-01$/;

function stubGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, name, original);
    else delete globalThis[name];
  });
}

function command(id, options = {}) {
  return { id, label: id, readOnlyForWebMcp: true, async run() {}, ...options };
}

test("dispatch generates a W3C traceparent and audits each outcome with the same trace", async () => {
  const events = [];
  const localEvents = [];
  const bus = new CommandBus({ onAudit: (event) => events.push(event) });
  const invocations = [];
  const payload = { span: 42 };
  const controller = new AbortController();
  const failure = new Error("command failed");
  bus.register(
    command("review.jumpToAstSpan", {
      async run(value, context) {
        invocations.push({ value, ...context });
      },
    }),
  );
  bus.register(
    command("nav.home", {
      async run() {
        throw failure;
      },
    }),
  );

  await bus.dispatch("review.jumpToAstSpan", payload, {
    signal: controller.signal,
    onAudit: (event) => localEvents.push(event),
  });
  const [invocation] = invocations;
  assert.match(invocation.traceparent, traceFormat);
  assert.equal(invocation.value, payload);
  assert.equal(invocation.signal, controller.signal);
  assert.deepEqual(
    events,
    ["start", "success"].map((phase) => ({
      id: "review.jumpToAstSpan",
      traceparent: invocation.traceparent,
      phase,
    })),
  );
  assert.deepEqual(localEvents, events);

  const traceparent = generateTraceparent();
  await assert.rejects(
    bus.dispatch("nav.home", undefined, { traceparent }),
    failure,
  );
  assert.deepEqual(events.slice(-2), [
    { id: "nav.home", traceparent, phase: "start" },
    { id: "nav.home", traceparent, phase: "error", error: failure },
  ]);
});

test("trace generation handles both zero-filled crypto and environments without crypto", (t) => {
  stubGlobal(t, "crypto", { getRandomValues: (bytes) => bytes });
  assert.match(generateTraceparent(), traceFormat);
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: undefined,
  });
  t.mock.method(Math, "random", () => 0);
  assert.match(generateTraceparent(), traceFormat);
});

test("dispatch replaces malformed traceparents and preserves a valid caller trace", async () => {
  const traceId = "0123456789abcdef".repeat(2);
  const spanId = "fedcba9876543210";
  const valid = `00-${traceId}-${spanId}-ff`;
  const invalid = [
    undefined,
    null,
    42,
    "",
    `${valid}\n`,
    ` ${valid}`,
    `${valid}-extra`,
    valid.toUpperCase(),
    `01-${traceId}-${spanId}-ff`,
    `00-${"0".repeat(32)}-${spanId}-ff`,
    `00-${traceId}-${"0".repeat(16)}-ff`,
    `00-${traceId}-${spanId}-fg`,
    `00-${traceId.slice(1)}-${spanId}-ff`,
    `00-${traceId}-${spanId.slice(1)}-ff`,
  ];
  const events = [];
  const contexts = [];
  const bus = new CommandBus({ onAudit: (event) => events.push(event) });
  bus.register(
    command("nav.home", {
      async run(_, context) {
        contexts.push(context.traceparent);
      },
    }),
  );
  for (const traceparent of invalid) {
    assert.equal(isValidTraceparent(traceparent), false);
    await bus.dispatch("nav.home", undefined, { traceparent });
    const generated = contexts.at(-1);
    assert.match(generated, traceFormat);
    assert.notEqual(generated, traceparent);
    assert.deepEqual(
      events.slice(-2).map((event) => event.traceparent),
      [generated, generated],
    );
  }
  assert.ok(isValidTraceparent(valid));
  await bus.dispatch("nav.home", undefined, { traceparent: valid });
  assert.equal(contexts.at(-1), valid);
  assert.deepEqual(
    events.slice(-2).map((event) => event.traceparent),
    [valid, valid],
  );
});

test("dispatch honors abort before execution and observes cancellation during execution", async () => {
  const controller = new AbortController();
  const events = [];
  const bus = new CommandBus({ onAudit: (event) => events.push(event) });
  let invocations = 0;
  bus.register(
    command("review.nextClaim", {
      async run(_, { signal }) {
        invocations++;
        await new Promise((resolve) =>
          signal.addEventListener("abort", resolve, { once: true }),
        );
      },
    }),
  );

  const dispatch = bus.dispatch("review.nextClaim", undefined, {
    signal: controller.signal,
  });
  controller.abort();
  await assert.rejects(dispatch, { name: "AbortError" });
  await assert.rejects(
    bus.dispatch("review.nextClaim", undefined, { signal: controller.signal }),
    {
      name: "AbortError",
    },
  );
  assert.equal(invocations, 1);
  assert.deepEqual(
    events.map((event) => event.phase),
    ["start", "aborted", "start", "aborted"],
  );
});

test("unregistering an old entry preserves a newer command with the same ID", async () => {
  const bus = new CommandBus();
  const unregisterOld = bus.register(command("nav.home", { label: "old" }));
  const unregisterCurrent = bus.register(
    command("nav.home", { label: "current" }),
  );
  unregisterOld();
  assert.deepEqual(
    bus.list().map(({ label }) => label),
    ["current"],
  );
  unregisterCurrent();
  assert.deepEqual(bus.list(), []);
  await assert.rejects(bus.dispatch("nav.home"), /Unregistered command/);
});

function press(handler, key, properties = {}) {
  let prevented = false;
  handler({
    key,
    preventDefault() {
      prevented = true;
    },
    ...properties,
  });
  return prevented;
}

function chordFixture(options) {
  const bus = new CommandBus();
  const hits = [];
  for (const id of [
    "nav.evidenceWorkbench",
    "nav.mcpConsole",
    "nav.heatmapLab",
    "nav.jobs",
    "review.nextClaim",
    "review.prevClaim",
  ]) {
    bus.register(
      command(id, {
        async run() {
          hits.push(id);
        },
      }),
    );
  }
  return { handler: createChordKeyHandler(bus, options), hits };
}

test("navigation chords take precedence over single-key review shortcuts", () => {
  const { handler, hits } = chordFixture({ now: () => 0 });
  for (const key of ["e", "m", "h", "j"]) {
    assert.equal(press(handler, "g"), false);
    assert.equal(press(handler, key), true);
  }
  assert.equal(press(handler, "j"), true);
  assert.equal(press(handler, "k"), true);
  assert.deepEqual(hits, [
    "nav.evidenceWorkbench",
    "nav.mcpConsole",
    "nav.heatmapLab",
    "nav.jobs",
    "review.nextClaim",
    "review.prevClaim",
  ]);
});

test("chords expire at the configured timeout and clear on an unrelated key", () => {
  let time = 0;
  const { handler, hits } = chordFixture({
    now: () => time,
    chordTimeoutMs: 120,
  });
  press(handler, "g");
  time = 120;
  assert.equal(press(handler, "e"), false);
  press(handler, "g");
  press(handler, "x");
  assert.equal(press(handler, "m"), false);
  press(handler, "g");
  time = 239;
  assert.equal(press(handler, "m"), true);
  assert.deepEqual(hits, ["nav.mcpConsole"]);

  const defaults = chordFixture({ now: () => time });
  press(defaults.handler, "g");
  time += 800;
  assert.equal(press(defaults.handler, "e"), false);
});

test("ignored keyboard events never consume defaults or complete a pending chord", () => {
  const { handler, hits } = chordFixture({ now: () => 0 });
  for (const properties of [
    { target: { tagName: "INPUT" } },
    { target: { tagName: "TEXTAREA" } },
    { target: { tagName: "SELECT" } },
    { target: { isContentEditable: true } },
    {
      target: { getAttribute: (name) => (name === "role" ? "textbox" : null) },
    },
    {
      target: {
        closest: (selector) =>
          selector.includes('[role="textbox"]') ? {} : null,
      },
    },
    { composedPath: () => [{ tagName: "INPUT" }] },
    { isComposing: true },
    { ctrlKey: true },
    { metaKey: true },
    { altKey: true },
    { shiftKey: true },
    { repeat: true },
    { defaultPrevented: true },
  ]) {
    assert.equal(press(handler, "j", properties), false);
    assert.equal(press(handler, "g", properties), false);
    assert.equal(press(handler, "e"), false);
    press(handler, "g");
    assert.equal(press(handler, "m", properties), false);
    assert.equal(press(handler, "m"), false);
  }
  assert.deepEqual(hits, []);
});

function shortcutsStorage() {
  const preferences = new Map();
  return {
    getItem: (key) => preferences.get(key) ?? null,
    setItem: (key, value) => preferences.set(key, value),
  };
}

test("character shortcuts opt out, persist and can be re-enabled from the keyboard", (t) => {
  const localStorage = shortcutsStorage();
  stubGlobal(t, "window", { localStorage });
  const key = "cp_shortcuts_disabled";
  const toggle = { ctrlKey: true, shiftKey: true, code: "Slash" };
  const { handler, hits } = chordFixture({ now: () => 0 });
  assert.ok(handler.isShortcutsEnabled());
  press(handler, "g");
  assert.equal(press(handler, "?", toggle), true);
  assert.equal(handler.isShortcutsEnabled(), false);
  assert.equal(localStorage.getItem(key), "true");
  for (const char of ["e", "g", "m", "j", "k"])
    assert.equal(press(handler, char), false);
  assert.equal(press(handler, "?", { ...toggle, repeat: true }), false);
  assert.equal(handler.isShortcutsEnabled(), false);

  const restored = chordFixture({ now: () => 0 }).handler;
  assert.equal(restored.isShortcutsEnabled(), false);
  assert.equal(press(restored, "/", { ctrlKey: true, shiftKey: true }), true);
  assert.equal(restored.isShortcutsEnabled(), true);
  assert.equal(localStorage.getItem(key), "false");
  assert.ok(chordFixture({ enabled: false }).handler.isShortcutsEnabled());

  handler.setShortcutsEnabled(true);
  assert.equal(press(handler, "e"), false);
  press(handler, "g");
  handler.setShortcutsEnabled(false);
  handler.setShortcutsEnabled(true);
  assert.equal(press(handler, "m"), false);
  assert.equal(press(handler, "j"), true);
  assert.deepEqual(hits, ["review.nextClaim"]);
});

test("shortcut preference works without browser storage", (t) => {
  stubGlobal(t, "window", {
    get localStorage() {
      throw new DOMException("Blocked", "SecurityError");
    },
  });
  const { handler, hits } = chordFixture({ enabled: false });
  assert.equal(handler.isShortcutsEnabled(), false);
  assert.equal(press(handler, "j"), false);
  handler.setShortcutsEnabled(true);
  assert.equal(press(handler, "j"), true);
  assert.deepEqual(hits, ["review.nextClaim"]);
});

function historyFixture(t, onReplace = () => {}) {
  resetDefaultHistoryBudgetForTests();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const location = { href: "https://careerproof.example/reports" };
  const attempts = [];
  const history = {
    state: { route: "reports" },
    replaceState(state, unused, url) {
      attempts.push({ time: Date.now(), state, unused, url });
      onReplace();
      location.href = url;
    },
  };
  stubGlobal(t, "window", Object.assign(new EventTarget(), { location, history }));
  return { location, attempts, tick: (ms) => t.mock.timers.tick(ms) };
}

test("default safeShallowReplaceUrl debounces for 150ms and deduplicates equivalent URLs", (t) => {
  const { attempts, tick } = historyFixture(t);
  stubGlobal(t, "performance", { now: Date.now });
  t.after(() => safeShallowReplaceUrl.cancel());
  safeShallowReplaceUrl("?claim=1", 1);
  tick(50);
  safeShallowReplaceUrl("?claim=2");
  tick(50);
  safeShallowReplaceUrl("https://careerproof.example/reports?claim=2");
  tick(99);
  assert.equal(attempts.length, 0);
  tick(1);
  assert.deepEqual(attempts, [
    {
      time: 200,
      state: { route: "reports" },
      unused: "",
      url: "https://careerproof.example/reports?claim=2",
    },
  ]);
  safeShallowReplaceUrl("?claim=2");
  tick(500);
  assert.equal(attempts.length, 1);
});

test("history flush preserves minimum spacing, and cancel and navigation discard pending writes", (t) => {
  const { attempts, tick, location } = historyFixture(t);
  const history = createSafeUrlHistory({ now: Date.now });
  history.replace("?claim=1");
  history.flush();
  assert.equal(attempts.length, 1);
  tick(100);
  history.replace("?claim=2");
  history.flush();
  tick(49);
  assert.equal(attempts.length, 1);
  tick(1);
  assert.equal(attempts.length, 2);

  history.replace("?claim=3");
  history.cancel();
  tick(150);
  assert.equal(history.getStats().pending, false);
  history.replace("?claim=4");
  location.href = "https://careerproof.example/jobs";
  tick(150);
  assert.equal(attempts.length, 2);
  assert.equal(location.href, "https://careerproof.example/jobs");
});

test("the sliding history budget blocks a write until the oldest entry expires", (t) => {
  const { attempts, tick } = historyFixture(t);
  const history = createSafeUrlHistory({
    now: Date.now,
    maxWritesPerWindow: 3,
  });
  for (const index of [1, 2, 3]) {
    history.replace(`?claim=${index}`);
    history.flush();
    tick(150);
  }
  history.replace("?claim=4");
  history.flush();
  tick(9549);
  assert.equal(attempts.length, 3);
  assert.equal(history.getStats().writesInWindow, 3);
  tick(1);
  assert.deepEqual(
    attempts.map(({ time }) => time),
    [0, 150, 300, 10_000],
  );
  assert.equal(history.getStats().writesInWindow, 3);
});

test("the default rolling history budget stays below 80 writes every ten seconds", (t) => {
  const { attempts, tick } = historyFixture(t);
  const history = createSafeUrlHistory({ now: Date.now });
  for (let index = 0; index < 160; index++) {
    history.replace(`?claim=${index}`);
    history.flush();
    assert.ok(history.getStats().writesInWindow <= 80);
    tick(150);
  }
  assert.equal(attempts.length, 160);
  assert.ok(
    attempts.every(
      ({ time }, index) =>
        index === 0 || time - attempts[index - 1].time >= 150,
    ),
  );
});

test("two default history instances share the 80-write sliding window", (t) => {
  const { attempts, tick } = historyFixture(t);
  stubGlobal(t, "performance", { now: Date.now });
  const histories = [createSafeUrlHistory(), createSafeUrlHistory()];
  t.after(() => histories.forEach((history) => history.dispose()));

  for (let index = 0; index < 80; index++) {
    const history = histories[index % 2];
    history.replace(`?claim=${index}`);
    history.flush();
    tick(75);
  }
  assert.equal(attempts.length, 80);
  histories[0].replace("?claim=80");
  histories[0].flush();
  assert.equal(attempts.length, 80);
  histories[1].dispose();
  histories[0].flush();
  assert.equal(attempts.length, 80);
  tick(3999);
  assert.equal(attempts.length, 80);
  tick(1);
  assert.equal(attempts.length, 81);
  assert.equal(attempts.at(-1).time, 10_000);
  assert.match(attempts.at(-1).url, /claim=80$/);
});

test("the 80-write cap rolls over one timestamp at a time across consecutive ten-second windows", (t) => {
  const { attempts, tick } = historyFixture(t);
  const history = createSafeUrlHistory({ now: Date.now, minIntervalMs: 0 });
  function write(index) {
    history.replace(`?claim=${index}`);
    history.flush();
  }
  for (let i = 0; i < 80; i++) {
    write(i);
    tick(1);
  }
  assert.equal(attempts.length, 80);
  write(80);
  tick(9_919);
  assert.equal(attempts.length, 80);
  assert.equal(history.getStats().writesInWindow, 80);
  tick(1);
  assert.deepEqual(attempts.at(-1), {
    time: 10_000,
    state: { route: "reports" },
    unused: "",
    url: "https://careerproof.example/reports?claim=80",
  });
  for (let i = 81; i < 160; i++) {
    write(i);
    assert.equal(attempts.length, i);
    tick(1);
    assert.equal(attempts.length, i + 1);
    assert.equal(history.getStats().writesInWindow, 80);
  }
  write(160);
  tick(9_920);
  assert.equal(attempts.length, 160);
  tick(1);
  assert.equal(attempts.at(-1).time, 20_000);
  assert.equal(history.getStats().writesInWindow, 80);
  tick(10_000);
  assert.equal(history.getStats().writesInWindow, 0);
});

test("dispose cancels debounce and cooldown timers and prevents writes from an unmounted instance", (t) => {
  const { attempts, tick } = historyFixture(t, () => {
    throw new DOMException("History rate limit", "SecurityError");
  });
  const schedule = t.mock.method(globalThis, "setTimeout");
  const clear = t.mock.method(globalThis, "clearTimeout");
  const debounced = createSafeUrlHistory({ now: Date.now });
  debounced.replace("?claim=queued");
  assert.equal(debounced.getStats().pending, true);
  const debounceTimer = schedule.mock.calls.at(-1).result;
  debounced.dispose();
  assert.deepEqual(clear.mock.calls.at(-1).arguments, [debounceTimer]);
  tick(150);
  assert.equal(debounced.getStats().pending, false);
  assert.equal(attempts.length, 0);

  const retrying = createSafeUrlHistory({ now: Date.now });
  retrying.replace("?claim=retry");
  retrying.flush();
  assert.equal(retrying.getStats().pending, true);
  assert.equal(retrying.getStats().cooldownRemainingMs, 10_000);
  const retryTimer = schedule.mock.calls.at(-1).result;
  retrying.dispose();
  assert.deepEqual(clear.mock.calls.at(-1).arguments, [retryTimer]);
  retrying.dispose();
  retrying.replace("?claim=after-dispose");
  retrying.flush();
  tick(20_000);
  assert.equal(attempts.length, 1);
  assert.deepEqual(retrying.getStats(), {
    pending: false,
    writesInWindow: 0,
    successfulWrites: 0,
    failedWrites: 1,
    cooldownRemainingMs: 0,
  });
});

test("a SecurityError opens a cooldown, then the latest queued URL writes successfully", (t) => {
  let failed = false;
  const { attempts, location, tick } = historyFixture(t, () => {
    if (!failed) {
      failed = true;
      throw new DOMException("History rate limit", "SecurityError");
    }
  });
  const history = createSafeUrlHistory({ now: Date.now });
  history.replace("?claim=1");
  assert.doesNotThrow(() => history.flush());
  assert.equal(history.getStats().cooldownRemainingMs, 10_000);
  assert.equal(history.getStats().failedWrites, 1);
  assert.equal(history.getStats().pending, true);
  history.replace("?claim=2");
  history.replace("?claim=3");
  history.flush();
  tick(9999);
  assert.equal(attempts.length, 1);
  assert.equal(history.getStats().cooldownRemainingMs, 1);
  assert.doesNotThrow(() => tick(1));
  assert.equal(history.getStats().cooldownRemainingMs, 0);
  assert.equal(history.getStats().successfulWrites, 1);
  assert.match(location.href, /claim=3$/);
});

test("a failed history target is retried after cooldown without another replace call", (t) => {
  let failures = 1;
  const { attempts, location, tick } = historyFixture(t, () => {
    if (failures-- > 0)
      throw new DOMException("History rate limit", "SecurityError");
  });
  const history = createSafeUrlHistory({ now: Date.now });
  history.replace("?claim=retained");
  history.flush();
  assert.equal(history.getStats().pending, true);
  tick(9999);
  history.flush();
  assert.equal(attempts.length, 1);
  tick(1);
  assert.deepEqual(
    attempts.map(({ time }) => time),
    [0, 10_000],
  );
  assert.match(location.href, /claim=retained$/);
  assert.equal(history.getStats().pending, false);
});

test("an explicit history retry can still apply a target after a second SecurityError", (t) => {
  let failures = 2;
  const { attempts, location, tick } = historyFixture(t, () => {
    if (failures-- > 0)
      throw new DOMException("History rate limit", "SecurityError");
  });
  const history = createSafeUrlHistory({ now: Date.now });
  history.replace("?claim=retry");
  history.flush();
  tick(10_000);
  assert.equal(history.getStats().pending, true);
  tick(10_000);
  assert.equal(attempts.length, 2);
  history.replace("?claim=retry");
  assert.equal(attempts.length, 3);
  assert.match(location.href, /claim=retry$/);
});

test("WebMCP feature detection handles SSR and browsers without modelContext", (t) => {
  const bus = new CommandBus();
  const unsupported = () => {
    const bridge = installWebMcpBridge(bus);
    assert.equal(bridge.supported, false);
    assert.equal(bridge.registeredCount, 0);
    assert.doesNotThrow(bridge.dispose);
  };
  stubGlobal(t, "document", undefined);
  unsupported();
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {},
  });
  unsupported();
});

test("WebMCP registers only eligible tools and aborts registration and execution on disposal", async (t) => {
  const registrations = [];
  stubGlobal(t, "document", {
    modelContext: {
      registerTool(tool, options) {
        registrations.push({ tool, options });
      },
    },
  });
  const bus = new CommandBus();
  const invocations = [];
  bus.register(
    command("nav.home", {
      async run(input, context) {
        invocations.push({ input, context });
      },
    }),
  );
  bus.register(command("review.prevClaim", { readOnlyForWebMcp: false }));
  bus.register(command("review.nextClaim", { requiresStepUpPasskey: true }));
  bus.register(
    command("mcp.revokeTokenStepUp", { requiresStepUpPasskey: true }),
  );
  assert.deepEqual(
    bus.listWebMcpReadOnly().map(({ id }) => id),
    ["nav.home"],
  );

  const bridge = installWebMcpBridge(bus);
  assert.equal(bridge.supported, true);
  assert.equal(bridge.registeredCount, 1);
  const [{ tool, options }] = registrations;
  assert.equal(tool.name, "nav.home");
  assert.equal(tool.description, "nav.home");
  assert.deepEqual(tool.annotations, {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  });
  assert.equal(tool.signal, options.signal);
  await tool.execute({ query: "a" });
  assert.deepEqual(invocations[0].input, { query: "a" });
  assert.equal(invocations[0].context.signal, options.signal);
  assert.match(invocations[0].context.traceparent, traceFormat);

  const agent = new AbortController();
  agent.abort();
  await assert.rejects(tool.execute({}, { signal: agent.signal }), {
    name: "AbortError",
  });
  bridge.dispose();
  assert.equal(options.signal.aborted, true);
  await assert.rejects(tool.execute({}), { name: "AbortError" });
  assert.equal(invocations.length, 1);
});

test("WebMCP hides all commands outside its allowlist and cannot dispatch a replaced command", async (t) => {
  const tools = [];
  stubGlobal(t, "document", {
    modelContext: {
      async registerTool(tool) {
        tools.push(tool);
      },
    },
  });
  const bus = new CommandBus();
  bus.register(command("future.adminCommand"));
  bus.register(command("shortcuts.toggle"));
  bus.register(command("mcp.revokeTokenStepUp"));
  const allowed = [
    "nav.home",
    "nav.evidenceWorkbench",
    "nav.mcpConsole",
    "nav.heatmapLab",
    "nav.jobs",
    "review.nextClaim",
    "review.prevClaim",
    "review.jumpToAstSpan",
  ];
  for (const id of allowed) bus.register(command(id));
  const bridge = installWebMcpBridge(bus);
  await Promise.resolve();
  assert.equal(bridge.registeredCount, allowed.length);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    allowed,
  );

  let writes = 0;
  bus.register(
    command("nav.jobs", {
      readOnlyForWebMcp: false,
      async run() {
        writes++;
      },
    }),
  );
  await assert.rejects(
    tools.find((tool) => tool.name === "nav.jobs").execute({}),
    /no longer available/,
  );
  assert.equal(writes, 0);
  bridge.dispose();
});

for (const trigger of ["pagehide", "teardown"]) {
  test(`bfcache ${trigger} discards the pending URL after a second SecurityError`, (t) => {
    let failures = 2;
    const { attempts, tick } = historyFixture(t, () => {
      if (failures-- > 0)
        throw new DOMException("Rate limited", "SecurityError");
    });
    const history = createSafeUrlHistory({ now: Date.now });
    const detach = attachBfcacheGuard();
    t.after(detach);
    t.after(() => history.dispose());

    history.replace("?claim=stale");
    history.flush();
    tick(10_000);
    assert.equal(history.getStats().failedWrites, 2);
    assert.equal(history.getStats().pending, true);
    if (trigger === "pagehide") window.dispatchEvent(new Event("pagehide"));
    else detach();
    assert.equal(history.hasPending(), false);
    tick(10_000);
    history.flush();
    assert.equal(attempts.length, 2);
  });

  test(`default bfcache ${trigger} clears debounce and cooldown timers across history instances`, (t) => {
    const { attempts, tick } = historyFixture(t, () => {
      throw new DOMException("Rate limited", "SecurityError");
    });
    stubGlobal(t, "performance", { now: Date.now });
    const schedule = t.mock.method(globalThis, "setTimeout");
    const clear = t.mock.method(globalThis, "clearTimeout");
    const retry = createSafeUrlHistory({ now: Date.now, minIntervalMs: 0 });
    retry.replace("?retry");
    const retryTimer = schedule.mock.calls.at(-1).result;
    const detach = attachBfcacheGuard();
    safeShallowReplaceUrl("?debounce");
    const debounceTimer = schedule.mock.calls.at(-1).result;
    assert.equal(attempts.length, 1);
    assert.ok(retry.getStats().pending && safeShallowReplaceUrl.getStats().pending);

    clear.mock.resetCalls();
    if (trigger === "pagehide") window.dispatchEvent(new Event("pagehide"));
    else detach();
    assert.deepEqual(new Set(clear.mock.calls.map(({ arguments: [id] }) => id)), new Set([retryTimer, debounceTimer]));
    assert.equal(retry.getStats().pending, false);
    assert.equal(safeShallowReplaceUrl.getStats().pending, false);
    tick(20_000);
    assert.equal(attempts.length, 1);
    detach();
    retry.dispose();
  });
}

test("a custom pagehide callback runs alongside default history cancellation", (t) => {
  const { attempts, tick } = historyFixture(t);
  const history = createSafeUrlHistory({ now: Date.now });
  const observed = [];
  const detach = installBfcacheAuthGuard({
    onPageHideCancel: () => observed.push(history.getStats().pending),
    onPersistedRestore: () => {},
  });
  history.replace("?hidden");
  window.dispatchEvent(new Event("pagehide"));
  assert.deepEqual(observed, [false]);
  tick(150);
  assert.equal(attempts.length, 0);
  window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  history.replace("?restored");
  tick(150);
  assert.equal(attempts.length, 1);
  history.replace("?unmounted");
  detach();
  tick(150);
  assert.equal(attempts.length, 1);
  assert.deepEqual(observed, [false]);
});

test("bfcache guard revalidates only persisted restores and cancels on every pagehide", (t) => {
  const page = new EventTarget();
  stubGlobal(t, "window", page);
  const calls = [];
  const dispose = installBfcacheAuthGuard({
    onPersistedRestore: () => calls.push("restore"),
    onPageHideCancel: () => calls.push("cancel"),
  });
  const emit = (name, persisted) =>
    page.dispatchEvent(Object.assign(new Event(name), { persisted }));
  emit("pageshow", false);
  emit("pageshow", "true");
  emit("pagehide", true);
  emit("pageshow", true);
  emit("pagehide", false);
  dispose();
  emit("pageshow", true);
  emit("pagehide", true);
  assert.deepEqual(calls, ["cancel", "restore", "cancel"]);
});

function ShortcutProbe({ useCommandBus, useCommandShortcuts }) {
  return { bus: useCommandBus(), shortcuts: useCommandShortcuts() };
}

test("the provider shares shortcut controls and runs customizable page lifecycle hooks", async (t) => {
  const componentUrl = new URL(
    "../src/components/CommandBusProvider.tsx",
    import.meta.url,
  );
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === componentUrl.href) {
        if (specifier === "next/navigation")
          return nextResolve(
            "data:text/javascript,export const useRouter = () => globalThis.commandTestRouter",
            context,
          );
        if (specifier.startsWith("@/lib/")) {
          return nextResolve(
            new URL(`../${specifier.slice(2)}.ts`, componentUrl).href,
            context,
          );
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url !== componentUrl.href) return nextLoad(url, context);
      const { code } = transform(readFileSync(componentUrl, "utf8"), {
        transforms: ["typescript", "jsx"],
        jsxRuntime: "automatic",
      });
      return { format: "module", source: code, shortCircuit: true };
    },
  });
  t.after(() => hooks.deregister());
  const { CommandBusProvider, useCommandBus, useCommandShortcuts } =
    await import(componentUrl.href);
  const lifecycle = [];
  const routes = [];
  const page = Object.assign(new EventTarget(), {
    localStorage: shortcutsStorage(),
    location: { reload: () => lifecycle.push("reload") },
  });
  stubGlobal(t, "window", page);
  stubGlobal(t, "commandTestRouter", { push: (href) => routes.push(href) });
  const react =
    React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  function mount(props) {
    const previous = react.H;
    const effects = [];
    let bus;
    let shortcuts;
    try {
      react.H = {
        useState: (initialize) => [initialize()],
        useEffect: (effect) => effects.push(effect),
      };
      const tree = CommandBusProvider(props);
      react.H.useContext = () => tree.props.value;
      ({ bus, shortcuts } = ShortcutProbe({
        useCommandBus,
        useCommandShortcuts,
      }));
    } finally {
      react.H = previous;
    }
    const cleanups = effects.map((effect) => effect());
    return {
      bus,
      shortcuts,
      dispose() {
        for (const cleanup of cleanups) cleanup();
      },
    };
  }
  const emit = (name, attributes = {}) =>
    page.dispatchEvent(
      Object.assign(new Event(name, { cancelable: true }), attributes),
    );

  const custom = mount({
    children: null,
    shortcutsEnabled: false,
    onPersistedRestore: () => lifecycle.push("restore"),
    onPageHideCancel: () => lifecycle.push("cancel"),
    clearSensitiveDom: () => lifecycle.push("clear"),
  });
  assert.equal(custom.shortcuts.isShortcutsEnabled(), false);
  assert.ok(
    !custom.bus
      .listWebMcpReadOnly()
      .some(({ id }) => id === "shortcuts.toggle"),
  );
  await custom.bus.dispatch("shortcuts.toggle");
  assert.equal(custom.shortcuts.isShortcutsEnabled(), true);
  emit("keydown", { key: "g" });
  assert.equal(emit("keydown", { key: "e" }), false);
  assert.deepEqual(routes, ["/portfolio"]);
  assert.equal(
    emit("keydown", { key: "?", code: "Slash", ctrlKey: true, shiftKey: true }),
    false,
  );
  assert.equal(custom.shortcuts.isShortcutsEnabled(), false);
  emit("keydown", { key: "g" });
  assert.equal(emit("keydown", { key: "e" }), true);
  assert.deepEqual(routes, ["/portfolio"]);
  custom.shortcuts.setShortcutsEnabled(true);
  assert.equal(page.localStorage.getItem("cp_shortcuts_disabled"), "false");
  emit("pagehide");
  emit("pageshow", { persisted: true });
  custom.dispose();
  emit("pagehide");
  emit("pageshow", { persisted: true });
  assert.deepEqual(lifecycle, ["cancel", "clear", "restore"]);
  assert.deepEqual(custom.bus.list(), []);

  const defaults = mount({ children: null });
  emit("pagehide");
  emit("pageshow", { persisted: true });
  defaults.dispose();
  assert.deepEqual(lifecycle, ["cancel", "clear", "restore", "reload"]);
});
