import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { transform } from "sucrase";

const source = file => readFileSync(new URL("../src/" + file, import.meta.url), "utf8");
const code = transform(source("components/RoleGuide.tsx"), {
  transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
}).code;

function control(options = {}) {
  return { isConnected: true, matches: () => false, closest: () => null, getClientRects: () => [{}],
    focus() {}, click() { assert.fail("引导不能代替用户执行业务操作"); }, ...options };
}

function page(ids, jobs, completed = false) {
  const nodes = new Map(ids.map(id => ['[data-guide="' + id + '"]', [control()]]));
  const main = { querySelectorAll: key => nodes.get(key) ?? [], querySelector: key => nodes.get(key)?.[0] };
  const document = { body: {}, querySelectorAll: main.querySelectorAll,
    querySelector: key => key === "main" ? main : main.querySelector(key.replace(/^main /, "")) };
  const storage = new Map();
  const localStorage = { getItem: key => storage.get(key), setItem: (k, v) => storage.set(k, v), removeItem: k => storage.delete(k) };
  const frames = [];
  let observer;
  class Observer {
    constructor(callback) { observer = callback; }
    observe() {}
    disconnect() { observer = null; }
  }
  const window = { addEventListener() {}, removeEventListener() {}, clearTimeout() {}, setTimeout() {} };
  const refs = [], values = [], effects = [];
  const react = {
    useRef(initial) { const ref = { current: initial }; refs.push(ref); return ref; },
    useState(initial) {
      const index = values.push(initial) - 1;
      return [initial, fn => { values[index] = typeof fn === "function" ? fn(values[index]) : fn; }];
    },
    useImperativeHandle(ref, factory) { ref.current = factory(); },
    useEffect(fn) { effects.push(fn); }, useLayoutEffect() {},
  };
  const imports = {
    react, "react-dom": {}, "react/jsx-runtime": {}, "./RoleGuide.module.css": {},
    "@/lib/api/client": { api: { listJobs: jobs, guideCompleted: async () => completed, completeGuide: async () => true } },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", "document", "window", "localStorage", "MutationObserver",
    "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", code)(
    key => imports[key], mod, mod.exports, document, window, localStorage, Observer,
    callback => frames.push(callback), () => {}, () => ({ visibility: "visible" }));
  const guide = mod.exports;
  const flush = () => { while (frames.length) frames.shift()(); };
  return {
    guide, nodes, storage, flush, window, tick() { frames.shift()(); }, changed() { observer?.(); flush(); },
    async start(role) {
      guide.default({ userId: "A", role, ref: {} });
      effects[0]();
      await Promise.resolve();
      flush();
    },
    get frame() { return values[1]; },
    get actions() { return refs.at(-1).current; },
  };
}

test("只按本角色能用的现有入口排序，没有候选人时不凑满步骤", () => {
  const ui = page(["project", "claim", "candidate", "invite", "queue", "verify", "resume", "results", "recommend", "report"]);
  const ids = role => ui.guide.guideTargets(role, false).map(item => item.step[0]);
  assert.deepEqual(ids("student"), ["resume", "project", "recommend", "report"]);
  assert.deepEqual(ids("reviewer"), ["queue", "claim", "verify"]);
  assert.deepEqual(ids("hr"), ["candidate", "results"]);
  assert.deepEqual(ids("owner"), ["invite"]);
  ui.nodes.set('[data-guide="candidate"]', [control({ matches: () => true }), control({ closest: () => ({}) })]);
  ui.nodes.set('[data-guide="results"]', [control({ getClientRects: () => [] })]);
  assert.deepEqual(ids("hr"), []);
  ui.nodes.set("dialog[open], .account-menu[open]", [{}]);
  assert.deepEqual(ids("student"), []);
});

test("下一步只移动引导，完成和跳过分别按用户、企业和角色记录", async () => {
  const ui = page(["queue", "claim"]);
  const key = ui.guide.guideKey;
  await ui.start("reviewer");
  assert.equal(ui.frame.target.step[0], "queue");
  assert.equal(ui.frame.total, 2);
  ui.actions.next();
  ui.flush();
  assert.equal(ui.frame.target.step[0], "claim");
  assert.equal(ui.frame.index, 2);
  ui.actions.next();
  assert.equal(ui.frame, null);
  assert.equal(ui.storage.get(key("A", "reviewer")), "done");
  assert.equal(ui.storage.has(key("B", "reviewer")), false);
  assert.equal(ui.storage.has(key("A", "hr")), false);
  assert.equal(ui.storage.has(key("A", "reviewer", "other")), false);
  const fresh = page(["queue", "claim"], undefined, true);
  await fresh.start("reviewer");
  assert.equal(fresh.frame, null);
  const skip = page(["queue", "claim"]);
  await skip.start("reviewer");
  skip.actions.close();
  skip.changed();
  assert.equal(skip.frame, null);
  assert.equal(skip.storage.get(key("A", "reviewer")), "done");
});

test("已有报告的求职者不自动打扰，已跳过的账号不再检查岗位", async () => {
  const student = page(["recommend"]);
  student.nodes.set("[data-guide-graduated]", [control()]);
  await student.start("student");
  assert.equal(student.frame, null);
  const hr = page(["candidate"], () => assert.fail("已关闭的引导不应读取岗位"));
  hr.storage.set(hr.guide.guideKey("A", "hr"), "done");
  hr.nodes.set("[data-guide-check-jobs]", [control()]);
  await hr.start("hr");
  assert.equal(hr.frame, null);
});

test("上传表单内暂停项目提示，处理完成后仅指向当前实际缺少的材料", async () => {
  const portfolio = source("app/portfolio/page.tsx");
  assert.match(portfolio, /needsProject && !needsResume && !uploadKind/);
  assert.match(portfolio, /needsResume && !uploadKind/);
  assert.match(portfolio, /!uploads\.some\(row => !TERMINAL_STATUSES\.has\(row.status\)\)/);
  const ui = page(["resume"]);
  await ui.start("student");
  ui.nodes.clear();
  ui.changed();
  assert.equal(ui.frame, null);
  ui.nodes.set('[data-guide="project"]', [control()]);
  ui.changed();
  assert.equal(ui.frame.target.step[0], "project");
});

test("HR 只有在真实岗位数确认为零时才会引导发布，查询失败不会误导", async () => {
  for (const total of [0, 1, null]) {
    const ui = page([], async (params, mine) => {
      assert.deepEqual(params, { page: 1, pageSize: 1 });
      assert.equal(mine, true);
      if (total === null) throw new Error("unavailable");
      return { total };
    });
    ui.nodes.set("[data-guide-check-jobs]", [control()]);
    await ui.start("hr");
    assert.equal(ui.frame, null);
    await Promise.resolve();
    ui.flush();
    assert.equal(ui.frame?.target.step[0], total === 0 ? "publish" : undefined);
  }
});

test("窄屏底部和桌面右侧的引导气泡留在视口内，不挡住目标，减少动态效果时关闭移动", () => {
  const { guidePlacement } = page([]).guide;
  for (const [width, height, target] of [
    [390, 844, { left: 16, right: 374, top: 744, bottom: 788 }],
    [1440, 900, { left: 1290, right: 1430, top: 10, bottom: 54 }],
  ]) {
    const { left, top } = guidePlacement(target, 304, 156, width, height);
    assert.ok(left >= 12 && top >= 12 && left + 304 <= width - 12 && top + 156 <= height - 12);
    assert.ok(top + 156 < target.top || left + 304 < target.left);
  }
  const css = source("components/RoleGuide.module.css");
  assert.match(css, /pointer-events: none/);
  assert.match(css, /240ms ease-out/);
  assert.match(css, /prefers-reduced-motion: reduce[\s\S]*transition: none/);
});

test("按钮只改变位置时也跟随，滚出视口或目标消失时不留下空框", () => {
  const ui = page([]);
  const viewport = ui.window.visualViewport = { width: 1440, height: 925, offsetLeft: 0, offsetTop: 0 };
  const rect = { left: 1170, top: 546, width: 165, height: 44 };
  let scrolls = 0;
  const button = control({ scrollIntoView() { scrolls++; }, getBoundingClientRect: () => ({
    ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height,
  }) });
  const ring = { style: {}, toggleAttribute() {} };
  const bubble = { ...ring, style: {}, offsetWidth: 304, offsetHeight: 156 };
  const stop = ui.guide.trackGuide(button, ring, bubble);
  assert.equal(ring.style.top, "541px");
  rect.top += 95;
  ui.tick();
  assert.equal(ring.style.top, "636px");
  assert.equal(bubble.style.top, "585px");
  assert.ok(parseFloat(bubble.style.left) + bubble.offsetWidth < rect.left);
  viewport.height = 600;
  ui.tick();
  assert.equal(scrolls, 1);
  assert.equal(ring.style.visibility, "hidden");
  assert.equal(bubble.style.visibility, "hidden");
  viewport.offsetTop = 120;
  ui.tick();
  assert.equal(scrolls, 1);
  assert.equal(ring.style.visibility, "visible");
  rect.width = 0;
  ui.tick();
  assert.equal(ring.style.visibility, "hidden");
  rect.width = 165;
  button.isConnected = false;
  ui.tick();
  assert.equal(ring.style.visibility, "hidden");
  stop();
});

test("待反馈时引导只指向现有结果入口，不指向会记录查看的候选人按钮", () => {
  const ui = page([]);
  const nav = control();
  ui.nodes.set('nav[aria-label="主导航"] a[href="/recruitment#results"]', [nav]);
  assert.equal(ui.guide.guideTargets("hr", false).length, 0);
  ui.nodes.set("[data-guide-results]", [control()]);
  const [target] = ui.guide.guideTargets("hr", false);
  assert.equal(target.step[0], "results");
  assert.equal(target.element, nav);
  nav.matches = () => true;
  assert.equal(ui.guide.guideTargets("hr", false).length, 0);
});
