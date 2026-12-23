import { transform } from "sucrase";
import { renderToStaticMarkup } from "react-dom/server";
import { createRequire } from "node:module";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = name => readFileSync(new URL("../src/components/" + name, import.meta.url), "utf8");

test("technical reviewer focused score view keeps history collapsed and links score rows to evidence", () => {
  const source = read("TechnicalReview.tsx");
  assert.ok(source.includes('id="technical-score"'));
  assert.ok(source.includes("className={styles.scoreView}"));
  assert.ok(source.includes("onEvidence={chooseRequirement}"));
  assert.ok(source.includes('<History rounds={completed} />'));
  assert.ok(!source.includes("open={i === rounds.length - 1}"));
  assert.ok(source.includes("双方交齐才算完成本轮"));
  assert.ok(!source.includes("去完成面试"));
  assert.ok(read("TechnicalHandoff.tsx").includes("{!scoring && <strong>"));
  assert.ok(source.includes("className={styles.layout}"));
});

test("technical evidence selects linked snippets without a stale preview and exposes file, version and lines", () => {
  const source = read("TechnicalEvidence.tsx");
  assert.ok(source.includes("role=\"button\""));
  assert.ok(source.includes("aria-pressed={active}"));
  assert.ok(source.includes("aria-pressed={i === safeIndex}"));
  assert.ok(source.includes("sourceVersion(active, report.materials)"));
  assert.ok(source.includes("第 {active.lineStart}–{active.lineEnd} 行"));
  assert.ok(source.includes("没有可查看的授权片段"));
  assert.ok(source.includes("const identity = `${axis.requirementId}|${signature}`"));
});

test("技术核验优先展示当前技能的项目代码，缺少片段时只提示核实", () => {
  const { code } = transform(read("TechnicalEvidence.tsx"), {
    transforms: ["jsx", "typescript", "imports"], jsxRuntime: "automatic", production: true,
  });
  const require = createRequire(import.meta.url);
  const react = require("react");
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    if (id === "react" || id === "react/jsx-runtime") return require(id);
    if (id === "@/lib/source-label") return { sourceRelativePath: source => source.filePath };
    if (id === "./EvidenceSnippet") return { __esModule: true, default: ({ evidence }) => evidence.snippet };
    return {};
  }, mod, mod.exports);
  const axes = ["SQL", "Redis"].map(label => ({ requirementId: label, label, title: label, base: null }));
  const report = { materials: [], items: [{ requirementId: "SQL", evidenceList: [
    { filePath: "readme.md", snippet: "说明文字", lineStart: 1, lineEnd: 2 },
    { filePath: "booking.py", snippet: "SELECT room FROM booking", lineStart: 31, lineEnd: 34 },
  ] }] };
  const render = chosen => renderToStaticMarkup(react.createElement(mod.exports.MaterialEvidence,
    { axes, chosen, application: {}, report, scoring: true, onChoose() {} }));
  const sql = render("SQL");
  assert.match(sql, /booking\.py.*第 31–34 行.*SELECT room FROM booking.*readme\.md.*材料参考分/);
  assert.doesNotMatch(sql, /说明文字/);
  const redis = render("Redis");
  assert.match(redis, /没有可查看的授权片段。请向候选人核实/);
  assert.doesNotMatch(redis, /booking\.py|未实现/);
});

test("technical handoff keeps one scheduling area and sends supplement, reschedule and cancel actions", () => {
  const source = read("TechnicalHandoff.tsx");
  assert.ok(source.includes('"通知 HR 约面"'));
  assert.ok(source.includes('action: "update"'));
  assert.ok(source.includes('action: "reschedule"'));
  assert.ok(source.includes("action: ending"));
  assert.ok(source.includes('setEnding("cancel")'));
  assert.ok(source.includes('setEnding("no_show")'));
  assert.ok(source.includes("invited && started"));
  assert.ok(source.includes("原可约时间"));
  assert.ok(source.includes("已提交改期时间"));
  assert.ok(source.includes("确认取消"));
  assert.ok(source.includes("onChange(\"本轮约面已取消。\")"));
});

test("HR 要求补充时段时，原时间只出现一次，仍能补充或取消", () => {
  const { code } = transform(read("TechnicalHandoff.tsx"), {
    transforms: ["jsx", "typescript", "imports"], jsxRuntime: "automatic", production: true,
  });
  const require = createRequire(import.meta.url);
  const react = require("react");
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    if (id === "react" || id === "react/jsx-runtime") return require(id);
    if (id === "@/lib/interview-rounds") return { interviewLocked: () => false, interviewName: () => "一面" };
    return {};
  }, mod, mod.exports);
  const html = renderToStaticMarkup(react.createElement(mod.exports.default, {
    application: {}, current: { status: "needs_update", version: 1, format: "video", durationMin: 30,
      preferredSlots: ["2030-06-20T16:30:00"], feedback: "再提供一个上午时段" },
  }));
  assert.equal(html.match(/16:30/g)?.length, 1);
  assert.match(html, /原可约时间（保留）.*再提供一个上午时段.*把时间发给 HR.*取消本轮约面/s);
});

test("technical styles use warm tokens, 200ms motion and reduced motion fallback", () => {
  const css = read("TechnicalReview.module.css");
  assert.ok(css.includes("--tech-canvas: var(--workbench-canvas, var(--bg-paper))"));
  assert.ok(css.includes("--tech-motion: 200ms var(--ease-ui-out)"));
  assert.ok(css.includes("--tech-radius: 16px"));
  assert.ok(css.includes("@media (prefers-reduced-motion: reduce)"));
  assert.ok(css.includes("transition: none"));
});

test("每条技术雷达轴都能从对应扇区点选，相邻扇区连续且不重复覆盖", () => {
  const { code } = transform(read("TechnicalEvidence.tsx") + "\nexport { Radar };", {
    transforms: ["jsx", "typescript", "imports"], jsxRuntime: "automatic", production: true,
  });
  const require = createRequire(import.meta.url);
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(
    id => id === "react" || id === "react/jsx-runtime" ? require(id) : {}, mod, mod.exports,
  );
  for (let count = 3; count <= 8; count++) {
    const axes = Array.from({ length: count }, (_, i) => ({
      requirementId: String(i), label: "SQL " + i, title: "统计", base: i ? 60 : null,
    }));
    const html = renderToStaticMarkup(mod.exports.Radar({ axes, selectedId: "0", onChoose() {} }));
    const sectors = [...html.matchAll(/<path d="M205 124 L([^A]+) A98 98 0 0 1 ([^Z]+) Z"/g)];
    assert.equal(sectors.length, count);
    assert.equal((html.match(/role="button"/g) ?? []).length, count);
    for (const [i, [, start, end]] of sectors.entries()) {
      const [x, y] = end.split(" ").map(Number);
      const [nextX, nextY] = sectors[(i + 1) % count][1].split(" ").map(Number);
      assert.ok(Math.hypot(x - nextX, y - nextY) < 1e-6);
      const [a, b] = start.split(" ").map(Number);
      assert.ok(Math.abs(Math.hypot(x - a, y - b) - 196 * Math.sin(Math.PI / count)) < 1e-6);
    }
  }
});
