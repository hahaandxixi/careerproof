import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import postcss from "postcss";
import * as evidenceDisplay from "../src/lib/evidence-display.ts";
import * as materialLink from "../src/lib/material-report-link.ts";
import * as display from "../src/lib/report-comparison-display.ts";
import * as navigation from "../src/lib/report-navigation.ts";
import * as pairs from "../src/lib/report-pair.ts";
import * as sourceLabels from "../src/lib/source-label.ts";

const require = createRequire(import.meta.url);
const react = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const root = new URL("../", import.meta.url);
const panelPath = "src/components/ReportComparisonPanel.tsx";
const viewPath = "src/components/ReportComparisonView.tsx";
const stylePath = "src/app/styles/cvd-diff.css";
const read = (path) => readFileSync(new URL(path, root), "utf8");

function loadComponent(path, modules) {
  const compiled = { exports: {} };
  const { code } = transform(read(path), {
    transforms: ["typescript", "jsx", "imports"],
    jsxRuntime: "automatic",
    production: true,
  });
  new Function("require", "module", "exports", code)(
    (id) => (Object.hasOwn(modules, id) ? modules[id] : require(id)),
    compiled,
    compiled.exports,
  );
  return compiled.exports.default;
}

test("the report panel renders scoped add, remove, and modify markers on business data", () => {
  const citation = (id) => ({
    citationId: id,
    sourceId: id,
    filePath: `src/${id}.ts`,
    lineStart: 1,
    lineEnd: 1,
    snippet: "return result;",
    contextComplete: true,
  });
  const added = citation("added");
  const removed = citation("removed");
  const reportItem = (requirementId, evidenceList = []) => ({
    requirementId,
    verdict: "supported",
    evidenceList,
  });
  const base = {
    id: "base",
    items: [reportItem("modified", [removed]), reportItem("removed")],
  };
  const current = {
    id: "current",
    items: [reportItem("modified", [added]), reportItem("added")],
  };
  const requirements = [
    {
      requirementId: "modified",
      title: "接口验证",
      status: "existing",
      baseRequirement: { weight: 2 },
      targetRequirement: { weight: 3 },
      addedEvidence: [added],
      removedEvidence: [removed],
      changes: ["evidence"],
    },
    {
      requirementId: "added",
      title: "测试新增",
      status: "added",
      addedEvidence: [],
      removedEvidence: [],
      changes: [],
    },
    {
      requirementId: "removed",
      title: "测试移除",
      status: "removed",
      addedEvidence: [],
      removedEvidence: [],
      changes: [],
    },
  ];
  const comparison = {
    baseId: base.id,
    targetId: current.id,
    baseMaterials: [],
    targetMaterials: [],
    items: requirements,
  };
  const View = loadComponent(viewPath, {
    "./ReportComparisonView.module.css": { __esModule: true, default: {} },
    "@/lib/source-limits": { sourceLimit: () => null },
    "@/lib/material-report-link": materialLink,
    "next/link": { __esModule: true, default: "a" },
    "@/lib/evidence-anchor": {},
    "@/lib/evidence-display": evidenceDisplay,
    "@/lib/report-comparison-display": display,
    "@/lib/report-navigation": navigation,
    "@/lib/source-label": sourceLabels,
  });
  const Panel = loadComponent(panelPath, {
    react: {
      useEffect() {},
      useMemo: () => ({}),
      useRef: (current) => ({ current }),
      useState: () => [
        {
          baseId: base.id,
          targetId: current.id,
          reports: [base, current],
          value: { comparison, base, current },
        },
      ],
    },
    "./ReportComparisonView": { __esModule: true, default: View },
    "@/lib/api/client": {},
    "@/lib/report-pair": pairs,
    "@/lib/report-navigation": navigation,
  });

  const html = renderToStaticMarkup(
    react.createElement(Panel, { report: current, revision: "test" }),
  );
  const surface = html.indexOf(
    'class="report-comparison-workbench cvd-diff-surface"',
  );
  assert.ok(
    surface > html.indexOf("报告版本对比") && html.includes("报告版本对比"),
  );
  assert.doesNotMatch(html.slice(0, surface), /cvd-diff-(?:badge|line|marker)/);
  for (const [kind, marker, label] of [
    ["add", "+", "新增要求"],
    ["del", "-", "移除要求"],
    ["mod", "~", "要求变化"],
    ["add", "+", "新增"],
    ["del", "-", "未再引用"],
  ]) {
    assert.ok(
      html.includes(
        `class="cvd-diff-badge cvd-diff-line--${kind}"><span aria-hidden="true" class="cvd-diff-marker">${marker}</span>${label}</span>`,
      ),
      `Missing ${kind} badge for ${label}`,
    );
  }
  assert.match(
    html,
    /<li class="[^"]*\bcvd-diff-line cvd-diff-line--mod"><span aria-hidden="true" class="cvd-diff-marker">~<\/span><span class="sr-only">修改：<\/span>权重：2 → 3<\/li>/,
  );
  assert.match(html, /<details><summary>查看引用明细<\/summary>/);
  assert.doesNotMatch(html, /<pre|return result;/);
});

test("comparison variants and borders stay scoped and use tokens", () => {
  const css = postcss.parse(read(stylePath));
  const boundary = "(.cvd-diff-surface) to (.embedded-code-slot)";
  for (const [kind, border] of [
    ["add", "solid"],
    ["del", "dashed"],
    ["mod", "double"],
  ]) {
    let matched = false;
    css.walkRules((rule) => {
      if (!rule.selectors.includes(`.cvd-diff-line--${kind}`)) return;
      assert.equal(rule.parent.name, "scope");
      assert.equal(rule.parent.params, boundary);
      const declarations = Object.fromEntries(
        rule.nodes.map(({ prop, value }) => [prop, value]),
      );
      assert.equal(declarations["--row-border-style"], border);
      assert.equal(declarations["--row-border"], `var(--diff-${kind}-border)`);
      assert.equal(declarations["--row-line"], `var(--diff-${kind}-line)`);
      matched = true;
    });
    assert.ok(matched, `Missing scoped variant ${kind}`);
  }
  let comparisonBorder;
  css.walkRules((rule) => {
    if (
      rule.selectors.includes(".cvd-diff-line") &&
      rule.nodes.some(({ prop }) => prop === "border-inline-start")
    ) {
      comparisonBorder = rule;
    }
  });
  assert.ok(comparisonBorder, "Missing scoped comparison borders");
  assert.equal(comparisonBorder.parent.params, boundary);
  assert.ok(
    comparisonBorder.selectors.includes(
      ".comparison-change-tags > .cvd-diff-badge",
    ),
  );
  assert.ok(
    comparisonBorder.selectors.includes(
      ".comparison-source-chart .cvd-diff-badge",
    ),
  );
  assert.equal(
    comparisonBorder.nodes.find(({ prop }) => prop === "border-inline-start")
      ?.value,
    "3px var(--row-border-style) var(--row-border)",
  );
});

test("comparison sources stay free of raw colors and pass Biome with the color plugin", () => {
  for (const path of [panelPath, viewPath, stylePath]) {
    assert.doesNotMatch(
      read(path),
      /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/i,
      path,
    );
  }
  const cli = fileURLToPath(
    new URL("node_modules/@biomejs/biome/bin/biome", root),
  );
  const check = spawnSync(
    process.execPath,
    [cli, "check", panelPath, viewPath, stylePath, "src/app/styles/tokens.css"],
    { cwd: fileURLToPath(root), encoding: "utf8" },
  );
  assert.ifError(check.error);
  assert.equal(check.status, 0, check.stdout + check.stderr);
});
