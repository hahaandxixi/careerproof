// Round 10 P0-1: the public home is one material-first entry with a three-direction
// public example switch; technical benchmarks live on /demo/lab. These assertions render
// the real home page module with stubbed children; they check copy, hrefs and switch structure, not browser layout.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as auth from "../src/lib/auth-return.ts";
import * as lab from "../src/lib/public-evidence-lab.ts";
import * as verdict from "../src/lib/verdict-display.js";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const styleSheet = { __esModule: true, default: new Proxy({}, { get: (_target, key) => String(key) }) };

function loadHome() {
  const source = readFileSync(new URL("../src/app/page.tsx", import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/components/HomeWorkspace": { __esModule: true, default: ({ children }) => children },
    "@/components/HomeScenarioPreview": { __esModule: true, default: () => null },
    "@/components/EditorialPageHeader": { __esModule: true, default: ({ kicker, title }) => React.createElement("header", null, React.createElement("p", null, kicker), React.createElement("h1", null, title)) },
    "@/components/EvidenceSnippet": {
      __esModule: true,
      default: ({ theme = "light", evidence }) => React.createElement("div", {
        className: theme === "dark" ? "evidence-reader-dark" : "evidence-snippet-light",
        "data-theme": theme,
      }, evidence?.snippet ?? "snippet"),
    },
    "@/components/JobDiscovery": { __esModule: true, default: () => null },
    "@/components/HomeSampleAutoRotate": { __esModule: true, default: () => null },
    "@/lib/public-evidence-lab": lab,
    "@/lib/auth-return": auth,
    "@/lib/verdict-display.js": verdict,
    "@/lib/verdict-display": verdict,
    "./Home.module.css": styleSheet,
  };
  const mod = { exports: {} };
  const entryLink = { exports: {} };
  const entrySource = readFileSync(new URL("../src/components/PublicDemoEntryLink.tsx", import.meta.url), "utf8");
  const entryCode = transform(entrySource, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  new Function("require", "module", "exports", entryCode)(id => modules[id], entryLink, entryLink.exports);
  modules["@/components/PublicDemoEntryLink"] = entryLink.exports;
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports.default;
}

function loadLabPage() {
  const source = readFileSync(new URL("../src/app/demo/lab/page.tsx", import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/components/HomeScenarioPreview": {
      __esModule: true,
      default: ({ dimensions, deploymentDrill }) => React.createElement("div", {
        "data-scenario-preview": "true",
        "data-dimensions": dimensions.map(item => item.id).join(","),
        "data-drill": deploymentDrill?.reasonCode,
      }),
    },
    "@/components/PublicEvidenceLab": {
      __esModule: true,
      default: () => React.createElement("section", { "data-public-evidence-lab": "true" }, "公开证据实验台"),
    },
    "@/lib/public-evidence-lab": lab,
    "../../Home.module.css": styleSheet,
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    assert.ok(id in modules, `unexpected import ${id}`);
    return modules[id];
  }, mod, mod.exports);
  return mod.exports.default;
}

const HomePage = loadHome();
const html = renderToStaticMarkup(React.createElement(HomePage));
const links = [...html.matchAll(/<a\b[^>]*>.*?<\/a>/g)].map(([tag]) => tag);

test("the hero offers exactly one upload and match action plus a job-browsing alternative", () => {
  assert.equal([...html.matchAll(/>上传材料，查看匹配岗位 /g)].length, 1, "只保留一个「上传材料，查看匹配岗位」");
  assert.equal([...html.matchAll(/>先看岗位</g)].length, 1, "「先看岗位」只出现一次");
  assert.doesNotMatch(html, /浏览岗位/, "合并后不应再有「浏览岗位」");
  assert.doesNotMatch(html, /整理我的材料/, "首页入口不再分散材料整理");
  assert.doesNotMatch(html, /href="#technical-jobs"/, "不再用页内锚点重复岗位入口");
  const primary = links.find(link => link.includes("上传材料，查看匹配岗位"));
  const destination = new URL(primary.match(/href="([^"]+)"/)[1], "https://test.invalid");
  assert.equal(destination.pathname, "/login");
  assert.equal(auth.roleReturnPath(destination.searchParams.get("next"), "student"), "/portfolio?match=1");
  assert.equal(auth.roleReturnPath(destination.searchParams.get("next"), "enterprise"), "/");
  assert.match(primary, /class="[^"]*\bbtn\b[^"]*"/, "主 CTA 是深墨主按钮样式");
  const secondary = links.find(link => link.includes("先看岗位"));
  assert.match(secondary, /href="\/jobs"/);
  assert.match(secondary, /class="secondary"/, "浏览岗位是次级入口");
});

test("the enterprise entrance sits on its own line, not in the CTA cluster", () => {
  const line = /<p class="enterpriseEntry"><a href="\/jobs\/manage">企业岗位管理<\/a><\/p>/.exec(html);
  assert.ok(line, "企业入口必须独占一行: " + html.slice(0, 600));
  assert.equal([...html.matchAll(/企业岗位管理/g)].length, 1);
  const cluster = /<nav aria-label="工作入口"[^]*?<\/nav>/.exec(html)?.[0] ?? "";
  assert.equal([...cluster.matchAll(/<a\b/g)].length, 3, "入口区只有两个按钮加一个企业链接");
});

test("the home hero keeps the light IDE developer example behind the 数据分析 / 用户运营 / 开发 switch", () => {
  assert.match(html, /用 Python 处理订单请求/);
  assert.match(html, /data-verdict="supported">材料里有依据/);
  assert.match(html, /route_handlers\.py/);
  assert.match(html, /evidence-snippet-light/);
  assert.match(html, /data-theme="light"/);
  assert.doesNotMatch(html, /evidence-reader-dark|data-theme="dark"/);
  const compareLink = [...html.matchAll(/<a\b[^>]*>.*?<\/a>/g)].map(match => match[0])
    .find(tag => tag.includes('id="home-example-compare"'));
  assert.ok(compareLink, "开发示例保留返回热力图的入口");
  assert.match(compareLink, /href="\/demo\/heatmap"/);
  assert.match(compareLink, />查看完整对照/);
  assert.match(html, /href="\/demo\?group=data"[^>]*>查看数据分析材料/);
  assert.match(html, /href="\/demo\?group=product"[^>]*>查看产品与运营材料/);

  const inputs = [...html.matchAll(/<input\b[^>]*name="home-example"[^>]*>/g)].map(match => match[0]);
  assert.equal(inputs.length, 3);
  const byId = Object.fromEntries(inputs.map(tag => [tag.match(/id="([^"]+)"/)[1], tag]));
  assert.deepEqual(Object.keys(byId).sort(), ["sample-data", "sample-dev", "sample-ops"]);
  assert.match(byId["sample-data"], /\bchecked\b/, "默认显示数据分析示例");
  assert.doesNotMatch(byId["sample-ops"], /\bchecked\b/);
  assert.doesNotMatch(byId["sample-dev"], /\bchecked\b/, "亮色 IDE 开发示例默认收起");
  assert.match(html, /<label for="sample-data">数据分析<\/label>/);
  assert.match(html, /<label for="sample-ops">用户运营<\/label>/);
  assert.match(html, /<label for="sample-dev">开发<\/label>/);

  const devIndex = html.indexOf('data-story="dev"');
  assert.ok(devIndex > 0);
  assert.doesNotMatch(html.slice(0, devIndex), /evidence-snippet-light|data-theme="light"/, "数据分析与用户运营示例不含 IDE 证据片段");
  const devStory = html.slice(devIndex);
  assert.match(devStory, /订单接口/);
  assert.match(devStory, /evidence-snippet-light/);
  assert.ok(devStory.indexOf("用 Python 处理订单请求") < devStory.indexOf("材料里有依据"));
  assert.ok(devStory.indexOf("材料里有依据") < devStory.indexOf("route_handlers.py"));

  const homeCss = readFileSync(new URL("../src/app/Home.module.css", import.meta.url), "utf8");
  assert.match(homeCss, /\.story \{ display: none;/);
  assert.match(homeCss, /#sample-data\):checked ~ \[data-story="data"\]/);
  assert.match(homeCss, /#sample-ops\):checked ~ \[data-story="ops"\]/);
  assert.match(homeCss, /#sample-dev\):checked ~ \[data-story="dev"\]/);
});

test("technical benchmarks and guard drills now live on /demo/lab instead of the home hero", () => {
  assert.doesNotMatch(html, /<details\b/);
  assert.doesNotMatch(html, /home-benchmark-strip|检索基准|守卫演练/);
  assert.match(html, /href="\/demo\/lab"[^>]*>了解匹配过程和判断依据/);

  const LabPage = loadLabPage();
  const labHtml = renderToStaticMarkup(React.createElement(LabPage));
  assert.match(labHtml, /<h1[^>]*>底层技术实验台<\/h1>/);
  assert.match(labHtml, /href="\/demo"[^>]*>← 返回示例材料库/);
  assert.match(labHtml, /data-public-evidence-lab="true"/);
  assert.match(labHtml, /href="\/demo\/heatmap"[^>]*>查看完整报告示例/);
  assert.equal([...labHtml.matchAll(/<details\b/g)].length, 1);
  assert.match(labHtml, /<details[^>]*\bopen\b/);
  assert.match(labHtml, /<summary>技术详情与分析边界<\/summary>/);
  assert.match(labHtml, /class="home-benchmark-strip"/);
  assert.match(labHtml, /aria-label="检索基准与技术约束"/);
  assert.ok(labHtml.includes(lab.LAB_BENCHMARK_ANCHOR[0].label));
  assert.ok(labHtml.includes(lab.LAB_BENCHMARK_ANCHOR[0].value));
  assert.ok(labHtml.includes(lab.LAB_BENCHMARK_ANCHOR[2].label));
  assert.ok(labHtml.includes(lab.LAB_BENCHMARK_ANCHOR[2].value));
  assert.ok(labHtml.includes(lab.LAB_BENCHMARK_ANCHOR[3].value));
  assert.match(labHtml, /引用白名单守卫/);
  assert.match(labHtml, /data-scenario-preview="true"/);
  assert.match(labHtml, /data-dimensions="demo-python,demo-sql,demo-test,demo-contribution"/);
  assert.match(labHtml, /data-drill="deployment_outcome"/);
  assert.match(labHtml, /本地规则负责检索边界、引用核对和评级上限/);
  assert.match(labHtml, /材料只能说明项目里记录了什么，不能证明全部由本人完成/);
});

test("returning from the heatmap hero re-selects the developer sample control", () => {
  const source = readFileSync(new URL("../src/components/PublicDemoEntryLink.tsx", import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  function probe(id) {
    const keys = ["history", "requestAnimationFrame", "cancelAnimationFrame", "window", "document", "HTMLInputElement"];
    const saved = Object.fromEntries(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
    class FakeHTMLInputElement {}
    const sampleDev = Object.assign(new FakeHTMLInputElement(), { checked: false });
    const details = { open: false };
    const focused = [];
    const scrolls = [];
    const listeners = new Map();
    let frame;
    let cancelled = false;
    let effect;
    const link = { current: null };
    const modules = {
      react: { useRef: () => link, useEffect: fn => { effect = fn; } },
      "react/jsx-runtime": require("react/jsx-runtime"),
      "next/link": { __esModule: true, default: props => React.createElement("a", props, props.children) },
    };
    const mod = { exports: {} };
    try {
      globalThis.HTMLInputElement = FakeHTMLInputElement;
      globalThis.document = {
        getElementById: target => target === "sample-dev" ? sampleDev : null,
        addEventListener: (type, fn, capture) => listeners.set(type, { fn, capture }),
        removeEventListener: type => listeners.delete(type),
      };
      globalThis.history = {
        state: { homeDemoReturn: { id, scrollY: 240 } },
        replaceState() {},
      };
      globalThis.requestAnimationFrame = callback => { frame = callback; return 7; };
      globalThis.cancelAnimationFrame = number => { cancelled = number === 7; };
      globalThis.window = { scrollTo: options => scrolls.push(options) };
      new Function("require", "module", "exports", code)(name => modules[name], mod, mod.exports);
      const element = mod.exports.default({ id, className: "exampleLink", children: "查看完整对照" });
      assert.equal(element.props.href, "/demo/heatmap");
      link.current = {
        closest: selector => selector === "details" ? details : null,
        focus: options => focused.push(options),
      };
      const cleanup = effect();
      assert.equal(typeof cleanup, "function");
      assert.ok(frame, "返回首页需要安排焦点与滚动恢复");
      frame();
      const result = { sampleDev: sampleDev.checked, detailsOpen: details.open, focused, scrolls, listenerAdded: listeners.has("click") };
      cleanup();
      result.listenerRemoved = !listeners.has("click");
      result.cancelled = cancelled;
      return result;
    } finally {
      for (const key of keys) {
        if (saved[key]) Object.defineProperty(globalThis, key, saved[key]);
        else delete globalThis[key];
      }
    }
  }
  const devReturn = probe("home-example-compare");
  assert.equal(devReturn.sampleDev, true, "从热力图返回首页时恢复开发方向单选");
  assert.equal(devReturn.detailsOpen, true);
  assert.deepEqual(devReturn.focused, [{ preventScroll: true }]);
  assert.deepEqual(devReturn.scrolls, [{ top: 240, behavior: "instant" }]);
  assert.equal(devReturn.listenerAdded, true);
  assert.equal(devReturn.listenerRemoved, true);
  assert.equal(devReturn.cancelled, true);

  const labReturn = probe("home-scenario-compare");
  assert.equal(labReturn.sampleDev, false, "非首页示例返回不篡改开发方向单选");
  assert.equal(labReturn.detailsOpen, true);
});
