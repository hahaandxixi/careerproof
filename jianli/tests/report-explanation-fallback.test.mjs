import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { transform } = require("sucrase");
const src = fileURLToPath(new URL("../src/", import.meta.url));
const loaded = new Map();

function load(local) {
  if (local.endsWith(".module.css")) return {};
  const file = [local, `${local}.ts`, `${local}.tsx`, `${local}.js`].find(candidate => existsSync(candidate));
  assert.ok(file, local);
  if (loaded.has(file)) return loaded.get(file).exports;
  const output = { exports: {} };
  loaded.set(file, output);
  const { code } = transform(readFileSync(file, "utf8"), {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true, filePath: file,
  });
  new Function("require", "module", "exports", code)(specifier => {
    if (specifier.startsWith("@/")) return load(path.join(src, specifier.slice(2)));
    if (specifier.startsWith(".")) return load(path.resolve(path.dirname(file), specifier));
    return require(specifier);
  }, output, output.exports);
  return output.exports;
}

const { default: Reading } = load(path.join(src, "components/ReportRequirementReading.tsx"));
const { materialReportReturn } = load(path.join(src, "lib/material-report-link.ts"));

const source = {
  citationId: "R1-E1", projectVersionId: "project-v1", projectFileId: "saved-file", filePath: "src/check.py",
  lineStart: 7, lineEnd: 7, snippet: "return checked_result", contextComplete: true, provenance: "portfolio",
};
const item = {
  requirementId: "api-check", requirementTitle: "检查接口结果", skill: "FastAPI", weight: 4,
  verdict: "supported", confirmationStatus: "pending", explanation: "规则确认保存的接口返回值。",
  evidenceList: [source], aiCitationIds: [source.citationId], aiExplanation: "模型解释占位 R1-E1",
};
const report = {
  id: "report-a", analysisMode: "ai_evidence", aiProvider: "deepseek", items: [item], actionPlan: [],
  materials: [{ id: source.projectVersionId, kind: "project", title: "项目源码", versionNumber: 1 }],
};

for (const { name, itemStatus, reportFallback } of [
  { name: "failed explanation", itemStatus: "failed", reportFallback: false },
  { name: "report fallback", itemStatus: "validated", reportFallback: true },
]) {
  test(`${name} preserves the saved requirement, rule judgment, source and return targets`, () => {
    const entry = { ...item, aiStatus: itemStatus };
    const html = renderToStaticMarkup(React.createElement(Reading, {
      report: { ...report, items: [entry], aiFallbackUsed: reportFallback }, item: entry,
      canOpenMaterial: true, filter: "all", origin: "/reports",
    }));

    for (const value of [entry.requirementTitle, "判断依据", entry.explanation, "check.py", "return checked_result"]) {
      assert.ok(html.includes(value), value);
    }
    assert.doesNotMatch(html, /模型解释占位/);
    if (!reportFallback) assert.match(html, /本项保留规则判断，AI 解释未采用/);
    assert.match(html, /href="#requirement-api-check"/);
    const fileHref = html.match(/href="(\/materials\/project\/project-v1\?[^" ]+)"/)?.[1];
    assert.ok(fileHref);
    const fileLink = new URL(fileHref.replaceAll("&amp;", "&"), "http://localhost");
    assert.equal(fileLink.searchParams.get("lineStart"), "7");
    assert.equal(fileLink.searchParams.get("lineEnd"), "7");
    assert.equal(fileLink.searchParams.get("fileId"), "saved-file");
    assert.equal(materialReportReturn(Object.fromEntries(fileLink.searchParams)), "/reports/report-a?filter=all&from=%2Freports#citation-R1-E1");
  });
}
