import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createRequire } from "node:module";
import { transform } from "sucrase";
import * as selection from "../src/lib/recommendation-selection.ts";
import * as identity from "../src/lib/demo-display-identity.js";

const require = createRequire(import.meta.url);
const { renderToStaticMarkup } = require("react-dom/server");
const source = readFileSync(new URL("../src/components/ProjectExploration.tsx", import.meta.url), "utf8");
const { code } = transform(source, {
  transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
});
const projects = [{ name: "订单", versions: [
  { id: "old", versionNumber: 1, status: "completed" },
  { id: "new", versionNumber: 2, status: "completed" },
] }];
const preview = {
  scannedCount: 8, candidateCount: 7, resultCount: 1,
  primaryDirection: "data_analysis", summary: "预览",
  materials: [{ kind: "project", id: "old" }],
  skippedProjects: [{ projectVersionId: "new", reason: "参考材料不计入个人证据" }],
  recommendations: [{
    jobId: "job", category: "data_analysis", jobTitle: "数据处理", companyName: "云栈科技",
    city: "广州", requirementCount: 2, assessedCount: 2, partialCount: 0, supportedCount: 1,
    gaps: ["按日汇总"], requirements: [
      { requirementId: "one", text: "按门店分组", ruleVerdict: "supported" },
      { requirementId: "two", text: "按日汇总", ruleVerdict: "gap" },
    ],
    evidence: [{ requirementId: "one", projectVersionId: "old", lineStart: 3, lineEnd: 5, snippet: "SELECT" }],
  }],
};

function render(result, request) {
  const state = [projects, ["old", "new"], result, "", false, 0];
  const mocks = {
    "react/jsx-runtime": require("react/jsx-runtime"),
    react: { useState: () => [state.shift(), () => {}], useEffect() {}, useRef: () => ({ current: null }) },
    "next/link": ({ href, children }) => require("react").createElement("a", { href }, children),
    "@/lib/use-open-jobs": { useOpenJobs: rows => ({rows}) },
    "@/lib/api/client": { request, errorMessage: String },
    "@/lib/api/domain": { CATEGORY_LABELS: { data_analysis: "数据分析" } },
    "@/lib/demo-display-identity.js": identity, "@/lib/recommendation-selection": selection,
    "@/lib/source-label": { sourceLabel: () => "订单 · 第 1 版" },
    "./ProjectVersionPicker": () => null, "./EvidenceSnippet": ({ evidence }) => evidence.snippet,
    "./ProjectExploration.module.css": {},
  };
  const mod = { exports: {} };
  new Function("require", "module", "exports", code)(name => mocks[name], mod, mod.exports);
  return mod.exports.default({ initialIds: [] });
}

test("preview sends just the selected project versions without creating a formal task", async () => {
  const calls = [];
  const tree = render(null, async (path, init) => { calls.push([path, init.method, JSON.parse(init.body)]); });
  function find(node) {
    if (!node?.props) return;
    if (node.type === "button" && node.props.children === "预览岗位方向") return node;
    return require("react").Children.toArray(node.props.children).map(find).find(Boolean);
  }
  await find(tree).props.onClick();
  assert.deepEqual(calls, [["/project-job-previews", "POST", { projectVersionIds: ["old", "new"] }]]);
});

test("formal navigation carries only usable versions and identifies the exact requirement", () => {
  const html = renderToStaticMarkup(render(preview));
  assert.match(html, /扫描 8 个岗位 · 去重后 7 个 · 展示 1 个/);
  assert.match(html, /已跳过「订单 · 第 2 版」/);
  assert.match(html, /项目里有依据 · 按门店分组/);
  assert.match(html, /第 3–5 行/);
  assert.match(html, /\/jobs\/job\?resumeVersionId=&amp;projectVersionId=old#job-match/);
  assert.doesNotMatch(html, /projectVersionId=new/);
});

test("ambiguous or unselected citations are never shown", () => {
  for (const bad of ["duplicate", "skipped"]) {
    const value = structuredClone(preview);
    const job = value.recommendations[0];
    if (bad === "skipped") job.evidence[0].projectVersionId = "new";
    else job.requirements.push(job.requirements[0]);
    assert.doesNotMatch(renderToStaticMarkup(render(value)), /SELECT/);
  }
});
