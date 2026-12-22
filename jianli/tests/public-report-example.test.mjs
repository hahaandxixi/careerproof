import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

const here = path.dirname(new URL(import.meta.url).pathname);
registerHooks({
  resolve(specifier, context, nextResolve) {
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier)) {
      for (const suffix of ["", ".ts", ".tsx", ".js"]) {
        try { return nextResolve(specifier + suffix, context); } catch {}
      }
    }
    return nextResolve(specifier, context);
  },
});
const report = await import("../src/lib/public-report-example.ts");
const verdicts = await import("../src/lib/verdict-display.js");
const auth = await import("../src/lib/auth-return.ts");

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const source = readFileSync(new URL("../src/components/PublicReportExample.tsx", import.meta.url), "utf8");
const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true });
const styleSheet = new Proxy({}, { get: (_, key) => String(key) });

function walk(node, out = []) {
  if (node == null || typeof node === "boolean") return out;
  if (Array.isArray(node)) { for (const child of node) walk(child, out); return out; }
  if (typeof node !== "object") return out;
  if (typeof node.type === "function") return walk(node.type(node.props), out);
  out.push(node);
  walk(node.props?.children, out);
  return out;
}
function text(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (node && typeof node === "object" && typeof node.type === "function") return text(node.type(node.props));
  return node && typeof node === "object" ? text(node.props?.children) : "";
}
function mount(props = {}) {
  let state;
  let hasState = false;
  let ref;
  const changes = [];
  const focused = [];
  const hooks = {
    useId: () => "report",
    useState(initial) {
      if (!hasState) { state = initial; hasState = true; }
      return [state, next => { state = typeof next === "function" ? next(state) : next; }];
    },
    useRef(initial) {
      if (!ref) ref = { current: initial };
      return ref;
    },
  };
  const modules = {
    react: hooks,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: ({ children, ...rest }) => React.createElement("a", rest, children) },
    "@/lib/auth-return": auth,
    "@/lib/public-report-example": report,
    "@/lib/verdict-display.js": verdicts,
    "./EvidenceSnippet": { tokenizeCodeLine: value => [{ text: value, kind: "" }] },
    "./PublicReportExample.module.css": styleSheet,
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => modules[id], mod, mod.exports);
  function render(extra = {}) {
    const tree = mod.exports.default({ ...props, ...extra, onChange: id => { changes.push(id); props.onChange?.(id); } });
    return { tree, html: renderToStaticMarkup(tree) };
  }
  function tabs(tree) {
    return walk(tree).filter(node => node.type === "button" && node.props.role === "tab");
  }
  function activeTab(tree) {
    return tabs(tree).find(node => node.props["aria-selected"] === true);
  }
  function activePanel(tree) {
    return walk(tree).find(node => node.type === "section" && node.props.role === "tabpanel" && node.props.hidden !== true);
  }
  return { render, tabs, activeTab, activePanel, changes, focused, hooks, getRef: () => ref };
}

test("the report example has one job, four plain-language requirements and real source only where supported", () => {
  assert.equal(report.PUBLIC_REPORT_JOB, "Python 后端实习");
  assert.equal(report.PUBLIC_REPORT_WORK, "订单接口");
  assert.deepEqual(report.PUBLIC_REPORT_REQUIREMENTS.map(item => item.id), ["demo-python", "demo-sql", "demo-test", "demo-contribution"]);
  assert.deepEqual(report.PUBLIC_REPORT_REQUIREMENTS.map(item => item.order), ["01", "02", "03", "04"]);
  assert.deepEqual(report.PUBLIC_REPORT_REQUIREMENTS.map(item => item.title), ["Python 数据处理", "SQL 聚合查询", "自动化测试", "本人贡献记录"]);
  assert.deepEqual(report.PUBLIC_REPORT_REQUIREMENTS.map(item => item.verdict), ["supported", "supported", "claimed_only", "gap"]);
  assert.deepEqual(report.PUBLIC_REPORT_REQUIREMENTS.map(item => verdicts.VERDICT_LABELS[item.verdict]), ["材料里有依据", "材料里有依据", "简历提过，项目佐证不足", "材料待补充"]);
  const [python, sql, testItem, contribution] = report.PUBLIC_REPORT_REQUIREMENTS;
  assert.equal(python.evidence.filePath, "route_handlers.py");
  assert.deepEqual([python.evidence.lineStart, python.evidence.lineEnd], [18, 21]);
  assert.equal(report.reportLineRange(python.evidence), "L18–L21");
  assert.equal(sql.evidence.filePath, "analytics_repo.py");
  assert.equal(report.reportLineRange(sql.evidence), "L42–L46");
  assert.equal(testItem.evidence, undefined);
  assert.ok(testItem.suggestion.actions.length > 0);
  assert.equal(contribution.evidence, undefined);
  assert.ok(contribution.suggestion.actions.length > 0);
  assert.doesNotMatch(JSON.stringify(report.PUBLIC_REPORT_REQUIREMENTS), /61\.5|15\.4|scoreIndex/);
});

test("selecting a requirement switches the single visible panel and shows suggestions for gaps", () => {
  const view = mount();
  let { tree, html } = view.render();
  assert.equal(view.tabs(tree).length, 4);
  assert.equal(view.tabs(tree).filter(tab => tab.props["aria-selected"] === true).length, 1);
  assert.equal(view.activeTab(tree).props.id, "report-tab-demo-python");
  assert.match(text(view.activePanel(tree)), /用 Python 处理订单请求/);
  assert.match(text(view.activePanel(tree)), /route_handlers\.py/);
  assert.match(html, /L18–L21/);
  assert.equal((html.match(/ role="tabpanel"/g) ?? []).length, 4);
  assert.equal((html.match(/ role="tabpanel"[^>]*hidden=""/g) ?? []).length, 3);

  const testTab = view.tabs(tree).find(tab => text(tab).includes("自动化测试"));
  testTab.props.onClick();
  ({ tree, html } = view.render());
  assert.equal(view.activeTab(tree).props.id, "report-tab-demo-test");
  assert.match(text(view.activePanel(tree)), /简历里写了熟悉 pytest/);
  assert.match(text(view.activePanel(tree)), /建议补充什么/);
  assert.match(text(view.activePanel(tree)), /tests\//);
  assert.equal(view.changes.at(-1), "demo-test");

  const contributionTab = view.tabs(tree).find(tab => text(tab).includes("本人贡献记录"));
  contributionTab.props.onClick();
  ({ tree } = view.render());
  assert.match(text(view.activePanel(tree)), /git 提交记录/);
  assert.equal(view.changes.at(-1), "demo-contribution");

  const sqlTab = view.tabs(tree).find(tab => text(tab).includes("SQL 聚合查询"));
  sqlTab.props.onClick();
  ({ tree } = view.render());
  assert.match(text(view.activePanel(tree)), /analytics_repo\.py/);
  assert.match(text(view.activePanel(tree)), /SUM 与 GROUP BY/);
});

test("keyboard arrows, Home and End move the selected requirement and focus together", () => {
  const view = mount();
  let { tree } = view.render();
  for (const tab of view.tabs(tree)) {
    tab.props.ref({ focus() { view.focused.push(text(tab)); } });
  }
  function press(key) {
    let prevented = false;
    view.activeTab(tree).props.onKeyDown({ key, preventDefault() { prevented = true; } });
    ({ tree } = view.render());
    return prevented;
  }
  assert.equal(press("ArrowDown"), true);
  assert.match(text(view.activeTab(tree)), /SQL 聚合查询/);
  assert.match(view.focused.at(-1), /SQL 聚合查询/);
  press("End");
  assert.match(text(view.activeTab(tree)), /本人贡献记录/);
  press("ArrowDown");
  assert.match(text(view.activeTab(tree)), /Python 数据处理/);
  press("Home");
  assert.match(text(view.activeTab(tree)), /Python 数据处理/);
  press("ArrowUp");
  assert.match(text(view.activeTab(tree)), /本人贡献记录/);
  assert.deepEqual(view.changes, ["demo-sql", "demo-contribution", "demo-python", "demo-python", "demo-contribution"]);
});

test("a restored requirement stays selected and the home link keeps its normal destination", () => {
  const view = mount({ initialRequirementId: "demo-sql" });
  const { tree, html } = view.render();
  assert.equal(view.activeTab(tree).props.id, "report-tab-demo-sql");
  assert.match(text(view.activePanel(tree)), /用 SQL 按日汇总订单销售额/);
  assert.match(html, /href="\/login\?next=%2Fportfolio%3Fmatch%3D1"/);
  assert.match(html, /href="\/demo\/enterprise-scenario"/);
  assert.match(html, /href="\/demo\/lab"/);
  assert.match(html, /href="\/demo"[^>]*>去示例材料库/);
  assert.match(html, /href="\/"[^>]*>← 返回首页/);
});