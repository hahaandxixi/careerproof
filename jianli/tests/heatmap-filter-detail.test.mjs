import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as heatmap from "../src/lib/heatmap-demo.ts";
import * as comparison from "../src/lib/application-comparison.ts";
import * as verdicts from "../src/lib/verdict-display.js";
import * as scales from "../src/lib/support-index.js";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const source = readFileSync(new URL("../src/components/HeatmapDemo.tsx", import.meta.url), "utf8");
const { code } = transform(source, {
  transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
});

// Drive the real parent handlers and inspect the controlled detail passed to SkillRadar.
function fixture() {
  const hooks = [];
  let index = 0;
  function SkillRadar() {}
  const modules = {
    react: {
      useState(initial) {
        const i = index++;
        if (!(i in hooks)) hooks[i] = initial;
        return [hooks[i], next => { hooks[i] = typeof next === "function" ? next(hooks[i]) : next; }];
      },
    },
    "react/jsx-runtime": require("react/jsx-runtime"),
    "@/lib/application-comparison": comparison,
    "@/lib/heatmap-demo": heatmap,
    "@/lib/verdict-display.js": verdicts,
    "@/lib/support-index.js": scales,
    "./SkillRadar": { default: SkillRadar, __esModule: true },
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => modules[id], mod, mod.exports);
  const nodes = node => !node || typeof node !== "object" ? []
    : [node, ...[node.props?.children].flat(Infinity).flatMap(nodes)];
  return () => {
    index = 0;
    const tree = nodes(mod.exports.default());
    const [focus, verdict] = tree.filter(node => node.type === "select");
    const query = tree.find(node => node.type === "input");
    const radar = tree.find(node => node.type === SkillRadar);
    return {
      name: tree.find(node => node.type === "h2")?.props.children,
      pressed: tree.filter(node => node.type === "button" && node.props["aria-pressed"]
        && node.props["aria-label"]).map(node => node.props["aria-label"]),
      detail: radar?.props.dimensions.find(d => d.requirementId === radar.props.selectedRequirementId),
      axis: radar?.props.onRequirementChange,
      filters: [query.props.value, focus.props.value, verdict.props.value],
      query: value => query.props.onChange({ target: { value } }),
      focus: value => focus.props.onChange({ target: { value } }),
      verdict: value => verdict.props.onChange({ target: { value } }),
      click: name => tree.find(n => n.type === "button" && (
        n.props["aria-label"]?.startsWith(name) || n.props.children === name ||
        (n.props.className === "candidate-select" && n.props.children[0] === name)
      )).props.onClick(),
    };
  };
}

test("自动化测试和有证据支持选出唐同学并显示同一项，点姓名不跳回 Python", () => {
  const view = fixture();
  view().focus("demo-test");
  view().verdict("supported_only");
  assert.equal(view().name, "唐同学");
  assert.equal(view().detail.requirementId, "demo-test");
  assert.equal(view().detail.verdict, "supported");
  view().click("唐同学");
  assert.equal(view().detail.requirementId, "demo-test");
  view().focus("demo-sql");
  assert.equal(view().detail.requirementId, "demo-sql");
  view().focus("demo-python");
  assert.equal(view().name, "林同学");
  assert.equal(view().detail.requirementId, "demo-python");
});

test("全部 25 种要求与状态组合在两种筛选顺序下都选中同一人、同一格和同一项详情", () => {
  for (const requirement of ["", ...heatmap.DEMO_REQUIREMENTS.map(r => r.id)]) {
    for (const status of ["", ...verdicts.EVIDENCE_FILTERS.map(([key]) => key)]) {
      const rows = comparison.filterApplications(heatmap.HEATMAP_DEMO, "", requirement, status);
      for (const order of [["focus", "verdict"], ["verdict", "focus"]]) {
        const view = fixture();
        for (const field of order) view()[field](field === "focus" ? requirement : status);
        if (!rows.length) {
          assert.equal(view().detail, undefined);
          assert.deepEqual(view().pressed, []);
          continue;
        }
        for (const row of rows) {
          view().click(row.candidateName);
          const { name, detail, pressed } = view();
          assert.equal(name, row.candidateName);
          assert.ok(row.dimensions.includes(detail));
          if (requirement) assert.equal(detail.requirementId, requirement);
          assert.equal(comparison.filterApplications([row], "", detail.requirementId, status).length, 1);
          assert.equal(pressed.length, 1);
          assert.ok(pressed[0].startsWith(name + "，" + detail.title + "，"));
        }
      }
    }
  }
});

test("只按状态筛选再换人，详情必须来自此人且满足状态", () => {
  const view = fixture();
  view().verdict("supported_only");
  view().click("唐同学");
  assert.equal(view().name, "唐同学");
  assert.equal(view().detail.verdict, "supported");
  view().verdict("unsupported");
  assert.equal(view().name, "陈同学");
  assert.equal(view().detail.requirementId, "demo-test");
  view().verdict("needs_material");
  assert.equal(view().name, "陈同学");
  assert.ok(verdicts.isMaterialGap(view().detail.verdict));
  view().verdict("claimed_only");
  assert.equal(view().detail.verdict, "claimed_only");
});

test("表格和雷达联动，显式换项时只清除冲突的筛选条件", () => {
  const view = fixture();
  view().query("唐同学");
  view().focus("demo-test");
  view().verdict("supported_only");
  view().axis("demo-sql");
  assert.deepEqual(view().filters, ["唐同学", "demo-sql", "supported_only"]);
  assert.equal(view().detail.requirementId, "demo-sql");
  view().click("唐同学，Python 数据处理，");
  assert.deepEqual(view().filters, ["唐同学", "demo-python", ""]);
  assert.equal(view().detail.verdict, "partial");
  view().axis("demo-contribution");
  assert.equal(view().detail.verdict, "gap");
});

test("关键字和状态指向同一维度，空结果移除详情，清除后重新选择", () => {
  const view = fixture();
  view().query("pytest");
  view().verdict("supported_only");
  assert.equal(view().name, "唐同学");
  assert.equal(view().detail.requirementId, "demo-test");
  view().query("不存在的候选人");
  assert.equal(view().name, undefined);
  assert.equal(view().axis, undefined);
  view().click("清除筛选");
  assert.deepEqual(view().filters, ["", "", ""]);
  assert.equal(view().name, "林同学");
  assert.equal(view().detail.requirementId, "demo-python");
});
