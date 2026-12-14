// Round 10 P0-1: the public home is one job-first entry. These assertions render
// the real home page module with stubbed children; they check copy, hrefs and the
// single collapsed technical disclosure, not browser layout.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as lab from "../src/lib/public-evidence-lab.ts";
import * as verdict from "../src/lib/verdict-display.js";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");

function loadHome() {
  const source = readFileSync(new URL("../src/app/page.tsx", import.meta.url), "utf8");
  const code = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true }).code;
  const styleSheet = { __esModule: true, default: new Proxy({}, { get: (_target, key) => String(key) }) };
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...props }) => React.createElement("a", props, children) },
    "@/components/HomeWorkspace": { __esModule: true, default: ({ children }) => children },
    "@/components/HomeScenarioPreview": { __esModule: true, default: () => null },
    "@/components/EditorialPageHeader": { __esModule: true, default: ({ kicker, title }) => React.createElement("header", null, React.createElement("p", null, kicker), React.createElement("h1", null, title)) },
    "@/components/EvidenceSnippet": { __esModule: true, default: () => React.createElement("pre", { className: "evidence-reader-dark" }, "dark") },
    "@/components/JobDiscovery": { __esModule: true, default: () => null },
    "@/lib/public-evidence-lab": lab,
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

const HomePage = loadHome();
const html = renderToStaticMarkup(React.createElement(HomePage));
const links = [...html.matchAll(/<a\b[^>]*>.*?<\/a>/g)].map(([tag]) => tag);

test("the hero offers exactly one job-first primary CTA and one evidence-report secondary", () => {
  assert.equal([...html.matchAll(/>选个岗位 /g)].length, 1, "只保留一个「选个岗位」");
  assert.equal([...html.matchAll(/>打开示例材料库</g)].length, 1, "「打开示例材料库」只出现一次");
  assert.doesNotMatch(html, /浏览岗位/, "合并后不应再有「浏览岗位」");
  assert.doesNotMatch(html, /整理我的材料/, "首页入口不再分散材料整理");
  assert.doesNotMatch(html, /href="#technical-jobs"/, "不再用页内锚点重复岗位入口");
  const primary = links.find(link => link.includes("选个岗位"));
  assert.match(primary, /href="\/jobs"/, "主 CTA 直接进入岗位发现");
  assert.match(primary, /class="[^"]*\bbtn\b[^"]*"/, "主 CTA 是深墨主按钮样式");
  const secondary = links.find(link => link.includes("打开示例材料库"));
  assert.match(secondary, /href="\/demo"/);
  assert.match(secondary, /class="secondary"/, "体验报告降为次级按钮");
});

test("the enterprise entrance sits on its own line, not in the CTA cluster", () => {
  const line = /<p class="enterpriseEntry"><a href="\/jobs\/manage">企业岗位管理<\/a><\/p>/.exec(html);
  assert.ok(line, "企业入口必须独占一行: " + html.slice(0, 600));
  assert.equal([...html.matchAll(/企业岗位管理/g)].length, 1);
  const cluster = /<nav aria-label="工作入口"[^]*?<\/nav>/.exec(html)?.[0] ?? "";
  assert.equal([...cluster.matchAll(/<a\b/g)].length, 3, "入口区只有两个按钮加一个企业链接");
});

test("the right-hand evidence example keeps Python 数据处理, the dark snippet and the full comparison link", () => {
  assert.match(html, /用 Python 处理订单请求/);
  assert.match(html, /evidence-reader-dark/);
  assert.match(html, /href="\/demo\/heatmap"[^>]*>查看完整对照/);
});

test("technical drills and analysis boundaries share one collapsed disclosure", () => {
  assert.equal([...html.matchAll(/<details/g)].length, 1, "首页只保留一个折叠技术详情");
  assert.doesNotMatch(html, /<details[^>]*\bopen\b/, "技术详情默认收起");
  assert.match(html, /<summary>技术详情与分析边界<\/summary>/);
  assert.doesNotMatch(html, /<summary>检索基准与守卫演练<\/summary>|<summary>分析方式与边界<\/summary>/);
  assert.match(html, /home-benchmark-strip/, "检索基准仍保留在折叠块内");
  assert.match(html, /本地规则负责检索边界/, "分析边界说明仍保留在折叠块内");
  assert.match(html, /class="home-boundary"/);
});
