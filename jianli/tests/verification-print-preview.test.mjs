import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createElement } from "react";
import * as jsx from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { transform } from "sucrase";
import * as identity from "../src/lib/demo-display-identity.js";
import * as heatmap from "../src/lib/heatmap-cell.js";
import * as labels from "../src/lib/source-label.ts";
import * as verdicts from "../src/lib/verdict-display.js";

const modules = {
  "react/jsx-runtime": jsx,
  "@/lib/demo-display-identity.js": identity,
  "@/lib/heatmap-cell.js": heatmap,
  "@/lib/source-label": labels,
  "@/lib/verdict-display.js": verdicts,
  "./VerificationPrintPreview.module.css": { preview: "preview", paper: "paper", scope: "scope" },
};
function load(name) {
  const source = readFileSync(new URL(`../src/components/${name}.tsx`, import.meta.url), "utf8");
  const { code } = transform(source, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  });
  const mod = { exports: {} };
  // Use the actual frozenReport guard without mounting the full report reader.
  new Function("require", "module", "exports", code)(id => modules[id] ?? {}, mod, mod.exports);
  modules[`./${name}`] = mod.exports;
  return mod.exports.default;
}
load("ApplicationFixedReport");
const Sheet = load("VerificationPrintSheet");
const Preview = load("VerificationPrintPreview");
const renderSheet = (application, report = application.report) =>
  renderToStaticMarkup(createElement(Sheet, { application, report }));
const renderPreview = application => renderToStaticMarkup(
  createElement(Preview, { application }, createElement("button", { disabled: true }, "打印核验摘要")),
);

function fixture() {
  const source = {
    projectVersionId: "version-first", filePath: "version-first/src/check.py", lineStart: 4, lineEnd: 10,
    snippet: "PRIVATE_CODE", explanation: "PRIVATE_QUOTE", contextNote: "PRIVATE_CONTEXT",
  };
  return {
    id: "a", jobId: "j", reportId: "r", candidateId: "c", status: "viewed",
    candidateName: "PRIVATE_PERSON", jobTitle: "PRIVATE_JOB", consentAt: "PRIVATE_TIME",
    report: {
      id: "r", jobId: "j", candidateId: "c", summary: "PRIVATE_SUMMARY", jobTitle: "PRIVATE_POSITION",
      materials: [{ kind: "project", id: "version-first", versionNumber: 1, title: "清洗工具", contentHash: "PRIVATE_HASH" }],
      items: [{
        requirementId: "q", requirementTitle: "校验输入", verdict: "supported", explanation: "PRIVATE_REASON",
        claimText: "PRIVATE_RESUME", aiExplanation: "PRIVATE_AI", reviewerNote: "PRIVATE_NOTE",
        evidenceList: [source, { ...source, projectVersionId: "version-second", filePath: "PRIVATE_NEW.py" }],
      }],
    },
  };
}

test("preview embeds the exact print sheet and keeps the board's print control outside it", () => {
  const application = fixture();
  const html = renderPreview(application);
  const sheet = renderSheet(application);
  assert.ok(html.includes(sheet));
  assert.match(html, /<aside[^>]*><h2>摘要<\/h2>.*导出内容.*仅限站内查看.*<button disabled="">打印核验摘要/);
  assert.doesNotMatch(sheet, /button|仅限站内查看|导出内容/);
  assert.match(sheet, /清洗工具 · 第 1 版.*校验输入.*有证据支持.*src\/check\.py.*L4–L10/);
  assert.doesNotMatch(html, /PRIVATE_|version-first|version-second|<pre|<code/);
});

test("withdrawal or mismatched report, job or candidate removes the preview and all print data", () => {
  for (const changes of [{ status: "withdrawn" }, { reportId: "other" }, { jobId: "other" }, { candidateId: "other" }]) {
    const application = { ...fixture(), ...changes };
    assert.equal(renderPreview(application), "");
    assert.equal(renderSheet(application), '<article class="verification-print-sheet"></article>');
  }
  const application = fixture();
  assert.equal(renderPreview({ ...application, report: undefined }), "");
  assert.doesNotMatch(renderSheet(application, fixture().report), /清洗工具|校验输入/);
});

test("the printed snapshot preserves partial support and evidence gaps separately", () => {
  const application = fixture();
  const item = application.report.items[0];
  application.report.items = ["partial","gap","not_evaluated"].map((verdict, index) =>
    ({...item, requirementId:String(index), verdict}));
  assert.match(renderPreview(application), /部分支持.*证据不足.*尚未评估/);
});

test("unknown decisions, unbound locations and review text cannot leak into the sheet", () => {
  const application = fixture();
  const [item] = application.report.items;
  item.verdict = "PRIVATE_VERDICT";
  item.confirmationStatus = "rejected";
  item.evidenceList[0].projectVersionId = null;
  const html = renderPreview(application);
  assert.match(html, /待核实.*本人已驳回.*暂无引用/);
  assert.doesNotMatch(html, /PRIVATE_|check\.py|L4–L10/);
});

test("historical report without a material list never borrows newer project names or paths", () => {
  const application = fixture();
  application.report.materials = [];
  application.report.items[0].evidenceList[0].projectVersionId = null;
  const sheet = renderSheet(application);
  assert.match(sheet, /未记录材料版本.*历史来源 · 版本未记录.*L4–L10/);
  assert.doesNotMatch(sheet, /PRIVATE_|清洗工具|check\.py/);
});
