import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

export const DEFAULT_VIEWPORTS = [
  { width: 1920, height: 1080 },
  { width: 1280, height: 900 },
  { width: 960, height: 540 },
  { width: 480, height: 800 },
];

const DEFAULT_BASE_URL = "http://127.0.0.1:3145";
const TOKENS = ["--diff-canvas", "--bg-night-canvas"];
const ROUTES = {
  "/": "#home-title",
  "/demo/heatmap": "[data-public-report-example]",
  "/demo": ".case-library-page h1",
  "/login": 'form input[autocomplete="email"]',
};
const MOTION_CONTROL = "#main-content .btn, #main-content .btn-secondary";
const DISABLED_CHORD_FAILURE = "g h was intercepted or changed the page while shortcuts were disabled";
const TIMEOUT_MS = 15_000;

export function parseCliArgs(args = process.argv.slice(2)) {
  const { values } = parseArgs({
    args,
    options: {
      "base-url": { type: "string", default: DEFAULT_BASE_URL },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const url = URL.parse(values["base-url"]);
  if (!url || !["http:", "https:"].includes(url.protocol) ||
      url.username || url.password || url.href !== `${url.origin}/`) {
    throw new Error("--base-url must be an HTTP(S) origin such as " + DEFAULT_BASE_URL);
  }
  return { baseUrl: url.origin, help: values.help };
}

export function resolveChromeExecutable(env = process.env) {
  const isExecutableFile = path => existsSync(path) && statSync(path).isFile();
  if (env.CAREERPROOF_CHROME_PATH) {
    const executable = env.CAREERPROOF_CHROME_PATH;
    if (!isAbsolute(executable) || !isExecutableFile(executable)) {
      throw new Error("CAREERPROOF_CHROME_PATH must point to an existing absolute executable path: " + executable);
    }
    return executable;
  }

  const cache = env.LOCALAPPDATA && join(env.LOCALAPPDATA, "ms-playwright");
  if (cache) {
    let entries = [];
    try {
      entries = readdirSync(cache, { withFileTypes: true });
    } catch (error) {
      if (!["ENOENT", "EACCES", "EPERM"].includes(error.code)) throw error;
      // A machine-wide Chrome install is still usable if the user cache is unavailable.
    }
    const directories = entries
      .filter(entry => entry.isDirectory() && /^chromium(?:_headless_shell)?-\d+$/.test(entry.name))
      .map(entry => entry.name)
      .sort((left, right) => Number(right.split("-")[1]) - Number(left.split("-")[1]));
    for (const prefix of ["chromium_headless_shell-", "chromium-"]) {
      const suffix = prefix === "chromium_headless_shell-"
        ? ["chrome-headless-shell-win64", "chrome-headless-shell.exe"]
        : ["chrome-win64", "chrome.exe"];
      for (const directory of directories.filter(name => name.startsWith(prefix))) {
        const executable = join(cache, directory, ...suffix);
        if (isExecutableFile(executable)) return executable;
      }
    }
  }
  for (const directory of [env.LOCALAPPDATA, env.ProgramFiles, env["ProgramFiles(x86)"]]) {
    if (!directory) continue;
    const executable = join(directory, "Google", "Chrome", "Application", "chrome.exe");
    if (isExecutableFile(executable)) return executable;
  }
  throw new Error("Chromium was not found. Set CAREERPROOF_CHROME_PATH to chrome.exe or chrome-headless-shell.exe.");
}

function isZeroDuration(duration) {
  return /^0s(?:,\s*0s)*$/.test(duration);
}

export function evaluateViewportReport(report) {
  const failures = [];
  if (report.innerWidth !== report.viewport.width || report.innerHeight !== report.viewport.height) {
    failures.push(`viewport mismatch: expected ${report.viewport.width}x${report.viewport.height}, got ${report.innerWidth}x${report.innerHeight}`);
  }
  if (!(report.scrollWidth <= report.innerWidth)) {
    failures.push(`horizontal overflow: scrollWidth ${report.scrollWidth} > innerWidth ${report.innerWidth}`);
  }
  for (const token of TOKENS) {
    if (!report.tokens[token]?.trim()) failures.push(`missing CSS token ${token}`);
  }
  if (report.motion.normalDuration == null || isZeroDuration(report.motion.normalDuration)) {
    failures.push(`motion control has no baseline transition: ${report.motion.normalDuration}`);
  }
  if (!report.motion.mediaMatches || !isZeroDuration(report.motion.reducedDuration)) {
    failures.push(`reduced motion: expected media match and transition duration 0s, got ${report.motion.reducedDuration} (media matches: ${report.motion.mediaMatches})`);
  }
  if (!report.shortcuts.inputSuppressed) failures.push("g h was not suppressed inside a focused input");
  if (!report.shortcuts.textboxSuppressed) failures.push('g h was not suppressed inside a focused role="textbox"');
  if (!report.shortcuts.toggleWorked) failures.push("Ctrl+Shift+/ did not disable and restore CommandBus shortcuts");
  if (!report.shortcuts.disabledChordIgnored) failures.push(DISABLED_CHORD_FAILURE);
  if (!report.shortcuts.chordActive) failures.push("g h did not activate after shortcuts were restored");
  failures.push(...report.browserErrors);
  return { passed: failures.length === 0, failures };
}

export function parseCdpFrame(data) {
  const payload = typeof data === "string" ? data : new TextDecoder().decode(data);
  const frame = JSON.parse(payload);
  if (!frame || (!Number.isInteger(frame.id) && typeof frame.method !== "string")) {
    throw new Error("Invalid CDP response or event");
  }
  return frame;
}

export class CdpClient extends EventEmitter {
  #socket;
  #pending = new Map();
  #nextId = 0;
  #failure;

  constructor(socket) {
    super();
    this.#socket = socket;
    socket.addEventListener("message", event => {
      let frame;
      try {
        frame = parseCdpFrame(event.data);
      } catch (error) {
        this.#disconnect(new Error("Could not parse a CDP frame", { cause: error }));
        this.close();
        return;
      }
      if (Number.isInteger(frame.id)) {
        const pending = this.#pending.get(frame.id);
        if (pending && frame.error) {
          pending.reject(new Error(`${pending.method}: ${frame.error.message} (${frame.error.code})`));
        } else {
          pending?.resolve(frame.result);
        }
      } else {
        this.emit("event", frame);
      }
    });
    socket.addEventListener("close", () => this.#disconnect(new Error("CDP WebSocket closed")));
    socket.addEventListener("error", () => this.#disconnect(new Error("CDP WebSocket failed")));
  }

  #disconnect(error) {
    this.#failure ??= error;
    for (const pending of this.#pending.values()) pending.reject(this.#failure);
  }

  async send(method, params = {}, sessionId, timeoutMs = TIMEOUT_MS) {
    if (this.#failure) throw this.#failure;
    const id = ++this.#nextId;
    const { promise, resolve, reject } = Promise.withResolvers();
    const timer = setTimeout(() => reject(new Error(`CDP command timed out: ${method}`)), timeoutMs);
    this.#pending.set(id, { method, resolve, reject });
    try {
      this.#socket.send(JSON.stringify({ id, method, params, sessionId }));
      return await promise;
    } finally {
      clearTimeout(timer);
      this.#pending.delete(id);
    }
  }

  close() {
    this.#socket.close();
  }
}

export function collectBrowserError({ method, params }) {
  if (method === "Runtime.exceptionThrown") {
    const details = params.exceptionDetails;
    return `uncaught exception: ${details.exception?.description ?? details.text}`;
  }
  if (method === "Runtime.consoleAPICalled" && ["error", "assert"].includes(params.type)) {
    const message = params.args.map(arg => arg.description ?? arg.value ?? arg.unserializableValue ?? arg.type);
    return `console.${params.type}: ${message.join(" ")}`;
  }
  if (method === "Log.entryAdded" && params.entry.level === "error") {
    return `browser console error: ${params.entry.text}${params.entry.url ? ` (${params.entry.url})` : ""}`;
  }
  return null;
}

export function parseDevToolsEndpoint(stderr) {
  return stderr.match(/^DevTools listening on (ws:\/\/\S+)\r?\n/m)?.[1];
}

async function waitFor(check, description, signal, timeoutMs = TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  do {
    signal.throwIfAborted();
    const result = await check();
    if (result) return result;
    await delay(50, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${description}`);
}

async function connect(url, signal) {
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  const closed = new AbortController();
  const fail = () => closed.abort(new Error("CDP WebSocket could not connect"));
  socket.addEventListener("error", fail, { once: true });
  socket.addEventListener("close", fail, { once: true });
  try {
    await once(socket, "open", { signal: AbortSignal.any([signal, closed.signal, AbortSignal.timeout(TIMEOUT_MS)]) });
    return new CdpClient(socket);
  } catch (error) {
    socket.close();
    throw new Error("Failed to open the Chromium CDP WebSocket", { cause: error });
  } finally {
    socket.removeEventListener("error", fail);
    socket.removeEventListener("close", fail);
  }
}

// Windows closes the job's only handle when this launcher exits. The browser
// inherits job membership at creation, as do renderers and other descendants.
// This also covers startup failures, before there is any CDP connection.
const windowsJobLauncher = `
$ErrorActionPreference = 'Stop'
# Open the Node process handle before starting Chrome. The handle remains tied
# to this process even if Windows subsequently reuses its PID.
$parent = [Diagnostics.Process]::GetProcessById([int]$env:CP_E2E_PARENT_PID)
$parentHandle = $parent.Handle
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;

public static class ChromeJob {
    [StructLayout(LayoutKind.Sequential)]
    struct BasicLimits {
        public long ProcessTime, JobTime;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public BasicLimits Basic;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, IntPtr name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimits limits, uint size);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForMultipleObjects(uint count, IntPtr[] handles, bool waitAll, uint timeout);

    public static bool BrowserExitedFirst(IntPtr parent, IntPtr browser) {
        uint result = WaitForMultipleObjects(2, new[] { parent, browser }, false, uint.MaxValue);
        if (result == 0) return false; // Parent exited, possibly alongside Chrome.
        if (result == 1) return true;
        throw new Win32Exception();
    }

    public static void AttachLauncher() {
        // Keep this non-inheritable handle until the launcher process itself exits.
        IntPtr job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        if (job == IntPtr.Zero) throw new Win32Exception();
        var limits = new ExtendedLimits();
        limits.Basic.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
            throw new Win32Exception();
    }
}
'@
[ChromeJob]::AttachLauncher()
if ($parent.HasExited) { exit 1 }
$browser = Start-Process -FilePath $env:CP_E2E_EXE -ArgumentList $env:CP_E2E_ARGS -NoNewWindow -PassThru
if (-not [ChromeJob]::BrowserExitedFirst($parentHandle, $browser.Handle)) { exit 1 }
exit $browser.ExitCode
`;

export function spawnChromium(executable, args) {
  const options = { stdio: ["ignore", "ignore", "pipe"], windowsHide: true };
  if (process.platform !== "win32") return spawn(executable, args, options);

  // Chrome switches and the generated profile path contain no quotes or trailing backslashes.
  const argumentList = args.map(arg => `"${arg}"`).join(" ");
  return spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsJobLauncher], {
    ...options,
    env: { ...process.env, CP_E2E_PARENT_PID: String(process.pid), CP_E2E_EXE: executable, CP_E2E_ARGS: argumentList },
  });
}

function startChrome(executable, profile) {
  const child = spawnChromium(executable, [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--disable-background-networking",
    "--no-first-run",
    "--no-default-browser-check",
    "about:blank",
  ]);
  let stderr = "";
  let endpoint;
  let exitReason;
  child.stderr.setEncoding("utf8").on("data", chunk => {
    stderr = (stderr + chunk).slice(-8192);
    endpoint ??= parseDevToolsEndpoint(stderr);
  });
  const exited = new Promise(resolveExit => {
    child.once("exit", (code, signal) => {
      exitReason = `exit code ${code ?? signal}`;
      resolveExit();
    });
    child.once("error", error => {
      exitReason = error.message;
      resolveExit();
    });
  });
  return {
    child,
    exited,
    async endpoint(signal) {
      try {
        return await waitFor(async () => {
          if (exitReason) throw new Error(`Chromium stopped: ${exitReason}`);
          if (endpoint) return endpoint;
          // Full Chrome records the ephemeral endpoint even when stderr is unavailable.
          try {
            const activePort = await readFile(join(profile, "DevToolsActivePort"), "utf8");
            const [port, browserPath] = activePort.trim().split(/\r?\n/);
            if (/^\d+$/.test(port) && /^\/devtools\/browser\/[\da-f-]{36}$/i.test(browserPath)) {
              return `ws://127.0.0.1:${port}${browserPath}`;
            }
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }, "Chromium's DevTools WebSocket", signal);
      } catch (error) {
        throw new Error(`${error.message}${stderr.trim() ? `\n${stderr.trim()}` : ""}`, { cause: error });
      }
    },
  };
}

export async function stopChrome(chrome, cdp) {
  try {
    if (cdp) {
      // Chromium may close the socket before acknowledging Browser.close.
      await cdp.send("Browser.close", {}, undefined, 2000).catch(() => {});
      cdp.close();
    }
  } finally {
    if (chrome) {
      const { child, exited } = chrome;
      const didExit = exited.then(() => true);
      if (!await Promise.race([didExit, delay(cdp ? 2000 : 0, false, { ref: false })])) {
        // On Windows this terminates the job owner, closing its sole job handle.
        child.kill();
        if (!await Promise.race([didExit, delay(5000, false, { ref: false })])) {
          throw new Error("Chromium did not exit after termination");
        }
      }
    }
  }
}

async function evaluate(send, fn, ...args) {
  const { result, exceptionDetails } = await send("Runtime.evaluate", {
    expression: `(${fn.toString()})(${args.map(arg => JSON.stringify(arg)).join(",")})`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (exceptionDetails) {
    throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
  }
  return result.value;
}

async function waitForHydration(send, signal) {
  // Opening and dismissing the shared React palette requires live event handlers.
  await waitFor(() => evaluate(send, () => {
    const input = document.querySelector(".quick-command-input");
    if (input) return true;
    document.querySelector(".quick-command-trigger")?.click();
    return false;
  }), "hydrated quick-command input", signal);
  await evaluate(send, () => document.querySelector(".quick-command-close").click());
  await waitFor(() => evaluate(send, () => !document.querySelector(".quick-command-dialog")), "quick-command dialog to close", signal);
}

async function keyboardReport(send) {
  return evaluate(send, async disabledChordFailure => {
    function pressChord(element) {
      element.focus({ preventScroll: true });
      if (document.activeElement !== element) return null;
      return ["g", "h"].map(key => element.dispatchEvent(new KeyboardEvent("keydown", {
        key, bubbles: true, cancelable: true, composed: true,
      })));
    }
    const main = document.querySelector("#main-content");
    // Probe outside the palette because modal dialogs also suppress character chords.
    const fixture = document.createElement("div");
    const input = main.querySelector('input:not([type="hidden"]):not(:disabled)') ??
      fixture.appendChild(document.createElement("input"));
    const textbox = document.createElement("div");
    textbox.setAttribute("role", "textbox");
    textbox.tabIndex = 0;
    fixture.append(textbox);
    main.append(fixture);

    const initialUrl = location.href;
    const preference = "cp_shortcuts_disabled";
    const before = localStorage.getItem(preference);
    try {
      const inputSuppressed = pressChord(input)?.every(Boolean);
      const textboxSuppressed = pressChord(textbox)?.every(Boolean);
      await new Promise(requestAnimationFrame);
      const stayedOnPage = location.href === initialUrl;

      main.focus({ preventScroll: true });
      const toggle = () => document.activeElement === main && !main.dispatchEvent(new KeyboardEvent("keydown", {
        key: "?", code: "Slash", ctrlKey: true, shiftKey: true,
        bubbles: true, cancelable: true, composed: true,
      }));
      const disabled = toggle() && localStorage.getItem(preference) === "true";
      if (disabled) {
        let navigated = false;
        const onNavigate = () => { navigated = true; };
        window.navigation?.addEventListener("navigate", onNavigate);
        try {
          const uncanceled = pressChord(main)?.every(Boolean);
          await new Promise(resolve => setTimeout(resolve, 50));
          await new Promise(requestAnimationFrame);
          await new Promise(requestAnimationFrame);
          if (!uncanceled || navigated || location.href !== initialUrl || localStorage.getItem(preference) !== "true") {
            throw new Error(disabledChordFailure);
          }
        } finally {
          window.navigation?.removeEventListener("navigate", onNavigate);
        }
      }
      const restored = toggle() && localStorage.getItem(preference) === "false";
      const chordActive = restored && pressChord(main)?.[1] === false;
      return {
        inputSuppressed: before !== "true" && inputSuppressed && stayedOnPage,
        textboxSuppressed: before !== "true" && textboxSuppressed && stayedOnPage,
        toggleWorked: disabled && restored,
        disabledChordIgnored: disabled,
        chordActive,
      };
    } finally {
      fixture.remove();
      if (before === null) localStorage.removeItem(preference);
      else localStorage.setItem(preference, before);
    }
  }, DISABLED_CHORD_FAILURE);
}

export async function inspectRoute(cdp, baseUrl, route, viewport, signal) {
  signal.throwIfAborted();
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  try {
    const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
    const send = (method, params) => cdp.send(method, params, sessionId);
    const documentResponses = new Map();
    const loaded = new Set();
    const browserErrors = [];
    const onEvent = frame => {
      if (frame.sessionId !== sessionId) return;
      const { method, params } = frame;
      if (method === "Page.lifecycleEvent" && params.name === "load") loaded.add(params.loaderId);
      if (method === "Network.responseReceived" && params.type === "Document") {
        documentResponses.set(params.loaderId, params.response);
      }
      const error = collectBrowserError(frame);
      if (error) browserErrors.push(error);
    };
    cdp.on("event", onEvent);
    try {
      await Promise.all(["Page.enable", "Runtime.enable", "Log.enable", "Network.enable"].map(method => send(method)));
      await send("Page.setLifecycleEventsEnabled", { enabled: true });
      await send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 1, mobile: false });
      const setMotion = value => send("Emulation.setEmulatedMedia", {
        features: [{ name: "prefers-reduced-motion", value }],
      });
      await setMotion("no-preference");
      const url = new URL(route, baseUrl);
      const { loaderId, errorText } = await send("Page.navigate", { url: url.href });
      if (errorText) throw new Error(`Navigation failed: ${errorText}`);
      await waitFor(() => loaded.has(loaderId), `load of ${url.href}`, signal);
      const response = documentResponses.get(loaderId);
      if (!response || response.status !== 200 || new URL(response.url).href !== url.href) {
        throw new Error(`Expected HTTP 200 at ${url.href}, got ${response ? `${response.status} at ${response.url}` : "no document response"}`);
      }
      await waitFor(() => evaluate(send, marker => Boolean(document.querySelector(marker)), ROUTES[route]), `route marker ${ROUTES[route]}`, signal);
      await waitForHydration(send, signal);
      const layout = await evaluate(send, async (marker, tokenNames, motionSelector) => {
        await document.fonts.ready;
        await new Promise(requestAnimationFrame);
        if (!document.querySelector(marker)) throw new Error(`Missing route marker: ${marker}`);
        const root = document.documentElement;
        const style = getComputedStyle(root);
        const control = document.querySelector(motionSelector);
        return {
          scrollWidth: root.scrollWidth,
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          tokens: Object.fromEntries(tokenNames.map(token => [token, style.getPropertyValue(token).trim()])),
          normalDuration: control && getComputedStyle(control).transitionDuration,
        };
      }, ROUTES[route], TOKENS, MOTION_CONTROL);
      await setMotion("reduce");
      const motion = await evaluate(send, selector => {
        const control = document.querySelector(selector);
        return {
          mediaMatches: matchMedia("(prefers-reduced-motion: reduce)").matches,
          reducedDuration: control && getComputedStyle(control).transitionDuration,
        };
      }, MOTION_CONTROL);
      const shortcuts = await keyboardReport(send);
      if (shortcuts.chordActive) {
        await waitFor(() => evaluate(send, marker =>
          location.pathname === "/demo/heatmap" && Boolean(document.querySelector(marker)), ROUTES["/demo/heatmap"]),
        "g h to open /demo/heatmap", signal);
      }
      return evaluateViewportReport({
        ...layout, viewport, motion: { ...motion, normalDuration: layout.normalDuration }, shortcuts, browserErrors,
      });
    } catch (error) {
      return { passed: false, failures: [error.message, ...browserErrors] };
    } finally {
      cdp.off("event", onEvent);
    }
  } finally {
    await cdp.send("Target.closeTarget", { targetId });
  }
}

async function run({ baseUrl }, signal) {
  const executable = resolveChromeExecutable();
  const profile = await mkdtemp(join(tmpdir(), "careerproof-chromium-v2-"));
  let chrome;
  let cdp;
  let failures = 0;
  try {
    chrome = startChrome(executable, profile);
    cdp = await connect(await chrome.endpoint(signal), signal);
    for (const viewport of DEFAULT_VIEWPORTS) {
      for (const route of Object.keys(ROUTES)) {
        signal.throwIfAborted();
        const label = `${viewport.width}x${viewport.height} ${route}`;
        let report;
        try {
          report = await inspectRoute(cdp, baseUrl, route, viewport, signal);
        } catch (error) {
          report = { passed: false, failures: [error.message] };
        }
        if (report.passed) {
          console.log(`PASS ${label}`);
        } else {
          failures++;
          console.error(`FAIL ${label}\n  ${report.failures.join("\n  ")}`);
        }
      }
    }
    console.log(`${DEFAULT_VIEWPORTS.length * Object.keys(ROUTES).length - failures} passed, ${failures} failed`);
    return failures ? 1 : 0;
  } finally {
    try {
      await stopChrome(chrome, cdp);
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

async function main() {
  const config = parseCliArgs();
  if (config.help) {
    console.log(`Usage: node scripts/e2e-chromium-v2-check.mjs [--base-url=${DEFAULT_BASE_URL}]

Check /, /demo/heatmap, /demo and /login at four desktop viewport sizes.
Requires an already running CareerProof frontend and local Chromium.
Set CAREERPROOF_CHROME_PATH to override Chromium detection.
`);
    return;
  }
  const controller = new AbortController();
  const abort = signal => controller.abort(new Error(`Interrupted by ${signal}`));
  process.on("SIGINT", abort);
  process.on("SIGTERM", abort);
  try {
    process.exitCode = await run(config, controller.signal);
  } finally {
    process.off("SIGINT", abort);
    process.off("SIGTERM", abort);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
