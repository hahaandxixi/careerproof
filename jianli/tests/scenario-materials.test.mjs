import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { comparableApplicationGroup } from "../src/lib/application-comparison.ts";

const require = createRequire(import.meta.url);
const { transform } = require("sucrase");
const source = readFileSync(new URL("../src/components/ScenarioMaterials.tsx", import.meta.url), "utf8");
const compiled = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "classic" }).code;
const compiledModule = { exports: {} };
new Function("module", "exports", "React", compiled)(compiledModule, compiledModule.exports, React);
const Component = compiledModule.exports.default;
const catalog = JSON.parse(readFileSync(new URL("../../demo/market-scenarios.json", import.meta.url), "utf8"));

test("each canonical sample renders its own real downloadable files", () => {
  const paired = catalog.scenarios.filter(scenario => scenario.resumeFile && scenario.projectFile);
  assert.equal(paired.length, 3, "the original three material pairs must remain available");
  for (const scenario of paired) {
    const html = renderToStaticMarkup(React.createElement(Component, {
      title: scenario.title, companyName: catalog.companyName, isDemo: true,
    }));
    for (const field of ["resumeFile", "projectFile"]) {
      assert.ok(html.includes(`/demo-assets/scenarios/${scenario[field]}`), scenario.title);
      assert.ok(existsSync(new URL(`../public/demo-assets/scenarios/${scenario[field]}`, import.meta.url)));
    }
    assert.match(html, /href="\/portfolio"/);
    assert.match(html, /去「我的材料」上传/);
    assert.equal((html.match(/\bdownload=""/g) ?? []).length, 2);
    assert.doesNotMatch(html, /<form\b|<button\b/);
  }
});

test("new discovery-only samples do not advertise nonexistent downloads", () => {
  const unpaired = catalog.scenarios.filter(scenario => !scenario.resumeFile);
  assert.equal(unpaired.length, 6);
  for (const scenario of unpaired) assert.equal(renderToStaticMarkup(React.createElement(Component, {
    title: scenario.title, companyName: catalog.companyName, isDemo: true,
  })), "");
});

test("ordinary jobs and unrecognized samples do not get unrelated materials", () => {
  for (const props of [
    { title: catalog.scenarios[0].title, companyName: catalog.companyName, isDemo: false },
    { title: catalog.scenarios[0].title, companyName: "真实企业", isDemo: true },
    { title: "其他岗位", companyName: catalog.companyName, isDemo: true },
  ]) assert.equal(renderToStaticMarkup(React.createElement(Component, props)), "");
});

test("demo page delegates cases to the gallery, links the enterprise and lab demos, and retains usage boundaries", () => {
  const samples = JSON.parse(readFileSync(new URL("../src/app/demo/samples.json", import.meta.url), "utf8"));
  const page = readFileSync(new URL("../src/app/demo/page.tsx", import.meta.url), "utf8");
  const mod = { exports: {} };
  const modules = {
    react: React,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: props => React.createElement("a", props) },
    "@/components/SourceCoverageDemo": { __esModule: true, default: () => null },
    "@/components/DemoCaseGallery": { __esModule: true, default: ({samples}) => React.createElement("div", {"data-cases": samples.length}) },
    "@/components/StickyRail": { __esModule: true, default: ({children}) => React.createElement("aside", null, children) },
    "./samples.json": { __esModule: true, default: samples },
    "./coverage.json": { __esModule: true, default: [] },
  };
  new Function("require", "module", "exports", transform(page, {transforms:["typescript","jsx","imports"],jsxRuntime:"automatic",production:true}).code)(id => { assert.ok(id in modules,id); return modules[id]; },mod,mod.exports);
  const html=renderToStaticMarkup(React.createElement(mod.exports.default));
  assert.ok(html.includes(`data-cases="${samples.length}"`));
  assert.match(html, /<h1[^>]*>示例材料库<\/h1>/);
  assert.match(html, /href="\/portfolio"[^>]*>进入我的材料/);
  assert.match(html, /href="\/demo\/enterprise-scenario"[^>]*>企业对照示例/);
  assert.match(html, /href="\/demo\/lab"[^>]*>底层技术实验台/);
  assert.match(html, /这些材料可用于练习岗位核对/);
  assert.match(html, /代码不会执行，报告和投递由你发起/);
  assert.doesNotMatch(html, /规则覆盖与来源演示|demo\/heatmap/);
});

test("enterprise scenario keeps the same eligible pair, sources and three separate cases", () => {
  const page = readFileSync(new URL("../src/app/demo/enterprise-scenario/page.tsx", import.meta.url), "utf8");
  const mod = { exports: {} };
  let pair;
  const modules = {
    "react/jsx-runtime": require("react/jsx-runtime"),
    "next/link": { __esModule: true, default: props => React.createElement("a", props) },
    "@/components/ApplicationBoard.module.css": { __esModule: true, default: { board: "board" } },
    "@/components/CandidatePairComparison": { __esModule: true, default: ({ candidates, workbench }) => {
      assert.equal(workbench, true);
      pair = candidates;
      return null;
    } },
    "@/lib/application-comparison": { comparableApplicationGroup },
  };
  const compiledPage = transform(page, {
    transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", production: true,
  }).code;
  new Function("require", "module", "exports", compiledPage)(id => {
    assert.ok(id in modules, id);
    return modules[id];
  }, mod, mod.exports);
  const html = renderToStaticMarkup(React.createElement(mod.exports.default));

  assert.match(html, /<h1[^>]*>企业审阅示例<\/h1>/);
  assert.equal((html.match(/示例/g) ?? []).length, 1);
  assert.match(html, /href="\/demo"/);
  assert.match(html, /陈舟 · 比较依据不同/);
  assert.match(html, /许言 · 投递时的要求不完整/);
  assert.match(html, /沈禾 · 岗位要求或权重不同/);
  assert.match(html, /检查输入数据格式（权重2）/);
  const sharedMaterial = "固定材料：清洗脚本 · 第 1 版";
  assert.equal(html.split(sharedMaterial).length - 1, 1);
  assert.ok(html.indexOf(sharedMaterial) < html.indexOf("陈舟 · 比较依据不同"));
  assert.equal(html.split("岗位要求：").length - 1, 3);
  assert.doesNotMatch(html, /受控|合成|自动隔离|分组函数|comparisonBasis|different-basis|scenario-basis|不写入数据库/);
  assert.deepEqual(pair.map(({ id, candidateName }) => [id, candidateName]), [["a", "林晓"], ["b", "周宁"]]);
  for (const { report } of pair) {
    assert.equal(report.materials[0].title, "清洗脚本");
    assert.equal(report.materials[0].versionNumber, 1);
    assert.deepEqual(report.items.map(({ requirementId, verdict }) => [requirementId, verdict]), [
      ["r-python", "supported"], ["r-sql", "claimed_only"],
    ]);
    const [source] = report.items[0].evidenceList;
    assert.equal(source.filePath, "pipeline.py");
    assert.equal(source.projectVersionId, report.materials[0].id);
    assert.equal(source.snippet, "def clean(rows):\n    return [row.strip() for row in rows]");
    assert.doesNotMatch(JSON.stringify(report), /受控|合成/);
  }
});
