// V3 C2：求职者端岗位要求与报告历史摘要回归。只新增行为断言，不改动源码与既有测试。
// 用与 job-application-status-notice.test.mjs 相同的 sucrase 加载器渲染真实组件。
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, "../src");
const require = createRequire(import.meta.url);
const { transform } = require("sucrase");

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("next/") && !specifier.endsWith(".js")) {
      try { return nextResolve(specifier + ".js", context); } catch {}
      return nextResolve(specifier, context);
    }
    if (specifier.startsWith("@/")) {
      const base = path.join(SRC, specifier.slice(2));
      for (const candidate of [base, base + ".ts", base + ".tsx", path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
        try { return nextResolve(pathToFileURL(candidate).href, context); } catch {}
      }
      throw new Error(`无法解析别名导入：${specifier}`);
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier)) {
      for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx", ".js", "/index.js"]) {
        try { return nextResolve(new URL(specifier + suffix, context.parentURL).href, context); } catch {}
      }
      return nextResolve(specifier, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.endsWith(".module.css")) {
      return { format: "module", source: "export default new Proxy({}, { get: (_, name) => name })", shortCircuit: true };
    }
    if (url.endsWith(".json")) {
      return { format: "module", source: `export default ${readFileSync(fileURLToPath(url), "utf8")}`, shortCircuit: true };
    }
    if (url.endsWith(".ts") || url.endsWith(".tsx")) {
      const out = transform(readFileSync(fileURLToPath(url), "utf8"), {
        transforms: ["typescript", "jsx"], jsxRuntime: "automatic", production: false, filePath: url,
      });
      return { format: "module", source: out.code, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const view = await import(pathToFileURL(path.join(SRC, "components/JobDetailView.tsx")).href);
const history = await import(pathToFileURL(path.join(SRC, "components/ReportHistoryCard.tsx")).href);
const { JobRequirements } = view;
const { ReportDistributionLegend, ReportHistoryCard } = history;

function render(node) {
  return renderToStaticMarkup(node);
}

function requirement(id, rawText, skillName, weight, isRequired) {
  return { id, rawText, skillName, weight, isRequired, sourceQuote: rawText };
}

test("岗位要求：全部必备时给出总数提示，不再重复逐行标注“必要要求”", () => {
  const requirements = [
    requirement("r1", "熟悉 SQL 查询", "SQL", 5, true),
    requirement("r2", "能写自动化测试", "pytest", 4, true),
    requirement("r3", "读懂日志定位问题", "排障", 3, true),
  ];
  const html = render(React.createElement(JobRequirements, { requirements }));
  assert.match(html, /以下 3 项均为必备要求。/);
  assert.ok(!html.includes("要求类型"), "全必备时不应再显示冗余的“要求类型”列");
  assert.ok(!html.includes("必要要求"), "总数提示已表达必备，逐行不应重复");
  assert.ok(!html.includes("加分项"));
  assert.match(html, /<th scope="row"><p>1\. 熟悉 SQL 查询<\/p><\/th><td>SQL<\/td><td>5 \/ 5<\/td>/);
});

test("岗位要求：必备与加分混合时逐行区分类型，且不出现“全部必备”结论", () => {
  const requirements = [
    requirement("m1", "熟悉 TypeScript", "TypeScript", 4, true),
    requirement("m2", "有可视化经验", "图表", 2, false),
  ];
  const html = render(React.createElement(JobRequirements, { requirements }));
  assert.ok(!html.includes("均为必备要求"), "混合类型不得概括成全部必备");
  assert.match(html, /<th scope="col">要求类型<\/th>/);
  assert.match(html, /<td>必要要求<\/td>/);
  assert.match(html, /<td>加分项<\/td>/);
  assert.ok(html.indexOf("必要要求") !== html.indexOf("加分项"));
});

function report(id, jobId, title, createdAt, versionNumber, counts) {
  const summary = {
    id, jobId, jobTitle: title, candidateId: "cand-a1", candidateName: "林同学",
    createdAt, isLatestForJob: versionNumber === 2, jobReportCount: 2,
    materials: [{ id: `mat-${id}`, title: "订单分析", kind: "project", versionNumber, materialRole: "primary" }],
  };
  if (counts) summary.verdictCounts = counts;
  return summary;
}

const v1 = report("rep-v1", "job-a", "数据分析师", "2026-11-02T03:04:05Z", 1,
  { supported: 1, partial: 0, claimedOnly: 0, gap: 0, unsupported: 4, total: 5 });
const v2 = report("rep-v2", "job-a", "数据分析师", "2026-11-05T03:04:05Z", 2);

test("报告历史：同一列表只有一个全局图例，逐卡按自身计数显示，不误报缺口", () => {
  const html = render(React.createElement(React.Fragment, null,
    React.createElement(ReportDistributionLegend, null),
    React.createElement(ReportHistoryCard, { report: v1, own: true }),
    React.createElement(ReportHistoryCard, { report: v2, own: true }),
  ));
  assert.equal((html.match(/aria-label="报告证据图例"/g) ?? []).length, 1, "全局图例只能出现一次");
  assert.equal((html.match(/report-verdict-dot/g) ?? []).length, 5, "图例点位不得随卡片重复");
  assert.match(html, /v1/);
  assert.match(html, /v2/);
  // v1：1 项有证据支持、4 项未评估、总数 5，不把未分类差额算成其他状态。
  assert.match(html, /有证据支持 <strong>1\/5<\/strong>/);
  assert.match(html, /未评估 <strong>4<\/strong>/);
  assert.equal((html.match(/data-total="5"/g) ?? []).length, 1);
});

test("报告历史：缺少逐项计数时只写“暂无逐项统计”，不编造总数或缺口", () => {
  const html = render(React.createElement(ReportHistoryCard, { report: v2, own: true }));
  assert.match(html, /暂无逐项统计/);
  assert.ok(!html.includes("report-verdict-bar"), "无计数不得画比例条");
  assert.ok(!html.includes("data-total="), "无计数不得输出总数");
  assert.ok(!html.includes("未评估"), "无计数不得默认展示未评估缺口");
  assert.ok(!html.includes("共 0 项"));
});
