import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { prerenderToNodeStream } from "react-dom/static";
import { transform } from "sucrase";
import {
  CommandBus,
  createChordKeyHandler,
  isValidTraceparent,
} from "../src/lib/command-bus.ts";
import { safeShallowReplaceUrl } from "../src/lib/safe-url-history.ts";
import { scanAndRedactText } from "../src/lib/security-redactor.ts";
import { installWebMcpBridge } from "../src/lib/webmcp-bridge.ts";

const components = new URL("../src/components/", import.meta.url);
const bfcacheGuard = new URL("../lib/bfcache-guard.ts", components).href;
const componentUrls = new Set(
  [
    "CommandBusProvider",
    "QuickCommandPalette",
    "ConsentField",
    "LocalSecurityPreflight",
    "MaterialFileDropzone",
  ].map((name) => new URL(`${name}.tsx`, components).href),
);
const stubs = {
  "next/navigation":
    "export const usePathname = () => globalThis.wiringPage.pathname; export const useRouter = () => globalThis.wiringPage.router;",
  "./AuthProvider": 'export const useAuth = () => ({user: {role: "student"}});',
  "./StudentMessages":
    "export const openStudentMessages = (trigger) => globalThis.wiringPage.messages.push(trigger);",
  "@/lib/evidence-anchor":
    "export const navigateEvidenceFragment = (fragment) => globalThis.wiringPage.fragments.push(fragment);",
};
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL === bfcacheGuard &&
      specifier === "./safe-url-history"
    )
      return nextResolve(`${specifier}.ts`, context);
    if (componentUrls.has(context.parentURL)) {
      if (Object.hasOwn(stubs, specifier)) {
        return nextResolve(
          `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
          context,
        );
      }
      if (specifier.startsWith("@/lib/")) {
        return nextResolve(
          new URL(
            `../${specifier.slice(2)}${specifier.endsWith(".js") ? "" : ".ts"}`,
            components,
          ).href,
          context,
        );
      }
      if (specifier.startsWith("../lib/") && !specifier.endsWith(".js"))
        return nextResolve(`${specifier}.ts`, context);
      if (specifier.startsWith("./"))
        return nextResolve(`${specifier}.tsx`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!componentUrls.has(url)) return nextLoad(url, context);
    const { code } = transform(readFileSync(new URL(url), "utf8"), {
      transforms: ["typescript", "jsx"],
      jsxRuntime: "automatic",
    });
    return { format: "module", source: code, shortCircuit: true };
  },
});
test.after(() => hooks.deregister());

const { default: Provider } = await import(
  new URL("CommandBusProvider.tsx", components).href
);
const { default: Palette } = await import(
  new URL("QuickCommandPalette.tsx", components).href
);
const { default: Dropzone } = await import(
  new URL("MaterialFileDropzone.tsx", components).href
);
const { default: Preflight } = await import(
  new URL("LocalSecurityPreflight.tsx", components).href
);

const cleanupByTest = new WeakMap();

function cleanupAfter(t, cleanup) {
  let cleanups = cleanupByTest.get(t);
  if (!cleanups) {
    cleanups = [];
    cleanupByTest.set(t, cleanups);
    t.after(() => {
      for (const run of cleanups.reverse()) run();
    });
  }
  cleanups.push(cleanup);
}

function installGlobal(t, name, value) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { configurable: true, value });
  cleanupAfter(t, () => {
    if (previous) Object.defineProperty(globalThis, name, previous);
    else Reflect.deleteProperty(globalThis, name);
  });
}

function mount(t, render, context = null) {
  const react =
    React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const slots = [];
  const effects = [];
  const cleanups = [];
  const dispose = () => {
    for (const cleanup of cleanups.splice(0)) cleanup?.();
  };
  cleanupAfter(t, dispose);
  const update = () => {
    const previous = react.H;
    const commit = [];
    let index = 0;
    let tree;
    const memo = (create, deps) => {
      const slot = index++;
      if (
        !slots[slot] ||
        deps.some((dep, i) => !Object.is(dep, slots[slot].deps[i]))
      ) {
        slots[slot] = { value: create(), deps };
      }
      return slots[slot].value;
    };
    react.H = {
      useContext: () => context,
      useId: () => "wiring-preflight",
      useRef: (current) => memo(() => ({ current }), []),
      useMemo: memo,
      useState(initial) {
        const state = memo(() => {
          const slot = {
            value: typeof initial === "function" ? initial() : initial,
          };
          const set = (next) => {
            slot.value = typeof next === "function" ? next(slot.value) : next;
          };
          return { slot, set };
        }, []);
        return [state.slot.value, state.set];
      },
      useEffect(setup, deps) {
        const slot = index++;
        if (
          !effects[slot] ||
          deps.some((value, i) => !Object.is(value, effects[slot][i]))
        ) {
          effects[slot] = deps;
          commit.push(() => {
            cleanups[slot]?.();
            cleanups[slot] = setup();
          });
        }
      },
    };
    try {
      tree = render();
    } finally {
      react.H = previous;
    }
    for (const effect of commit) effect();
    return tree;
  };
  return Object.assign(update, { dispose });
}

function nodes(node) {
  if (!React.isValidElement(node)) return [];
  return [node, ...React.Children.toArray(node.props.children).flatMap(nodes)];
}

function paletteFixture(t) {
  const routes = [];
  const fragments = [];
  const messages = [];
  const registeredTools = [];
  const preferences = new Map();
  const focused = [];
  const window = Object.assign(new EventTarget(), {
    localStorage: {
      getItem: (key) => preferences.get(key) ?? null,
      setItem: (key, value) => preferences.set(key, value),
    },
  });
  installGlobal(t, "window", window);
  installGlobal(t, "HTMLElement", class {});
  installGlobal(t, "requestAnimationFrame", () => 0);
  installGlobal(t, "cancelAnimationFrame", () => {});
  installGlobal(t, "document", {
    body: { style: {} },
    getElementById: (id) => ({ focus: () => focused.push(id) }),
    querySelector: () => null,
    modelContext: {
      registerTool: (tool) => {
        registeredTools.push(tool);
      },
    },
  });
  installGlobal(t, "wiringPage", {
    router: { push: (href) => routes.push(href) },
    pathname: "/reports/saved-report",
    fragments,
    messages,
  });
  const key = (key, modifiers = {}) =>
    window.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), {
        key,
        ctrlKey: false,
        metaKey: false,
        ...modifiers,
      }),
    );
  function setup() {
    const provider = mount(t, () => Provider({ children: null }));
    const {
      props: { value: context },
    } = provider();
    const render = mount(t, Palette);
    const bridge = nodes(render()).find(
      ({ type }) => typeof type === "function",
    );
    const connect = mount(t, () => bridge.type(bridge.props), context);
    connect();
    return {
      bus: context.bus,
      dispose() {
        connect.dispose();
        render.dispose();
        provider.dispose();
      },
      open() {
        key("k", { ctrlKey: true });
      },
      render: () => nodes(render()),
    };
  }
  return {
    setup,
    key,
    routes,
    fragments,
    messages,
    focused,
    preferences,
    registeredTools,
  };
}

test("palette selections and chords dispatch on the provider bus with W3C trace context", async (t) => {
  const { setup, key, routes, fragments, messages, focused, registeredTools } =
    paletteFixture(t);
  const { bus, open, render } = setup();
  const dispatch = bus.dispatch.bind(bus);
  const audit = [];
  t.mock.method(bus, "dispatch", (id, payload, options) =>
    dispatch(id, payload, {
      ...options,
      onAudit: (event) => audit.push(event),
    }),
  );
  const select = (id) => {
    open();
    render()
      .find(({ props }) => props.id === `quick-command-${id}`)
      .props.onClick();
  };
  select("portfolio");
  key("g");
  assert.equal(key("e"), false);
  select("sources");
  select("messages");
  await Promise.resolve();

  const starts = audit.filter(({ phase }) => phase === "start");
  assert.deepEqual(
    starts.map(({ id }) => id),
    [
      "nav.evidenceWorkbench",
      "nav.evidenceWorkbench",
      "palette.select",
      "palette.select",
    ],
  );
  assert.ok(audit.every(({ traceparent }) => isValidTraceparent(traceparent)));
  assert.equal(new Set(starts.map(({ traceparent }) => traceparent)).size, 4);
  assert.equal(audit.filter(({ phase }) => phase === "success").length, 4);
  assert.deepEqual(routes, ["/portfolio", "/portfolio"]);
  assert.deepEqual(fragments, ["#report-materials"]);
  assert.deepEqual(focused, ["report-materials"]);
  assert.deepEqual(messages, [null]);
  assert.ok(
    registeredTools.some(({ name }) => name === "nav.evidenceWorkbench"),
  );
  assert.ok(
    !bus
      .listWebMcpReadOnly()
      .some(({ id }) => id === "palette.select" || id === "shortcuts.toggle"),
  );
});

test("keyboard-accessible shortcut toggle announces changes and restores the saved preference", (t) => {
  const { setup, key, preferences, routes } = paletteFixture(t);
  const { open, render, dispose } = setup();
  const shortcutButton = (nodes) =>
    nodes.find(({ props }) => props["aria-label"] === "单字符快捷键");
  const status = (message) =>
    render().some(
      ({ props }) =>
        props["aria-live"] === "polite" && props.children === message,
    );

  open();
  const button = shortcutButton(render());
  assert.equal(button.type, "button");
  assert.equal(button.props["aria-pressed"], true);
  assert.equal(button.props["aria-keyshortcuts"], "Control+Shift+/");
  assert.match(
    renderToStaticMarkup(button),
    /单字符快捷键.*已开启.*Ctrl\+Shift\+\//,
  );

  button.props.onClick();
  assert.equal(shortcutButton(render()).props["aria-pressed"], false);
  assert.ok(status("单字符快捷键已关闭"));
  assert.equal(preferences.get("cp_shortcuts_disabled"), "true");
  assert.equal(key("g"), true);
  assert.equal(key("e"), true);
  assert.deepEqual(routes, []);

  assert.equal(
    key("?", { ctrlKey: true, shiftKey: true, code: "Slash" }),
    false,
  );
  assert.equal(shortcutButton(render()).props["aria-pressed"], true);
  assert.ok(status("单字符快捷键已开启"));
  assert.equal(preferences.get("cp_shortcuts_disabled"), "false");
  const modalKey = {
    composedPath: () => [
      { closest: (selector) => selector.includes(".quick-command-dialog") },
    ],
  };
  assert.equal(key("g", modalKey), true);
  assert.equal(key("e", modalKey), true);
  assert.deepEqual(routes, []);
  render()
    .find(({ props }) => props["aria-label"] === "关闭快捷跳转")
    .props.onClick();
  key("g");
  assert.equal(key("e"), false);
  assert.deepEqual(routes, ["/portfolio"]);

  open();
  shortcutButton(render()).props.onClick();
  dispose();
  const restored = setup();
  restored.open();
  assert.equal(shortcutButton(restored.render()).props["aria-pressed"], false);
});

test("single keys and either half of a chord respect native and ARIA modal boundaries", (t) => {
  const { setup, key, routes } = paletteFixture(t);
  const { bus } = setup();
  let reviews = 0;
  bus.register({
    id: "review.nextClaim",
    label: "Next",
    readOnlyForWebMcp: true,
    async run() {
      reviews++;
    },
  });
  for (const modal of [
    "dialog[open]",
    '[role="dialog"][aria-modal="true"]',
    ".quick-command-dialog",
  ]) {
    const inside = {
      composedPath: () => [
        { tagName: "BUTTON" },
        { closest: (selector) => selector.split(", ").includes(modal) },
      ],
    };
    assert.equal(key("j", inside), true, modal);
    key("g", inside);
    assert.equal(key("e"), true, modal);
    key("g");
    assert.equal(key("e", inside), true, modal);
    assert.equal(key("e"), true, modal);
  }
  assert.deepEqual(routes, []);
  assert.equal(reviews, 0);
  assert.equal(key("j"), false);
  assert.equal(reviews, 1);
});

test("mounted key handlers read current preferences and the palette follows storage changes", (t) => {
  const { setup, key, preferences, routes } = paletteFixture(t);
  const { bus, open, render } = setup();
  const other = createChordKeyHandler(bus);
  open();
  const pressed = () =>
    render().find(({ props }) => props["aria-label"] === "单字符快捷键").props[
      "aria-pressed"
    ];
  assert.equal(pressed(), true);
  other.setShortcutsEnabled(false);
  assert.equal(pressed(), false);
  const name = "cp_shortcuts_disabled";
  preferences.set(name, "false");
  assert.equal(other.isShortcutsEnabled(), true);
  key("g");
  assert.equal(key("e"), false);
  window.dispatchEvent(Object.assign(new Event("storage"), { key: name }));
  assert.equal(pressed(), true);
  preferences.set(name, "true");
  key("g");
  assert.equal(key("e"), true);
  assert.deepEqual(routes, ["/portfolio"]);
});

test("only an unconsumed plain Ctrl or Cmd K opens the palette", (t) => {
  const { setup, key } = paletteFixture(t);
  const { render } = setup();
  const dialog = () => render().find(({ props }) => props.role === "dialog");
  assert.equal(key("k", { ctrlKey: true, metaKey: true }), true);
  assert.equal(dialog(), undefined);
  for (const modifier of ["ctrlKey", "metaKey"]) {
    for (const guard of ["shiftKey", "altKey", "repeat", "isComposing"]) {
      assert.equal(key("k", { [modifier]: true, [guard]: true }), true, guard);
      assert.equal(dialog(), undefined, guard);
    }
    const consumed = Object.assign(new Event("keydown", { cancelable: true }), {
      key: "k",
      [modifier]: true,
    });
    consumed.preventDefault();
    window.dispatchEvent(consumed);
    assert.equal(dialog(), undefined);
    assert.equal(key("k", { [modifier]: true }), false);
    assert.ok(dialog());
    render()
      .find(({ props }) => props["aria-label"] === "关闭快捷跳转")
      .props.onClick();
  }
});

test("Ctrl and Cmd K leave open native and ARIA dialogs in control", (t) => {
  const { setup, key } = paletteFixture(t);
  const { render } = setup();
  let openModal;
  t.mock.method(document, "querySelector", (selectors) =>
    selectors.split(/\s*,\s*/).includes(openModal) ? {} : null,
  );
  const dialog = () => render().find(({ props }) => props.role === "dialog");
  for (openModal of ["dialog[open]", '[role="dialog"][aria-modal="true"]']) {
    for (const modifier of ["ctrlKey", "metaKey"]) {
      assert.equal(key("k", { [modifier]: true }), true, openModal);
      assert.equal(dialog(), undefined, openModal);
    }
  }
  openModal = undefined;
  assert.equal(key("k", { ctrlKey: true }), false);
  assert.ok(dialog());
});

test("IME candidate keys leave the selection, route and open palette intact", (t) => {
  const { setup, routes } = paletteFixture(t);
  const { open, render } = setup();
  const byRole = (role) => render().find(({ props }) => props.role === role);
  const press = (key, composition) => {
    const input = byRole("combobox");
    const dialog = byRole("dialog");
    const event = Object.assign(new Event("keydown", { cancelable: true }), {
      key,
      ...composition,
    });
    input.props.onKeyDown(event);
    dialog.props.onKeyDown(event);
    return event.defaultPrevented;
  };
  open();
  const active = () => byRole("combobox").props["aria-activedescendant"];
  for (const signal of [
    { nativeEvent: { isComposing: true } },
    { isComposing: true },
    { keyCode: 229 },
  ]) {
    for (const key of ["ArrowDown", "ArrowUp", "Enter", "Escape"]) {
      assert.equal(press(key, signal), false, key);
      assert.ok(byRole("dialog"), key);
      assert.equal(active(), "quick-command-portfolio", key);
      assert.deepEqual(routes, [], key);
    }
  }
  assert.equal(press("ArrowDown"), true);
  assert.equal(active(), "quick-command-jobs");
  assert.equal(press("ArrowUp"), true);
  assert.equal(active(), "quick-command-portfolio");
  assert.equal(press("Enter"), true);
  assert.deepEqual(routes, ["/portfolio"]);
  assert.equal(byRole("dialog"), undefined);
  open();
  assert.equal(press("Escape"), true);
  assert.equal(byRole("dialog"), undefined);
});

test("provider cancels pending shared history on pagehide and unmount and leaves it reusable", (t) => {
  const { setup } = paletteFixture(t);
  const { dispose } = setup();
  const writes = [];
  window.location = { href: "https://careerproof.example/reports" };
  window.history = {
    replaceState: (_state, _unused, href) => writes.push(href),
  };
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  installGlobal(t, "performance", { now: Date.now });
  cleanupAfter(t, safeShallowReplaceUrl.cancel);
  for (const cancel of [
    () => window.dispatchEvent(new Event("pagehide")),
    dispose,
  ]) {
    safeShallowReplaceUrl("?pending");
    assert.equal(safeShallowReplaceUrl.getStats().pending, true);
    cancel();
    assert.equal(safeShallowReplaceUrl.getStats().pending, false);
    t.mock.timers.tick(200);
  }
  assert.deepEqual(writes, []);
  safeShallowReplaceUrl("?after");
  t.mock.timers.tick(200);
  assert.deepEqual(writes, ["https://careerproof.example/reports?after"]);
});

test("listener effects tolerate a missing window during installation and teardown", (t) => {
  const { setup } = paletteFixture(t);
  const { dispose } = setup();
  const page = window;
  installGlobal(t, "window", undefined);
  dispose();
  assert.doesNotThrow(() => setup().dispose());
  assert.equal(
    page.dispatchEvent(
      Object.assign(new Event("keydown", { cancelable: true }), {
        key: "k",
        ctrlKey: true,
      }),
    ),
    true,
  );
});

test("WebMCP follows late command changes and ignores superseded asynchronous registrations", async (t) => {
  const tools = new Map();
  const confirmations = [];
  const calls = [];
  installGlobal(t, "document", {
    modelContext: {
      registerTool(tool, { signal }) {
        assert.ok(!tools.has(tool.name));
        tools.set(tool.name, tool);
        signal.addEventListener("abort", () => tools.delete(tool.name), {
          once: true,
        });
        return new Promise((resolve) => confirmations.push(resolve));
      },
    },
  });
  const bus = new CommandBus();
  const bridge = installWebMcpBridge(bus);
  const id = "review.nextClaim";
  const register = (label, options = {}) =>
    bus.register({
      id,
      label,
      readOnlyForWebMcp: true,
      async run() {
        calls.push(label);
      },
      ...options,
    });
  const first = register("first");
  const old = tools.get(id);
  const second = register("second");
  first();
  assert.equal(old.signal.aborted, true);
  assert.equal(tools.get(id)?.description, "second");
  confirmations.shift()();
  await Promise.resolve();
  assert.equal(bridge.registeredCount, 0);
  confirmations.shift()();
  await Promise.resolve();
  assert.equal(bridge.registeredCount, 1);
  await assert.rejects(old.execute({}), /no longer available/);
  await tools.get(id).execute({});
  assert.deepEqual(calls, ["second"]);
  register("private", { readOnlyForWebMcp: false });
  second();
  assert.equal(tools.size, 0);
  assert.equal(bridge.registeredCount, 0);
  register("step-up", { requiresStepUpPasskey: true });
  register("off-list", { id: "palette.select" });
  assert.equal(tools.size, 0);
  const remove = register("temporary");
  assert.equal(tools.size, 1);
  remove();
  assert.equal(tools.size, 0);
  register("last");
  bridge.dispose();
  register("after disposal");
  for (const resolve of confirmations) resolve();
  await Promise.resolve();
  assert.equal(tools.size, 0);
  assert.equal(bridge.registeredCount, 0);
});

test("validated chooser and drop files feed a single local preflight with count-only feedback", async (t) => {
  const workers = [];
  installGlobal(
    t,
    "Worker",
    class extends EventTarget {
      constructor() {
        super();
        workers.push(this);
      }
      postMessage(request) {
        this.request = request;
      }
      terminate() {
        this.terminated = true;
      }
    },
  );
  const props = {
    id: "material",
    kind: "project",
    file: null,
    target: "项目",
    onChange(file) {
      this.file = file;
    },
    onError: (error) => assert.equal(error, ""),
  };
  const renderDropzone = mount(t, () =>
    Dropzone({
      ...props,
      onChange: props.onChange.bind(props),
    }),
  );
  const input = (tree) => nodes(tree).find(({ type }) => type === "input");
  const original = new File(["ordinary text"], "original.txt");
  const secret = `ghp_${"1234567890".repeat(3)}AbCdeF`;
  const replacement = new File([secret], "updated.TXT");
  input(renderDropzone()).props.onChange({ target: { files: [original] } });
  assert.equal(props.file, original);

  const selectedPanel = () =>
    nodes(renderDropzone()).find(
      ({ type, props }) => typeof type === "function" && props.file,
    );
  const renderPanel = mount(t, () => {
    const panel = selectedPanel();
    return panel.type(panel.props);
  });
  const selected = renderPanel().props.children;
  assert.equal(selected.props.selectedFile, original);
  const { prelude } = await prerenderToNodeStream(renderPanel());
  let preview = "";
  for await (const chunk of prelude) preview += chunk;
  assert.match(preview, /本地安全预检/);
  const renderPreflight = mount(t, () =>
    Preflight(renderPanel().props.children.props),
  );
  assert.match(renderToStaticMarkup(renderPreflight()), /正在扫描/);
  await new Promise((resolve) => setImmediate(resolve));
  const first = workers.at(-1);
  assert.equal(first.request.text, "ordinary text");

  renderDropzone().props.onDrop({
    preventDefault() {},
    dataTransfer: { files: [replacement] },
  });
  assert.equal(props.file, replacement);
  assert.match(renderToStaticMarkup(renderPreflight()), /正在扫描/);
  assert.equal(first.terminated, true);
  await new Promise((resolve) => setImmediate(resolve));
  const latest = workers.at(-1);
  assert.deepEqual(latest.request, { id: 1, type: "scan", text: secret });
  latest.dispatchEvent(
    new MessageEvent("message", {
      data: { id: 1, type: "scan", result: scanAndRedactText(secret) },
    }),
  );
  const result = renderPreflight();
  const html = renderToStaticMarkup(result);
  assert.equal(latest.terminated, true);
  assert.match(html, /发现风险/);
  assert.match(html, /<dt>密钥<\/dt><dd>1<\/dd>/);
  assert.doesNotMatch(html, new RegExp(secret));
  assert.equal(input(result), undefined);

  const pdf = new File(["%PDF"], "binary.pdf");
  input(renderDropzone()).props.onChange({ target: { files: [pdf] } });
  assert.match(renderToStaticMarkup(renderPreflight()), /仅扫描 TXT 内容/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(workers.length, 2);
  input(renderDropzone()).props.onChange({ target: { files: [] } });
  assert.equal(selectedPanel(), undefined);
});

test("standalone preflight displays the clean filename beside its hidden native picker", (t) => {
  const render = mount(t, () => Preflight({}));
  const input = nodes(render()).find(({ type }) => type === "input");
  assert.equal(input.props.type, "file");
  assert.equal(input.props.className, "sr-only");

  const name = "演示学生（合成演示）.pdf";
  input.props.onChange({
    currentTarget: {
      files: [new File(["%PDF"], name, { type: "application/pdf" })],
    },
  });
  const html = renderToStaticMarkup(render());
  assert.match(html, /林知远\.pdf/);
  assert.doesNotMatch(html, /演示学生|合成演示/);
});
