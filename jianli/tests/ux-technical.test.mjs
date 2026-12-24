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
  // Returning to a job changes only the query and fragment. The board needs
  // a real navigation to drop the open record and restore the selected queue.
  assert.match(source, /<a href=\{`\$\{queue\}#.*?返回待办<\/a>/);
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
  assert.ok(source.includes("授权材料尚不能确认这项要求"));
  assert.ok(source.includes("const identity = `${axis.requirementId}|${signature}`"));
});

function renderEvidence(report, axes, chosen, scoring = true) {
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
  return renderToStaticMarkup(react.createElement(mod.exports.MaterialEvidence,
    { axes, chosen, application: {}, report, scoring, onChoose() {} }));
}

test("技术核验优先展示当前技能的项目代码，缺少片段时只提示核实", () => {
  const axes = ["SQL", "Redis"].map(label => ({ requirementId: label, label, title: label, base: null }));
  const report = { jobCategory: "software", materials: [], items: [{ requirementId: "SQL", evidenceList: [
    { filePath: "readme.md", snippet: "说明文字", lineStart: 1, lineEnd: 2 },
    { filePath: "booking.py", snippet: "SELECT room FROM booking", lineStart: 31, lineEnd: 34 },
  ] }] };
  const sql = renderEvidence(report, axes, "SQL");
  assert.match(sql, /实现方式和测试结果/);
  assert.match(sql, /booking\.py.*第 31–34 行.*SELECT room FROM booking.*readme\.md.*材料参考分/);
  assert.doesNotMatch(sql, /说明文字/);
  const redis = renderEvidence(report, axes, "Redis");
  assert.match(redis, /授权材料尚不能确认这项要求/);
  assert.doesNotMatch(redis, /booking\.py|未实现/);
});

test("按投递时类别和当前要求切换核实重点，缺片段不推断未完成", () => {
  for (const [jobCategory, label, expected] of [
    ["data_analysis", "趋势对比", "数据来源、处理方法和结论"],
    ["operations", "社群增长", "目标、执行过程和复盘"],
    ["software", "Excel", "数据来源、处理方法和结论"],
    ["other", "活动策划", "目标、执行过程和复盘"],
    ["design", "交互原型", "本人负责的部分和实际成果"],
  ]) {
    const report = { jobCategory, materials: [], items: [{ requirementId: "a", evidenceList: [] }] };
    const html = renderEvidence(report, [{ requirementId: "a", label, title: label, base: null }], "a", false);
    assert.ok(html.includes(expected), label);
    assert.match(html, /授权材料尚不能确认这项要求/);
    assert.doesNotMatch(html, /代码|未实现|没做|处原文|历史来源|测试结果/);
  }
});

test("运营核验保留本人文档原文、行号与参考标记，不优先预览第三方或代码", () => {
  const axes = [{ requirementId: "plan", label: "渠道推广", title: "渠道推广", base: null }];
  const report = { jobCategory: "operations", materials: [], items: [{ requirementId: "plan", evidenceList: [
    { filePath: "template.md", snippet: "参考模板原文", lineStart: 1, lineEnd: 3, provenance: "reference" },
    { filePath: "promotion.md", snippet: "渠道目标原文", lineStart: 4, lineEnd: 7, provenance: "portfolio" },
    { filePath: "metrics.py", snippet: "计算函数原文", lineStart: 8, lineEnd: 9, provenance: "portfolio" },
  ] }] };
  const html = renderEvidence(report, axes, "plan");
  assert.match(html, /目标、执行过程和复盘.*3 处原文.*promotion\.md.*第 4–7 行.*渠道目标原文.*template\.md.*参考资料.*metrics\.py/);
  assert.doesNotMatch(html, /参考模板原文|计算函数原文|代码在哪里/);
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

test("核验与评分共用首屏档案和一张画像，各宽度都保留首字人像", () => {
  const source = read("TechnicalReview.tsx");
  assert.equal(source.match(/<JobPortrait /g)?.length, 1);
  assert.ok(source.indexOf("<CandidateProfile ") < source.indexOf("<MaterialEvidence "));
  assert.ok(source.indexOf("<JobPortrait ") < source.indexOf("<MaterialEvidence "));
  assert.doesNotMatch(source, /查看个人档案和岗位画像|填写核验意见|提交本轮意见.*↓/);
  assert.doesNotMatch(read("TechnicalReview.module.css"), /\.avatar\s*\{[^}]*display:\s*none/);
  const { code } = transform(read("TechnicalEvidence.tsx"), {
    transforms: ["jsx", "typescript", "imports"], jsxRuntime: "automatic", production: true,
  });
  const require = createRequire(import.meta.url);
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(id => {
    if (id === "react" || id === "react/jsx-runtime") return require(id);
    if (id === "@/lib/demo-display-identity.js") return {
      identityLabel: x => x, displayMaterialTitle: x => x, displayJobTitle: x => x,
    };
    return {};
  }, mod, mod.exports);
  const profile = renderToStaticMarkup(mod.exports.CandidateProfile({
    application: { candidateName: "杜乔", jobTitle: "数据分析", createdAt: "2026-01-01", email: "hidden@example.org" },
    report: { items: [], materials: [{ kind: "project", title: "销售分析" },
      { kind: "project", materialRole: "reference", title: "第三方模板" }] }, state: "待核验",
  }));
  assert.match(profile, /data-avatar.*<span>杜<\/span>.*<h1[^>]*>杜乔.*数据分析.*待核验.*销售分析.*项目 1 份 · 参考资料 1 份/);
  assert.doesNotMatch(profile, /hidden@|第三方模板|项目 2 份/);
  for (const size of [1, 2, 3, 5, 9]) {
    const axes = Array.from({length: size}, (_, i) => ({ requirementId: String(i), label: "技能" + i, base: null }));
    const chart = renderToStaticMarkup(mod.exports.JobPortrait({ axes, selectedId: "0", onChoose() {} }));
    assert.equal(chart.includes("<svg"), size >= 3 && size <= 8);
    assert.equal(chart.match(/aria-pressed=/g)?.length, size);
    assert.equal(chart.match(/aria-pressed="true"/g)?.length, 1);
    assert.doesNotMatch(chart, /<meter/);
  }
});
