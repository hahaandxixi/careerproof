import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import {
  CdpClient,
  DEFAULT_VIEWPORTS,
  collectBrowserError,
  evaluateViewportReport,
  inspectRoute,
  parseCdpFrame,
  parseCliArgs,
  parseDevToolsEndpoint,
  resolveChromeExecutable,
  spawnChromium,
  stopChrome,
} from "../scripts/e2e-chromium-v2-check.mjs";

const script = fileURLToPath(new URL("../scripts/e2e-chromium-v2-check.mjs", import.meta.url));
const shellPath = ["chrome-headless-shell-win64", "chrome-headless-shell.exe"];
const chromePath = ["chrome-win64", "chrome.exe"];

test("CLI defaults, inline and separated base URLs, and help", () => {
  assert.deepEqual(parseCliArgs([]), { baseUrl: "http://127.0.0.1:3145", help: false });
  assert.deepEqual(parseCliArgs(["--base-url=http://localhost:4173/"]), { baseUrl: "http://localhost:4173", help: false });
  assert.deepEqual(parseCliArgs(["--base-url", "https://example.test", "-h"]), { baseUrl: "https://example.test", help: true });
});

test("CLI rejects invalid origins, missing values, and unknown flags", () => {
  for (const value of [
    "127.0.0.1:3145", "file:///tmp", "https://user@example.test", "https://example.test/path",
    "https://example.test/?q=1", "https://example.test/#fragment",
  ]) {
    assert.throws(() => parseCliArgs([`--base-url=${value}`]), /HTTP\(S\) origin/);
  }
  assert.throws(() => parseCliArgs(["--base-url"]), { code: "ERR_PARSE_ARGS_INVALID_OPTION_VALUE" });
  assert.throws(() => parseCliArgs(["--port=3145"]), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
});

test("viewport matrix contains the four requested sizes", () => {
  assert.deepEqual(DEFAULT_VIEWPORTS, [
    { width: 1920, height: 1080 },
    { width: 1280, height: 900 },
    { width: 960, height: 540 },
    { width: 480, height: 800 },
  ]);
});

test("Chromium resolver honors an override and detects complete Playwright installs", async t => {
  const root = await mkdtemp(join(tmpdir(), "careerproof-chromium-resolver-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const install = async (...parts) => {
    const path = join(root, ...parts);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "");
    return path;
  };
  const cache = "ms-playwright";
  const chrome = await install(cache, "chromium-1228", ...chromePath);
  const olderShell = await install(cache, "chromium_headless_shell-999", ...shellPath);
  const latestShell = await install(cache, "chromium_headless_shell-1228", ...shellPath);
  await mkdir(join(root, cache, "chromium_headless_shell-1300"));
  const env = { LOCALAPPDATA: root };
  assert.equal(resolveChromeExecutable({ ...env, CAREERPROOF_CHROME_PATH: olderShell }), olderShell);
  assert.throws(() => resolveChromeExecutable({ ...env, CAREERPROOF_CHROME_PATH: join(root, "missing.exe") }), /CAREERPROOF_CHROME_PATH/);
  assert.throws(() => resolveChromeExecutable({ ...env, CAREERPROOF_CHROME_PATH: root }), /CAREERPROOF_CHROME_PATH/);
  assert.equal(resolveChromeExecutable(env), latestShell);
  await Promise.all([rm(latestShell), rm(olderShell)]);
  assert.equal(resolveChromeExecutable(env), chrome);
  await rm(chrome);
  assert.throws(() => resolveChromeExecutable(env), /Chromium was not found/);
});

test("Chromium resolver finds standard Windows installs in isolated directories", async t => {
  const root = await mkdtemp(join(tmpdir(), "careerproof-chromium-install-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {};
  for (const key of ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"]) {
    env[key] = join(root, key);
    const executable = join(env[key], "Google", "Chrome", "Application", "chrome.exe");
    await mkdir(dirname(executable), { recursive: true });
    await writeFile(executable, "");
    assert.equal(resolveChromeExecutable(env), executable);
  }
});

function passingReport() {
  return {
    viewport: DEFAULT_VIEWPORTS[3],
    innerWidth: 480,
    innerHeight: 800,
    scrollWidth: 480,
    tokens: { "--diff-canvas": "#f7fafd", "--bg-night-canvas": "#0f1924" },
    motion: { mediaMatches: true, normalDuration: "0.14s, 0.12s", reducedDuration: "0s, 0s" },
    shortcuts: { inputSuppressed: true, textboxSuppressed: true, toggleWorked: true, disabledChordIgnored: true, chordActive: true },
    browserErrors: [],
  };
}

test("viewport report accepts exact-width layout and zero reduced-motion durations", () => {
  assert.deepEqual(evaluateViewportReport(passingReport()), { passed: true, failures: [] });
});

test("viewport report independently fails overflow, browser errors, and nonzero reduced motion", () => {
  const cases = [
    [{ scrollWidth: 481 }, /horizontal overflow: scrollWidth 481 > innerWidth 480/],
    [{ browserErrors: ["console.error: hydration failed"] }, /console.error: hydration failed/],
    [{ browserErrors: ["uncaught exception: Error: broken"] }, /uncaught exception: Error: broken/],
    [{ motion: { ...passingReport().motion, reducedDuration: "0s, 0.001s" } }, /reduced motion: expected/],
  ];
  for (const [override, expected] of cases) {
    const result = evaluateViewportReport({ ...passingReport(), ...override });
    assert.equal(result.passed, false);
    assert.equal(result.failures.length, 1);
    assert.match(result.failures[0], expected);
  }
});

test("viewport report requires geometry, both tokens, a real motion probe, and keyboard coverage", () => {
  const report = passingReport();
  report.innerHeight = 801;
  report.tokens["--diff-canvas"] = "";
  delete report.tokens["--bg-night-canvas"];
  report.motion = { mediaMatches: false, normalDuration: "0s", reducedDuration: "0s" };
  report.shortcuts = { inputSuppressed: false, textboxSuppressed: false, toggleWorked: false, chordActive: false };
  const result = evaluateViewportReport(report);
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures, [
    "viewport mismatch: expected 480x800, got 480x801",
    "missing CSS token --diff-canvas",
    "missing CSS token --bg-night-canvas",
    "motion control has no baseline transition: 0s",
    "reduced motion: expected media match and transition duration 0s, got 0s (media matches: false)",
    "g h was not suppressed inside a focused input",
    'g h was not suppressed inside a focused role="textbox"',
    "Ctrl+Shift+/ did not disable and restore CommandBus shortcuts",
    "g h was intercepted or changed the page while shortcuts were disabled",
    "g h did not activate after shortcuts were restored",
  ]);
});

// Run the actual CDP page expressions against a small interactive document.
function mockRoute({ hydratedWidth = 480, disabledFault } = {}) {
  const viewport = DEFAULT_VIEWPORTS[3];
  const baseUrl = "http://frontend.test";
  const location = new URL(baseUrl);
  const navigation = new EventTarget();
  const storage = new Map();
  const keys = [];
  const samples = [];
  let hydrated = false;
  let dialog = false;
  let reduced = false;
  let prefix;
  let pendingNavigation;
  let framesUntilNavigation = 1;
  const element = () => Object.assign(new EventTarget(), {
    focus() { document.activeElement = this; },
    append() {}, setAttribute() {}, remove() {},
  });
  const main = element();
  const input = element();
  main.querySelector = () => input;
  main.addEventListener("keydown", event => {
    const preference = "cp_shortcuts_disabled";
    if (event.ctrlKey && event.shiftKey && event.code === "Slash") {
      storage.set(preference, String(storage.get(preference) !== "true"));
      event.preventDefault();
      return;
    }
    const disabled = storage.get(preference) === "true";
    keys.push([event.key, disabled]);
    if (disabled) {
      if (disabledFault === "intercept" && event.key === "g") event.preventDefault();
      if (disabledFault === "navigate" && event.key === "h") pendingNavigation = "/demo";
      if (disabledFault === "delayed navigation" && event.key === "h") {
        setTimeout(() => {
          pendingNavigation = "/demo/heatmap";
          framesUntilNavigation = 2;
        }, 10);
      }
      if (disabledFault === "pending navigation" && event.key === "h") {
        navigation.dispatchEvent(new Event("navigate"));
      }
    } else if (prefix === "g" && event.key === "h") {
      event.preventDefault();
      pendingNavigation = "/demo/heatmap";
    }
    prefix = event.key;
  });
  const document = {
    fonts: { ready: Promise.resolve() },
    documentElement: { get scrollWidth() { samples.push(["width", hydrated, dialog]); return hydrated ? hydratedWidth : 480; } },
    createElement: element,
    querySelector(selector) {
      switch (selector) {
        case ".quick-command-trigger": return { click() { hydrated = true; dialog = true; } };
        case ".quick-command-close": return { click() { dialog = false; } };
        case ".quick-command-input":
        case ".quick-command-dialog": return dialog ? input : null;
        case "#main-content": return main;
        case "#home-title": return location.pathname === "/" ? main : null;
        case "[data-public-report-example]": return location.pathname === "/demo/heatmap" ? main : null;
        default: return input;
      }
    },
  };
  const page = {
    document, location,
    window: { innerWidth: viewport.width, innerHeight: viewport.height, navigation },
    setTimeout,
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    KeyboardEvent: class extends Event {
      constructor(type, options) {
        super(type, options);
        Object.assign(this, { key: options.key, code: options.code, ctrlKey: options.ctrlKey, shiftKey: options.shiftKey });
      }
    },
    requestAnimationFrame(callback) {
      if (pendingNavigation && --framesUntilNavigation === 0) {
        location.pathname = pendingNavigation;
        pendingNavigation = undefined;
        framesUntilNavigation = 1;
      }
      callback();
    },
    getComputedStyle() {
      samples.push(["style", hydrated, dialog]);
      return { getPropertyValue: () => "#101010", transitionDuration: reduced ? "0s" : "0.2s" };
    },
    matchMedia() { samples.push(["motion", hydrated, dialog]); return { matches: reduced }; },
  };
  const cdp = new EventEmitter();
  cdp.send = async (method, params, sessionId) => {
    if (method === "Target.createTarget") return { targetId: "target" };
    if (method === "Target.attachToTarget") return { sessionId: "session" };
    if (method === "Page.navigate") {
      const loaderId = "loader";
      cdp.emit("event", { sessionId, method: "Network.responseReceived", params: {
        loaderId, type: "Document", response: { status: 200, url: params.url },
      } });
      cdp.emit("event", { sessionId, method: "Page.lifecycleEvent", params: { loaderId, name: "load" } });
      return { loaderId };
    }
    if (method === "Emulation.setEmulatedMedia") reduced = params.features[0].value === "reduce";
    if (method === "Runtime.evaluate") {
      page.requestAnimationFrame(() => {});
      return { result: { value: await runInNewContext(params.expression, page) } };
    }
  };
  return { run: () => inspectRoute(cdp, baseUrl, "/", viewport, AbortSignal.timeout(2000)), keys, samples, location };
}

test("route checks measure hydrated layout, styles and motion, then exercise the chord off and on", async () => {
  const { run, samples, keys, location } = mockRoute({ hydratedWidth: 481 });
  const report = await run();
  assert.deepEqual(report.failures, ["horizontal overflow: scrollWidth 481 > innerWidth 480"]);
  assert.deepEqual(new Set(samples.map(([metric]) => metric)), new Set(["width", "style", "motion"]));
  assert.ok(samples.every(([, hydrated, dialog]) => hydrated && !dialog));
  assert.deepEqual(keys, [["g", true], ["h", true], ["g", false], ["h", false]]);
  assert.equal(location.pathname, "/demo/heatmap");
});

for (const fault of ["intercept", "navigate", "delayed navigation", "pending navigation"]) {
  test(`disabled shortcuts reject ${fault} before probing the enabled chord`, async () => {
    const { run, keys } = mockRoute({ disabledFault: fault });
    const report = await run();
    assert.deepEqual(report.failures, ["g h was intercepted or changed the page while shortcuts were disabled"]);
    assert.deepEqual(keys, [["g", true], ["h", true]]);
  });
}

async function mockBrowserScript(t) {
  const root = await mkdtemp(join(tmpdir(), "careerproof mock browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "mock browser.cjs");
  await writeFile(script, `
    if (process.argv[2] === "renderer") {
      setTimeout(() => {}, 30_000);
    } else {
      if (process.platform === "win32") {
        const renderer = require("node:child_process").spawn(process.execPath, [__filename, "renderer"], {
          stdio: "ignore", windowsHide: true,
        });
        process.stderr.write("browser=" + process.pid + " renderer=" + renderer.pid + "\\n");
        renderer.unref();
      }
      if (process.argv[2] === "hold") setTimeout(() => {}, 30_000);
      else process.exitCode = 7;
    }
  `);
  return script;
}

test("a mock browser can exit before cleanup and leave no running Windows renderer", async t => {
  const script = await mockBrowserScript(t);
  const child = spawnChromium(process.execPath, [script]);
  const exited = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const [code] = await exited;
  assert.equal(code, 7, stderr);
  await stopChrome({ child, exited });
  if (process.platform === "win32") {
    assert.match(stderr, /renderer=(\d+)/);
    const pid = Number(stderr.match(/renderer=(\d+)/)[1]);
    await assertGone(pid);
  }
});

async function assertGone(pid) {
  // Job termination and the launcher's exit notification can arrive in either order.
  for (let i = 0; i < 20; i++) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      assert.equal(error.code, "ESRCH");
      return;
    }
    await delay(25);
  }
  assert.fail(`process ${pid} survived Windows job teardown`);
}

if (process.platform === "win32") {
  test("killing the parent Node process tears down its launcher, browser and renderer", async t => {
    const browserScript = await mockBrowserScript(t);
    const owner = spawn(process.execPath, ["--input-type=module", "-e", `
      import { spawnChromium } from ${JSON.stringify(pathToFileURL(script).href)};
      const child = spawnChromium(process.execPath, [${JSON.stringify(browserScript)}, "hold"]);
      process.send(child.pid);
      child.stderr.pipe(process.stdout);
    `], { stdio: ["ignore", "pipe", "inherit", "ipc"], windowsHide: true });
    const exited = once(owner, "exit");
    const lines = createInterface({ input: owner.stdout });
    const signal = AbortSignal.timeout(15_000);
    let launcherPid;
    try {
      const [[line]] = await Promise.all([
        once(lines, "line", { signal }),
        once(owner, "message", { signal }).then(([pid]) => { launcherPid = pid; }),
      ]);
      const processes = /^browser=(\d+) renderer=(\d+)$/.exec(line);
      assert.ok(processes, line);
      const pids = [launcherPid, Number(processes[1]), Number(processes[2])];
      for (const pid of pids) process.kill(pid, 0);
      assert.ok(owner.kill("SIGKILL"));
      await exited;
      await Promise.all(pids.map(assertGone));
      launcherPid = undefined;
    } finally {
      lines.close();
      owner.kill();
      await exited;
      // Even a broken parent monitor must not leave the test's Windows job alive.
      if (launcherPid) {
        try { process.kill(launcherPid); } catch (error) {
          if (error.code !== "ESRCH") throw error;
        }
      }
    }
  });
}

test("CDP frame parsing handles text and binary events and rejects malformed payloads", () => {
  const frame = { sessionId: "page-1", method: "Page.lifecycleEvent", params: { name: "load" } };
  const content = JSON.stringify(frame);
  assert.deepEqual(parseCdpFrame(content), frame);
  assert.deepEqual(parseCdpFrame(new TextEncoder().encode(content).buffer), frame);
  assert.throws(() => parseCdpFrame("{"));
  assert.throws(() => parseCdpFrame("{}"), /Invalid CDP/);
});

test("DevTools endpoint parsing waits for the complete stderr line", () => {
  const url = "ws://127.0.0.1:51123/devtools/browser/a-b";
  const prefix = "Chrome startup log\r\nDevTools listening on ";
  assert.equal(parseDevToolsEndpoint(prefix + url.slice(0, -2)), undefined);
  assert.equal(parseDevToolsEndpoint(prefix + url + "\r\nLater log"), url);
  assert.equal(parseDevToolsEndpoint("unrelated stderr"), undefined);
});

class MockSocket extends EventTarget {
  sent = [];

  send(text) {
    this.sent.push(JSON.parse(text));
  }

  receive(frame) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }

  close() {
    this.dispatchEvent(new Event("close"));
  }
}

test("CDP client routes session events and resolves out-of-order replies by ID", async () => {
  const socket = new MockSocket();
  const client = new CdpClient(socket);
  const events = [];
  client.on("event", frame => events.push(frame));
  const first = client.send("Page.enable", {}, "page-1");
  const second = client.send("Runtime.evaluate", { expression: "1" }, "page-1");
  assert.deepEqual(socket.sent, [
    { id: 1, method: "Page.enable", params: {}, sessionId: "page-1" },
    { id: 2, method: "Runtime.evaluate", params: { expression: "1" }, sessionId: "page-1" },
  ]);
  const event = { sessionId: "page-1", method: "Page.lifecycleEvent", params: { name: "load" } };
  socket.receive(event);
  socket.receive({ id: 2, result: { result: { value: 1 } } });
  socket.receive({ id: 1, result: {} });
  assert.deepEqual(await Promise.all([first, second]), [{}, { result: { value: 1 } }]);
  assert.deepEqual(events, [event]);
  client.close();
});

test("CDP command errors, timeout, and disconnect fail pending work", async () => {
  const socket = new MockSocket();
  const client = new CdpClient(socket);
  const unsupported = client.send("Unsupported.method");
  socket.receive({ id: 1, error: { code: -32601, message: "Method not found" } });
  await assert.rejects(unsupported, /Unsupported.method: Method not found \(-32601\)/);
  await assert.rejects(client.send("Page.enable", {}, undefined, 5), /CDP command timed out: Page.enable/);
  const pending = client.send("Target.closeTarget");
  socket.close();
  await assert.rejects(pending, /CDP WebSocket closed/);
  await assert.rejects(client.send("Browser.close"), /CDP WebSocket closed/);
});

test("browser errors include exceptions, console errors and failed resources", () => {
  const exceptionDetails = { exception: { description: "Error: broken" } };
  assert.equal(collectBrowserError({ method: "Runtime.exceptionThrown", params: { exceptionDetails } }), "uncaught exception: Error: broken");
  const params = { type: "error", args: [{ value: "Hydration" }, { value: 400 }] };
  assert.equal(collectBrowserError({ method: "Runtime.consoleAPICalled", params }), "console.error: Hydration 400");
  assert.equal(collectBrowserError({ method: "Runtime.consoleAPICalled", params: { ...params, type: "warning" } }), null);
  const entry = { level: "error", text: "Failed to load resource", url: "http://127.0.0.1:3145/api" };
  assert.equal(collectBrowserError({ method: "Log.entryAdded", params: { entry } }), "browser console error: Failed to load resource (http://127.0.0.1:3145/api)");
});

test("the standalone script uses Node built-ins and help starts without Chromium", async () => {
  const source = await readFile(script, "utf8");
  const imports = [...source.matchAll(/(?:\bfrom\s+|\bimport\s*(?:\(\s*)?)["']([^"']+)["']/g)];
  assert.ok(imports.length > 0);
  for (const [, specifier] of imports) assert.ok(isBuiltin(specifier), specifier);
  const syntax = spawnSync(process.execPath, ["--check", script], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.error?.message ?? syntax.stderr);
  assert.equal(syntax.stdout, "");
  const help = spawnSync(process.execPath, [script, "--help"], {
    encoding: "utf8",
    env: { ...process.env, CAREERPROOF_CHROME_PATH: "deliberately-invalid-path" },
  });
  assert.equal(help.status, 0, help.error?.message ?? help.stderr);
  assert.match(help.stdout, /^Usage: node scripts\/e2e-chromium-v2-check\.mjs/);
  assert.equal(help.stderr, "");
});
