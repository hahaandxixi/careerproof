import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import * as comparison from "../src/lib/application-comparison.ts";
import * as matrix from "../src/lib/heatmap-demo.ts";
import * as lab from "../src/lib/public-evidence-lab.ts";
import * as scales from "../src/lib/support-index.js";
import * as verdicts from "../src/lib/verdict-display.js";

const require = createRequire(import.meta.url);
function component(name, imports) {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const { code } = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic" });
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => imports[id] ?? require(id), mod, mod.exports);
  return initial => renderToStaticMarkup(createElement(mod.exports.default, { initial }));
}

const renderMatrix = component("HeatmapDemo", {
  "@/lib/application-comparison": comparison,
  "@/lib/heatmap-demo": matrix,
  "@/lib/support-index.js": scales,
  "@/lib/verdict-display.js": verdicts,
  "./SkillRadar": { __esModule: true, default: () => null },
});
const renderLab = component("PublicEvidenceLab", { "@/lib/public-evidence-lab": lab });
const filters = { query: "", focus: "", verdict: "", candidateId: "", requirementId: "" };
const status = html => html.match(/<p\b[^>]*role="status"[^>]*>(.*?)<\/p>/s)[1].replace(/<[^>]+>/g, "");
const cells = html => [...html.matchAll(/<td\b[^>]*><button ([^>]*)>(.*?)<\/button><\/td>/gs)];

test("12 个预设格的读屏名称都说明人、要求、原状态和无个人原文", () => {
  const buttons = cells(renderMatrix());
  assert.equal(buttons.length, 12);
  let index = 0;
  for (const row of matrix.HEATMAP_DEMO) for (const item of row.dimensions) {
    const [, attrs] = buttons[index++];
    const label = attrs.match(/aria-label="([^"]+)"/)[1];
    assert.ok(label.startsWith(`${row.candidateName}，${item.title}，${matrix.DEMO_LABELS[item.verdict]}`), label);
    assert.match(label, /预设.*不含个人原文/);
  }
});

test("恢复任一格时只在该格显示选中标记，表旁同步人、要求和原状态", () => {
  for (const row of matrix.HEATMAP_DEMO) for (const item of row.dimensions) {
    const html = renderMatrix({ ...filters, candidateId: row.id, requirementId: item.requirementId });
    const marked = cells(html).filter(([, , body]) => body.includes("已选"));
    assert.equal(marked.length, 1);
    const [, attrs, body] = marked[0];
    assert.match(attrs, /aria-pressed="true"/);
    assert.match(body, /无个人原文/);
    assert.ok(attrs.includes(matrix.demoCellClass(item.verdict)));
    const value = body.split("<")[0];
    assert.ok(value.startsWith(matrix.DEMO_LABELS[item.verdict]));
    assert.ok(attrs.includes(`${row.candidateName}，${item.title}，${value}，`));
    assert.ok(status(html).includes(`${row.candidateName} · ${item.title} · ${value}`));
    assert.match(status(html), /预设数据，不含个人原文/);
  }
});

test("筛选后按实际命中的人和要求显示，空结果不留旧选择", () => {
  const initial = { ...filters, candidateId: matrix.HEATMAP_DEMO[0].id, requirementId: "demo-python",
    focus: "demo-test", verdict: "supported_only" };
  const selectedStatus = status(renderMatrix(initial));
  assert.ok(selectedStatus.includes(`唐同学 · 自动化测试 · ${matrix.DEMO_LABELS.supported} · 100`), selectedStatus);
  assert.match(selectedStatus, /预设数据，不含个人原文/);
  const empty = renderMatrix({ ...initial, verdict: "claimed_only" });
  assert.equal(cells(empty).length, 0);
  assert.equal(status(empty), "显示 0 位候选人");
});

test("两种模式均在检索选择和源码旁标明订单示例独立于候选人", () => {
  for (const mode of ["lexical", "hybrid"]) for (const dimension of lab.PUBLIC_LAB_DIMENSIONS) {
    const html = renderLab({ mode, dimensionId: dimension.id, drillId: lab.PUBLIC_GUARD_DRILLS[0].id });
    const heading = html.match(/<header[^>]*>(.*?)<\/header>/s)[1];
    assert.match(heading, /订单示例.*检索方式对比实验.*不等同于.*材料判定/);
    const originId = heading.match(/<p id="([^"]+)"/)[1];
    const group = html.match(/<div class="lab-dimensions"[^>]*>/)[0];
    assert.ok(group.includes(`aria-describedby="${originId}"`));
    const pane = html.match(/<div [^>]*role="region"[^>]*class="lab-code-pane"[^>]*>/)[0];
    assert.ok(pane.includes(`aria-describedby="${originId}"`));
    assert.ok(pane.includes(dimension.title) && pane.includes(dimension[mode].verdictLabel));
    assert.match(html, /class="lab-code-badge">订单示例/);
    assert.doesNotMatch(html, /[唐林陈]同学/);
  }
});
