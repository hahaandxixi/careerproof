import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { transform } from "sucrase";
import * as taskNavigation from "../src/lib/task-navigation.ts";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const reportId = "11111111-1111-1111-1111-111111111111";
const nodes = tree => !tree || typeof tree !== "object" ? []
  : [tree, ...React.Children.toArray(tree.props?.children).flatMap(nodes)];
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};

/** Controlled hooks/router/request for ReportExplanation; no real network or browser navigation. */
function fixture(initialProps = {}) {
  const slots = [], effects = [], cleanups = [], pendingEffects = [], requests = [], navigations = [];
  let cursor = 0;
  let props = { reportId, disclosure: { current: null }, blocked: false, ...initialProps };
  let tree;
  const router = { push: href => navigations.push(href) };
  const react = {
    useState(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = initial;
      return [slots[i], value => { slots[i] = typeof value === "function" ? value(slots[i]) : value; }];
    },
    useRef(initial) {
      const i = cursor++;
      if (!(i in slots)) slots[i] = { current: initial };
      return slots[i];
    },
    useEffect(fn, deps) {
      const i = cursor++;
      const previous = effects[i];
      if (!previous || !deps || deps.some((value, j) => !Object.is(value, previous.deps[j]))) {
        pendingEffects.push(() => {
          cleanups[i]?.();
          cleanups[i] = fn();
          effects[i] = { fn, deps };
        });
      }
    },
  };
  const modules = {
    react,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/navigation": { useRouter: () => router },
    "@/lib/api/client": {
      errorMessage: reason => reason?.message ?? String(reason),
      request(url, init) {
        const request = deferred();
        requests.push({ url, init, ...request });
        return request.promise;
      },
    },
    "@/lib/task-navigation": taskNavigation,
  };
  const code = transform(readFileSync(new URL("../src/components/ReportExplanation.tsx", import.meta.url), "utf8"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, mod, mod.exports);
  const Component = mod.exports.default;
  function commit() {
    cursor = 0;
    tree = Component(props);
    while (pendingEffects.length) pendingEffects.shift()();
    cursor = 0;
    tree = Component(props);
  }
  commit();
  const findCheckbox = () => nodes(tree).find(node => node.type === "input" && node.props.type === "checkbox");
  const findButton = () => nodes(tree).find(node => node.type === "button");
  return {
    requests, navigations,
    commit,
    tree: () => tree,
    html() { commit(); return renderToStaticMarkup(tree); },
    props(next) { props = { ...props, ...next }; commit(); },
    checkbox() { commit(); return findCheckbox(); },
    button() { commit(); return findButton(); },
    click() { commit(); return findButton().props.onClick(); },
    async settle(request, { resolve, reject } = {}) {
      if (reject) request.reject(reject); else request.resolve(resolve);
      await Promise.resolve(); await Promise.resolve(); await Promise.resolve();
      commit();
    },
    unmount() { cleanups.forEach(cleanup => cleanup?.()); },
  };
}

test("opening the explanation disclosure requires explicit consent and sends no request", () => {
  const f = fixture();
  const html = f.html();
  const checkbox = f.checkbox();
  const button = f.button();
  assert.equal(f.requests.length, 0, "opening must not POST");
  assert.equal(checkbox.props.checked, false, "history starts unchecked");
  assert.equal(button.props.children, "同意发送并生成解读");
  assert.equal(button.props.type, "button");
  assert.equal(button.props.disabled, false);
  assert.ok(!/<details[^>]*\bopen\b/i.test(html), "native disclosure starts closed");
  assert.match(html, /AI 深度解读与修改建议/);
  assert.match(html, /DeepSeek/);
  assert.match(html, /每项最多 3 条脱敏片段/);
  assert.match(html, /不会发送完整简历、原文件或图片/);
  assert.match(html, /如有同岗位的上一份报告，也参考其中的脱敏解释、缺口和最多 2 条历史片段/);
});

test("explicit consent POSTs once to the same report with history false, ignores repeated clicks, and opens the task report once", async () => {
  const f = fixture();
  assert.equal(f.requests.length, 0);
  const pending = f.click();
  assert.equal(f.requests.length, 1);
  const request = f.requests[0];
  assert.equal(request.url, `/match-reports/${reportId}/explanation`);
  assert.equal(request.init.method, "POST");
  assert.equal(request.init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(request.init.body), { externalAiConsent: true, usePreviousReport: false });
  assert.equal(request.init.signal.aborted, false);
  assert.match(f.html(), /正在提交…/);
  assert.equal(f.checkbox().props.disabled, true);
  assert.equal(f.button().props.disabled, true);
  f.click();
  f.click();
  assert.equal(f.requests.length, 1, "repeated clicks while pending are ignored");
  await f.settle(request, { resolve: { taskId: "task-1" } });
  await pending;
  assert.deepEqual(f.navigations, [taskNavigation.matchTaskHref("task-1", reportId, null, { openReport: true })]);
  assert.equal(f.navigations[0], `/tasks/task-1?compareTo=${reportId}&openReport=1`);
  f.click();
  assert.equal(f.requests.length, 1, "the completed request is not POSTed again");
  assert.equal(f.navigations.length, 1);
});

test("history stays false until checked and is only sent as optional reference, never on checkbox change", async () => {
  const f = fixture();
  assert.equal(f.checkbox().props.checked, false);
  f.checkbox().props.onChange({ currentTarget: { checked: true } });
  f.commit();
  assert.equal(f.checkbox().props.checked, true);
  assert.equal(f.requests.length, 0, "checking history does not send a request");
  f.checkbox().props.onChange({ currentTarget: { checked: false } });
  f.commit();
  assert.equal(f.checkbox().props.checked, false);
  assert.equal(f.requests.length, 0);
  f.checkbox().props.onChange({ currentTarget: { checked: true } });
  f.commit();
  const pending = f.click();
  assert.equal(f.requests.length, 1);
  assert.deepEqual(JSON.parse(f.requests[0].init.body), { externalAiConsent: true, usePreviousReport: true });
  await f.settle(f.requests[0], { resolve: { taskId: "task-2" } });
  await pending;
  assert.deepEqual(f.navigations, [`/tasks/task-2?compareTo=${reportId}&openReport=1`]);
});

test("unmount aborts a pending consent request without late navigation or late error", async () => {
  const f = fixture();
  const pending = f.click();
  assert.equal(f.requests.length, 1);
  f.click();
  assert.equal(f.requests.length, 1, "repeated clicks share the in-flight request");
  const signal = f.requests[0].init.signal;
  assert.equal(signal.aborted, false);
  f.unmount();
  assert.equal(signal.aborted, true);
  await f.settle(f.requests[0], { resolve: { taskId: "task-1" } });
  await pending;
  assert.deepEqual(f.navigations, []);

  const g = fixture();
  const second = g.click();
  assert.equal(g.requests.length, 1);
  g.unmount();
  assert.equal(g.requests[0].init.signal.aborted, true);
  await g.settle(g.requests[0], { reject: new Error("迟到的失败") });
  await second;
  assert.deepEqual(g.navigations, []);
});

test("a failed explanation shows a local error and allows an explicit retry with the original report id", async () => {
  const f = fixture();
  const first = f.click();
  assert.equal(f.requests.length, 1);
  await f.settle(f.requests[0], { reject: new Error("服务暂时不可用") });
  await first;
  assert.match(f.html(), /role="alert"[^>]*>服务暂时不可用</);
  assert.equal(f.button().props.disabled, false);
  assert.equal(f.button().props.children, "同意发送并生成解读");
  assert.equal(f.checkbox().props.disabled, false);
  const retry = f.click();
  assert.equal(f.requests.length, 2);
  assert.match(f.html(), /正在提交…/);
  assert.doesNotMatch(f.html(), /role="alert"/);
  assert.equal(f.requests[1].url, `/match-reports/${reportId}/explanation`);
  assert.deepEqual(JSON.parse(f.requests[1].init.body), { externalAiConsent: true, usePreviousReport: false });
  await f.settle(f.requests[1], { resolve: { taskId: "task-retry" } });
  await retry;
  assert.deepEqual(f.navigations, [`/tasks/task-retry?compareTo=${reportId}&openReport=1`]);
});

test("blocked reports keep both controls disabled and POST nothing even if the click handler is invoked", () => {
  const f = fixture({ blocked: true });
  assert.equal(f.checkbox().props.disabled, true);
  assert.equal(f.button().props.disabled, true);
  f.click();
  assert.equal(f.requests.length, 0);
  assert.doesNotMatch(f.html(), /正在提交…/);
});
