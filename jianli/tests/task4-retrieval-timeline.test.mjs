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
const { resolveRetrievalMode } = await import(pathToFileURL(path.join(SRC, "lib/retrieval-mode.ts")).href);
const { default: ReportPaperHeader } = await import(pathToFileURL(path.join(SRC, "components/ReportPaperHeader.tsx")).href);
const { default: ReportEvidenceTimeline } = await import(pathToFileURL(path.join(SRC, "components/ReportEvidenceTimeline.tsx")).href);
const baseReport = JSON.parse(readFileSync(path.join(here, "fixtures/agent-evidence-report.json"), "utf8"));

test("resolveRetrievalMode strictly binds to persisted backend metadata without faking ONNX", () => {
  const semantic = { ...baseReport, retrievalSummary: { mode: "detector_lexical_semantic", windowCount: 4, candidateCount: 2, lexicalCandidateCount: 1 } };
  assert.equal(resolveRetrievalMode(semantic).label, "混合语义检索已启用");
  assert.equal(resolveRetrievalMode(semantic).semanticActive, true);

  const nullCounts = { ...baseReport, retrievalSummary: { mode: "detector_lexical_semantic", windowCount: null, candidateCount: null, lexicalCandidateCount: null } };
  assert.ok(resolveRetrievalMode(nullCounts).detail.includes("未知"));

  const degraded = { ...baseReport, retrievalSummary: { mode: "lexical_fallback", windowCount: 0, candidateCount: 0, lexicalCandidateCount: 1 } };
  assert.equal(resolveRetrievalMode(degraded).label, "词法降级模式");
  assert.equal(resolveRetrievalMode(degraded).semanticActive, false);

  const groundingFailed = { ...baseReport, retrievalSummary: { mode: "grounding_failed" } };
  assert.equal(resolveRetrievalMode(groundingFailed).tone, "degraded");
  assert.equal(resolveRetrievalMode(groundingFailed).semanticActive, false);

  const disabled = { ...baseReport, retrievalSummary: { mode: "lexical_disabled" } };
  assert.equal(resolveRetrievalMode(disabled).semanticActive, false);
  assert.ok(!resolveRetrievalMode(disabled).label.includes("已启用"));

  const legacy = { ...baseReport, retrievalSummary: undefined };
  assert.equal(resolveRetrievalMode(legacy).mode, "lexical_only");
  assert.equal(resolveRetrievalMode(legacy).semanticActive, false);
});

test("ReportPaperHeader switches retrieval mode chip between semantic active and degraded fallback", () => {
  const semanticHtml = renderToStaticMarkup(React.createElement(ReportPaperHeader, {
    report: { ...baseReport, retrievalSummary: { mode: "detector_lexical_semantic", windowCount: 3, candidateCount: 1, lexicalCandidateCount: 2 } },
  }));
  assert.ok(semanticHtml.includes('data-retrieval-mode="detector_lexical_semantic"'));
  assert.ok(semanticHtml.includes("混合语义检索已启用"));

  const degradedHtml = renderToStaticMarkup(React.createElement(ReportPaperHeader, {
    report: { ...baseReport, retrievalSummary: { mode: "lexical_fallback" } },
  }));
  assert.ok(degradedHtml.includes('data-retrieval-mode="lexical_fallback"'));
  assert.ok(degradedHtml.includes("词法降级模式"));
  assert.ok(!degradedHtml.includes("混合语义检索已启用"));
});

test("ReportEvidenceTimeline renders 4 stages, executed tool counts, reasonCode labels, and return-to-requirement anchor without nested white cards", () => {
  const reqId = baseReport.items[0].requirementId;
  const html = renderToStaticMarkup(React.createElement(ReportEvidenceTimeline, {
    report: {
      ...baseReport,
      aiToolCalls: [
        { tool: "retrieve_more_evidence", requirementId: reqId, status: "not_requested" },
        { tool: "get_previous_report_context", requirementId: reqId, status: "completed" },
      ],
      retrievalSummary: { mode: "detector_lexical_semantic", windowCount: 2, candidateCount: 1, lexicalCandidateCount: 1 },
      guardAudit: {
        status: "repaired",
        repaired: true,
        interceptionCount: 2,
        interceptions: [
          { requirementId: reqId, reasonCode: "cache_mechanism", action: "repaired" },
          { requirementId: null, reasonCode: "overclaim", action: "blocked_fallback" },
        ],
      },
    },
  }));
  for (const expected of [
    "证据链追踪时间线",
    "混合语义检索已启用",
    "1. 岗位要求与简历声明",
    "2. 混合检索命中",
    "3. AI 初评与引用守卫",
    "4. 最终裁决与原路定位",
    `href="#requirement-${reqId}"`,
    "返回该要求并定位结论 →",
    "实际补检索：0 次",
    "历史读取：1 次",
    "已定向重写修正：拦截能力受限只读缓存结构缺少替代与对比核验",
    "报告级守卫记录：拦截未证实的能力/运行/测试断言（已阻止采信并回退规则）",
  ]) {
    assert.ok(html.includes(expected), `missing: ${expected}`);
  }
  assert.ok(!html.includes("bg-white"));
});
